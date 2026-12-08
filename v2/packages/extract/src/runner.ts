// P9 pre-screen media exception (Plan P9): only transcribe and see may meet textless media.
// One runner gate hands pixels or prepared audio with one fixed prompt to models.run.
// Closed error codes leave the runner; unscreened text enters only ExtractResult.text.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  ExtractRequest,
  ExtractResult,
  Extractor,
  Limits,
  ModelRouter,
} from '@olympus/memory-core';
import {
  ExtractBoundaryError,
  mergeSeeOutputText,
  mimeMatches,
  normalizeExtractResult,
  normalizeMime,
  parseFramedLine,
  resolveAllowedFile,
  validateExtractInput,
} from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import { isCanonicalPreparedWav, sanitizeImageForSee } from './media.ts';
import {
  readStdinJson,
  resolveNoNetworkSandbox,
  runSandboxedChild,
  writeStdoutLine,
} from './sandbox.ts';
import type { SandboxProbe, SandboxResolution } from './sandbox.ts';

export { normalizeMime, toRecordExtractResultInput, validateExtractInput } from './boundary.ts';
export {
  buildSystemdRunCommand,
  readStdinJson,
  resolveNoNetworkSandbox,
  runSandboxedChild,
  writeStdoutLine,
} from './sandbox.ts';
export type {
  SandboxBackend,
  SandboxCommand,
  SandboxProbe,
  SandboxResolution,
  SandboxedChildOptions,
  SandboxedChildResult,
  SystemdBinaries,
} from './sandbox.ts';

export interface ReaderContext {
  readonly onProgress: () => void;
}

export type ReaderFn = (
  req: Omit<ExtractRequest, 'signal'>,
  ctx: ReaderContext,
) => Promise<ExtractResult> | ExtractResult;

export type ReaderHandler = ReaderFn | Extractor;

export interface RegisteredReader {
  readonly name: string;
  readonly supportedMimeTypes: readonly string[];
  readonly supports?: (mimeType: string, filename?: string) => boolean;
  readonly modulePath: string;
  readonly exportName?: string;
}

export interface ExtractRunnerOptions {
  readonly name?: string;
  readonly readers?: readonly RegisteredReader[];
  readonly limits?: Partial<Pick<Limits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS'>>;
  readonly sandbox?: SandboxProbe;
  readonly allowedRoot?: string;
}

export interface ExtractRunner extends Extractor {
  register(reader: RegisteredReader): void;
}

export const PRE_SCREEN_ALLOWED_JOBS = ['transcribe', 'see'] as const;
export type PreScreenMediaJob = (typeof PRE_SCREEN_ALLOWED_JOBS)[number];
export const PRE_SCREEN_SEE_INSTRUCTION =
  'Transcribe all visible text verbatim and describe the image factually.';

export type PreScreenMediaCall =
  | {
      readonly job: 'transcribe';
      readonly audio_path: string;
      readonly mime_type: string;
      readonly hasTextLayer: false;
      readonly allowedRoot?: string;
      readonly signal?: AbortSignal;
      readonly priority?: 'interactive' | 'background';
    }
  | {
      readonly job: 'see';
      readonly image_path?: string;
      readonly image_bytes?: Uint8Array;
      readonly mime_type: string;
      readonly hasTextLayer: false;
      readonly scannedPage?: boolean;
      readonly allowedRoot?: string;
      readonly signal?: AbortSignal;
      readonly priority?: 'interactive' | 'background';
    };

export interface PreScreenMediaOutput {
  readonly text: string;
  readonly model_used: string;
}

const CHILD_FLAG = '--olympus-extract-child';
const IPC_PREFIX = '\u001eOLYMPUS_EXTRACT:';

export function isTextlessMediaMime(
  job: PreScreenMediaJob,
  mimeType: string,
  scannedPage = false,
): boolean {
  const norm = normalizeMime(mimeType);
  if (job === 'transcribe') {
    return norm.startsWith('audio/');
  }
  return norm.startsWith('image/') || (norm === 'application/pdf' && scannedPage);
}

function isRetryableModelError(err: unknown, aborted: boolean): boolean {
  if (aborted) {
    return true;
  }
  if (err && typeof err === 'object' && 'retryable' in err) {
    return Boolean((err as { retryable?: unknown }).retryable);
  }
  return true;
}

async function readCheckedBytes(
  filePath: string,
  maxFileBytes: number,
  allowedRoot?: string,
): Promise<Uint8Array> {
  const checked = await resolveAllowedFile(filePath, allowedRoot);
  if (checked.sizeBytes === 0) {
    throw new ExtractBoundaryError('file_empty');
  }
  if (checked.sizeBytes > maxFileBytes) {
    throw new ExtractBoundaryError('file_too_large');
  }
  try {
    return new Uint8Array(await readFile(checked.realPath));
  } catch {
    throw new ExtractBoundaryError('file_unreadable');
  }
}

/**
 * Single P9 pre-screen gate and the ONLY caller of models.run in @olympus/extract.
 * Refuses text layers, strips image metadata, verifies canonical prepared audio,
 * hides source paths, and leaves only closed error codes.
 */
export async function runPreScreenMediaModel(
  models: Pick<ModelRouter, 'run'>,
  call: PreScreenMediaCall,
  maxFileBytes: number = DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES,
): Promise<PreScreenMediaOutput> {
  if (!PRE_SCREEN_ALLOWED_JOBS.includes(call.job)) {
    throw new ExtractBoundaryError('disallowed_job');
  }
  if (call.hasTextLayer !== false) {
    throw new ExtractBoundaryError('text_layer_present');
  }
  const normMime = normalizeMime(call.mime_type);
  const isScan = call.job === 'see' && Boolean(call.scannedPage);
  if (!isTextlessMediaMime(call.job, normMime, isScan)) {
    throw new ExtractBoundaryError('unsupported_mime');
  }
  const opts = {
    ...(call.signal ? { signal: call.signal } : {}),
    ...(call.priority ? { priority: call.priority } : {}),
  };

  if (call.job === 'transcribe') {
    const rawAudio = await readCheckedBytes(call.audio_path, maxFileBytes, call.allowedRoot);
    if (!isCanonicalPreparedWav(rawAudio)) {
      throw new ExtractBoundaryError('invalid_media');
    }
    let stageDir: string | null = null;
    try {
      stageDir = await mkdtemp(join(tmpdir(), 'olympus-media-'));
      const stagedPath = join(stageDir, 'audio.wav');
      await writeFile(stagedPath, rawAudio);
      const res = await models.run(
        'transcribe',
        { audio_path: stagedPath, mime_type: 'audio/wav' },
        opts,
      );
      return { text: res.output.text.trim(), model_used: res.model_short_name };
    } catch (err) {
      const aborted = Boolean(call.signal?.aborted);
      const code: ExtractErrorCode = aborted ? 'aborted' : 'model_call_failed';
      throw new ExtractBoundaryError(code, isRetryableModelError(err, aborted));
    } finally {
      if (stageDir) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  let rawImage: Uint8Array;
  if (call.image_bytes) {
    if (call.image_bytes.byteLength === 0) {
      throw new ExtractBoundaryError('file_empty');
    }
    if (call.image_bytes.byteLength > maxFileBytes) {
      throw new ExtractBoundaryError('file_too_large');
    }
    rawImage = call.image_bytes;
  } else if (call.image_path) {
    rawImage = await readCheckedBytes(call.image_path, maxFileBytes, call.allowedRoot);
  } else {
    throw new ExtractBoundaryError('invalid_media');
  }

  const clean = sanitizeImageForSee(rawImage, maxFileBytes);
  try {
    const res = await models.run(
      'see',
      {
        image_bytes: clean.bytes,
        mime_type: clean.mimeType,
        prompt: PRE_SCREEN_SEE_INSTRUCTION,
      },
      opts,
    );
    return { text: mergeSeeOutputText(res.output), model_used: res.model_short_name };
  } catch (err) {
    const aborted = Boolean(call.signal?.aborted);
    const code: ExtractErrorCode = aborted ? 'aborted' : 'model_call_failed';
    throw new ExtractBoundaryError(code, isRetryableModelError(err, aborted));
  }
}

/** Parses one stdout line from a reader child; unframed or partial lines return null. */
export function parseRunnerReplyLine(line: string): ExtractResult | null {
  const frame = parseFramedLine<{ type?: unknown; result?: unknown }>(line, IPC_PREFIX);
  if (!frame || frame.type !== 'result') {
    return null;
  }
  return normalizeExtractResult(frame.result);
}

export function createExtractRunner(options: ExtractRunnerOptions = {}): ExtractRunner {
  const readers: RegisteredReader[] = [...(options.readers ?? [])];
  const probe = options.sandbox ?? resolveNoNetworkSandbox;
  const maxFileBytes =
    options.limits?.EXTRACT_MAX_FILE_BYTES ?? DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits?.EXTRACT_CHILD_STALL_MS ?? DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS;
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => (cachedSandbox ??= probe(process.platform));
  const findReader = (mimeType: string, filename?: string): RegisteredReader | undefined =>
    readers.find((r) =>
      r.supports
        ? r.supports(mimeType, filename)
        : r.supportedMimeTypes.some((p) => mimeMatches(p, mimeType)),
    );

  return {
    name: options.name ?? 'extract-runner',
    get supportedMimeTypes(): readonly string[] {
      return [...new Set(readers.flatMap((r) => r.supportedMimeTypes))];
    },
    register(reader: RegisteredReader): void {
      readers.push(reader);
    },
    supports(mimeType: string, filename?: string): boolean {
      return findReader(mimeType, filename) !== undefined;
    },
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) {
        return { status: 'failed', error: 'aborted', retryable: true };
      }
      const reader = findReader(req.mime_type, req.filename);
      if (!reader) {
        return { status: 'skipped', reason: 'unsupported_mime' };
      }
      const checked = await validateExtractInput(req, maxFileBytes, options.allowedRoot);
      if (!checked.ok) {
        return checked.result;
      }
      const sandbox = getSandbox();
      if (!sandbox.ok) {
        return { status: 'failed', error: 'sandbox_unavailable', retryable: false };
      }
      const box: { result: ExtractResult | null } = { result: null };
      const payload = JSON.stringify({
        exportName: reader.exportName ?? 'default',
        allowedRoot: options.allowedRoot,
        req: {
          item_id: req.item_id,
          file_path: checked.realPath,
          mime_type: req.mime_type,
          filename: req.filename,
          size_bytes: checked.sizeBytes,
        },
      });
      const childRes = await runSandboxedChild({
        sandbox,
        command: process.execPath,
        args: [resolve(reader.modulePath), CHILD_FLAG],
        stallMs,
        label: reader.name,
        stdinText: `${payload}\n`,
        signal: req.signal,
        onStdoutLine: (line) => {
          const parsed = parseRunnerReplyLine(line);
          if (parsed !== null) {
            box.result = parsed;
          }
        },
      });
      if (childRes.aborted) {
        return { status: 'failed', error: 'aborted', retryable: true };
      }
      if (childRes.stalled) {
        return { status: 'failed', error: 'child_stalled', retryable: true };
      }
      if (childRes.ok && box.result !== null) {
        return box.result;
      }
      return { status: 'failed', error: 'child_failed', retryable: childRes.signal !== null };
    },
  };
}

/** Child-side IPC entrypoint called at the bottom of a reader module (avoids dynamic import). */
export function runReaderChildIfMain(
  moduleUrl: string,
  handlers: ReaderHandler | Readonly<Record<string, ReaderHandler>>,
): void {
  const isChild =
    Boolean(process.argv[1]) &&
    resolve(process.argv[1]!) === resolve(fileURLToPath(moduleUrl)) &&
    process.argv.includes(CHILD_FLAG);
  if (!isChild) {
    return;
  }
  (async () => {
    const input = await readStdinJson<{
      exportName: string;
      allowedRoot?: string;
      req: Omit<ExtractRequest, 'signal'>;
    }>();
    const checked = await resolveAllowedFile(input.req.file_path, input.allowedRoot);
    const safeReq: Omit<ExtractRequest, 'signal'> = {
      ...input.req,
      file_path: checked.realPath,
      size_bytes: checked.sizeBytes,
    };
    const isSingle =
      typeof handlers === 'function' ||
      ('extract' in handlers && typeof handlers.extract === 'function');
    const target = isSingle
      ? (handlers as ReaderHandler)
      : (handlers as Readonly<Record<string, ReaderHandler>>)[input.exportName];
    const ctx: ReaderContext = {
      onProgress: () => {
        process.stdout.write(`\n${IPC_PREFIX}{"type":"progress"}\n`);
      },
    };
    ctx.onProgress();
    let result: ExtractResult;
    if (typeof target === 'function') {
      result = await target(safeReq, ctx);
    } else if (target && typeof target === 'object' && typeof target.extract === 'function') {
      result = await (target as { extract: ReaderFn }).extract(safeReq, ctx);
    } else {
      throw new ExtractBoundaryError('child_failed');
    }
    await writeStdoutLine(`\n${IPC_PREFIX}${JSON.stringify({ type: 'result', result })}`);
  })().catch((err) => {
    const code = err instanceof ExtractBoundaryError ? err.code : 'child_failed';
    process.stderr.write(`${code}\n`);
    process.exit(1);
  });
}
