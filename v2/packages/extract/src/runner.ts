// Unified sandboxed extractor runner (Walls 1-3, Plan P9, 3.2, R37).
// One unexported function in this module calls models.run, always from freshly sandbox-encoded media.

import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isModelCallError,
  type ExtractRequest,
  type ExtractResult,
  type Extractor,
  type Limits,
  type ModelRouter,
  type WorkFailureCode,
} from '@olympus/memory-core';
import type { OwnedDir } from '@olympus/memory-core/owned-dir';
import {
  AUDIO_MIME_TYPES,
  HEIF_IMAGE_MIME_TYPES,
  IMAGE_MIME_TYPES,
  prepareAudioInSandbox,
  prepareImageInSandbox,
  supportsAudio,
  supportsImage,
} from './audio.ts';
import type { AudioProgress } from './audio.ts';
import {
  ExtractBoundaryError,
  mergeSeeOutputText,
  mimeMatches,
  normalizeExtractResult,
  parseFramedLine,
  validateExtractInput,
} from './boundary.ts';
import type { ExtractErrorCode } from './boundary.ts';
import {
  getBunRuntime,
  probeFfmpegMajorVersion,
  readStdinJson,
  resolveAbsoluteExecutable,
  resolveFileSandbox,
  resolveToolPath,
  runSandboxedChild,
  safeRealpath,
  withActiveProbeContext,
  writeStdoutLine,
} from './sandbox.ts';
import type { SandboxBackend, SandboxProbe, SandboxResolution } from './sandbox.ts';
import { assertAbsolutePath, openScratchDir, withScratchDir } from './scratch.ts';

export type ExtractLimits = Pick<
  Limits,
  'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS' | 'AUDIO_CHUNK_MAX_SECONDS'
>;

export interface ReaderContext {
  readonly onProgress: () => void;
  readonly scratchDir: string;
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

export interface ExtractDoctorCheck {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly message: string;
}

export interface ExtractDoctorReport {
  readonly platform: NodeJS.Platform;
  readonly ffmpegPath: string | null;
  readonly bwrapPath: string | null;
  readonly scratchDir: string;
  readonly sandbox:
    | { readonly ok: true; readonly backend: SandboxBackend }
    | { readonly ok: false; readonly reason: string };
  readonly checks: readonly ExtractDoctorCheck[];
}

export interface ExtractRunnerOptions {
  readonly limits: ExtractLimits;
  readonly scratchRoot: string;
  readonly searchPath: readonly string[];
  readonly name?: string;
  readonly readers?: readonly RegisteredReader[];
  readonly models?: Pick<ModelRouter, 'run'>;
  readonly allowedRoot?: string;
  readonly sandbox?: SandboxProbe;
  readonly ffmpegCommand?: string;
  readonly heifConvertCommand?: string;
  readonly bwrapCommand?: string;
  readonly priority?: 'interactive' | 'background';
  readonly onProgress?: (progress: AudioProgress) => void;
}

export interface ExtractRunner extends Extractor {
  register(reader: RegisteredReader): void;
  doctor(): ExtractDoctorReport;
}

const PRE_SCREEN_SEE_INSTRUCTION =
  'Transcribe all visible text verbatim and describe the image factually.';
const CHILD_FLAG = '--olympus-extract-child';
const IPC_PREFIX = '\u001eOLYMPUS_EXTRACT:';
const readerBundleCache = new Map<string, Promise<Uint8Array | null>>();

/** Bundles a reader module to a single Bun output once per process; refuses >1 outputs. */
function bundleReaderOnce(modulePath: string): Promise<Uint8Array | null> {
  if (!isAbsolute(modulePath)) return Promise.resolve(null);
  const realMod = safeRealpath(modulePath);
  if (!existsSync(realMod)) return Promise.resolve(null);
  let pending = readerBundleCache.get(realMod);
  if (!pending) {
    pending = (async () => {
      try {
        const built = await getBunRuntime().build({ entrypoints: [realMod], target: 'bun' });
        return built.success && built.outputs.length === 1
          ? new Uint8Array(await built.outputs[0]!.arrayBuffer())
          : null;
      } catch {
        return null;
      }
    })();
    readerBundleCache.set(realMod, pending);
  }
  return pending;
}

function classifyModelFailure(
  err: unknown,
  aborted: boolean,
): {
  readonly error: ExtractErrorCode;
  readonly retryable: boolean;
  readonly failure_code: WorkFailureCode;
} {
  if (aborted) {
    return { error: 'aborted', retryable: true, failure_code: 'cancelled' };
  }
  if (isModelCallError(err)) {
    switch (err.kind) {
      case 'unavailable':
        return { error: 'model_call_failed', retryable: true, failure_code: 'model_unavailable' };
      case 'stalled':
        return { error: 'model_call_failed', retryable: true, failure_code: 'stalled' };
      case 'cap_reached':
        return { error: 'model_call_failed', retryable: true, failure_code: 'model_cap_reached' };
      case 'cancelled':
        return { error: 'aborted', retryable: true, failure_code: 'cancelled' };
      case 'bad_output':
        return { error: 'model_call_failed', retryable: true, failure_code: 'model_bad_output' };
      case 'provider_error':
        return {
          error: 'model_call_failed',
          retryable: Boolean(err.retryable),
          failure_code: 'provider_error',
        };
    }
  }
  const retryable =
    err && typeof err === 'object' && 'retryable' in err
      ? Boolean((err as { retryable?: unknown }).retryable)
      : true;
  return { error: 'model_call_failed', retryable, failure_code: 'extract_failed' };
}

interface MediaExtractDeps {
  readonly models: Pick<ModelRouter, 'run'>;
  readonly limits: ExtractLimits;
  readonly scratch: OwnedDir;
  readonly allowedRoot?: string;
  readonly ffmpegCmd: string | null;
  readonly heifConvertCmd: string | null;
  readonly ffmpegHeifCapable: boolean;
  readonly priority?: 'interactive' | 'background';
  readonly onProgress?: (progress: AudioProgress) => void;
  readonly getSandbox: () => SandboxResolution;
}

/**
 * Single P9 pre-screen gate and the ONLY function in @olympus/extract that calls models.run.
 * Takes a file path (never caller-supplied bytes), decodes and re-encodes inside the file+network
 * sandbox into a disposable scratch directory, and leaves only closed error codes.
 */
async function extractMediaWithModel(
  deps: MediaExtractDeps,
  req: ExtractRequest,
  job: 'transcribe' | 'see',
): Promise<ExtractResult> {
  if (job === 'transcribe' && deps.limits.AUDIO_CHUNK_MAX_SECONDS <= 0) {
    return { status: 'failed', error: 'invalid_limit', retryable: false };
  }
  const checked = await validateExtractInput(
    req,
    deps.limits.EXTRACT_MAX_FILE_BYTES,
    deps.allowedRoot,
  );
  if (!checked.ok) return checked.result;
  if (checked.sizeBytes === 0) return { status: 'skipped', reason: 'file_empty' };
  const sandbox = deps.getSandbox();
  if (!sandbox.ok) return { status: 'failed', error: 'sandbox_unavailable', retryable: false };
  const ffmpegCmd = deps.ffmpegCmd;
  if (!ffmpegCmd) {
    return {
      status: 'failed',
      error: job === 'see' ? 'invalid_media' : 'audio_prep_failed',
      retryable: false,
    };
  }
  const modelOpts = {
    ...(req.signal ? { signal: req.signal } : {}),
    ...(deps.priority ? { priority: deps.priority } : {}),
  };

  return withScratchDir(deps.scratch, async (scratchDir): Promise<ExtractResult> => {
    if (job === 'see') {
      const prepared = await prepareImageInSandbox({
        sandbox,
        inputPath: checked.realPath,
        scratchDir,
        stallMs: deps.limits.EXTRACT_CHILD_STALL_MS,
        ffmpegCmd,
        heifConvertCmd: deps.heifConvertCmd,
        ffmpegHeifCapable: deps.ffmpegHeifCapable,
        signal: req.signal,
      });
      if (!prepared.ok) {
        if (prepared.error === 'unsupported_mime') {
          return { status: 'skipped', reason: 'unsupported_mime' };
        }
        return { status: 'failed', error: prepared.error, retryable: prepared.retryable };
      }
      try {
        if (req.signal?.aborted) throw new ExtractBoundaryError('aborted', true);
        const res = await deps.models.run(
          'see',
          {
            image_bytes: prepared.bytes,
            mime_type: prepared.mimeType,
            prompt: PRE_SCREEN_SEE_INSTRUCTION,
          },
          modelOpts,
        );
        return {
          status: 'ready',
          text: mergeSeeOutputText(res.output),
          partial: false,
          model_used: res.model_short_name,
        };
      } catch (err) {
        const aborted = Boolean(req.signal?.aborted);
        const mapped = classifyModelFailure(err, aborted);
        return {
          status: 'failed',
          error: mapped.error,
          retryable: mapped.retryable,
          failure_code: mapped.failure_code,
        };
      }
    }

    const prepared = await prepareAudioInSandbox({
      sandbox,
      inputPath: checked.realPath,
      scratchDir,
      maxChunkSeconds: deps.limits.AUDIO_CHUNK_MAX_SECONDS,
      stallMs: deps.limits.EXTRACT_CHILD_STALL_MS,
      ffmpegCmd,
      signal: req.signal,
    });
    if (!prepared.ok) {
      return { status: 'failed', error: prepared.error, retryable: prepared.retryable };
    }
    const parts: string[] = [];
    let modelUsed: string | null = null;
    for (let i = 0; i < prepared.chunks.length; i += 1) {
      const chunk = prepared.chunks[i]!;
      try {
        if (req.signal?.aborted) throw new ExtractBoundaryError('aborted', true);
        const res = await deps.models.run(
          'transcribe',
          { audio_path: chunk.path, mime_type: 'audio/wav' },
          modelOpts,
        );
        modelUsed = res.model_short_name;
        const text = res.output.text.trim();
        if (text.length > 0) parts.push(text);
        deps.onProgress?.({
          item_id: req.item_id,
          completedChunks: i + 1,
          totalChunks: prepared.chunks.length,
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          cutAtSilence: chunk.cutAtSilence,
        });
      } catch (err) {
        const aborted = Boolean(req.signal?.aborted);
        const mapped =
          err instanceof ExtractBoundaryError
            ? {
                error: err.code,
                retryable: err.retryable,
                failure_code: (err.code === 'aborted'
                  ? 'cancelled'
                  : 'extract_failed') as WorkFailureCode,
              }
            : classifyModelFailure(err, aborted);
        const isTransientInterruption =
          aborted ||
          (err instanceof ExtractBoundaryError && err.retryable) ||
          (isModelCallError(err) && mapped.retryable);
        if (parts.length > 0 && !isTransientInterruption) {
          return {
            status: 'ready',
            text: parts.join('\n'),
            partial: true,
            partial_reason: 'audio_chunk_failed',
            model_used: modelUsed,
          };
        }
        return {
          status: 'failed',
          error: mapped.error,
          retryable: mapped.retryable,
          failure_code: mapped.failure_code,
        };
      }
    }
    return {
      status: 'ready',
      text: parts.join('\n'),
      partial: prepared.partial,
      ...(prepared.partialReason ? { partial_reason: prepared.partialReason } : {}),
      model_used: modelUsed,
    };
  });
}

function parseRunnerReplyLine(line: string): ExtractResult | null {
  const frame = parseFramedLine<{ type?: unknown; result?: unknown }>(line, IPC_PREFIX);
  return frame && frame.type === 'result' ? normalizeExtractResult(frame.result) : null;
}

function buildDoctorChecks(
  platform: NodeJS.Platform,
  ffmpegPath: string | null,
  bwrapPath: string | null,
  scratchDir: string,
  sandbox: SandboxResolution,
): readonly ExtractDoctorCheck[] {
  return [
    {
      name: 'extract.ffmpeg',
      status: ffmpegPath ? 'ok' : 'fail',
      message: ffmpegPath ?? 'ffmpeg not found in searchPath',
    },
    {
      name: 'extract.bwrap',
      status: platform === 'linux' ? (bwrapPath ? 'ok' : 'fail') : 'ok',
      message:
        bwrapPath ??
        (platform === 'linux' ? 'bwrap not found in searchPath' : `not required on ${platform}`),
    },
    {
      name: 'extract.sandbox',
      status: sandbox.ok ? 'ok' : 'fail',
      message: sandbox.ok ? sandbox.backend : sandbox.reason,
    },
    {
      name: 'extract.scratch',
      status: 'ok',
      message: scratchDir,
    },
  ];
}

export function createExtractRunner(options: ExtractRunnerOptions): ExtractRunner {
  if (!Array.isArray(options.searchPath)) {
    throw new Error('searchPath is required');
  }
  const searchPath = options.searchPath;
  for (const dir of searchPath) assertAbsolutePath(dir, 'searchPath entry');
  if (options.allowedRoot !== undefined) assertAbsolutePath(options.allowedRoot, 'allowedRoot');
  const readers: RegisteredReader[] = [];
  for (const r of options.readers ?? []) {
    assertAbsolutePath(r.modulePath, 'reader modulePath');
    readers.push(r);
  }
  const scratch = openScratchDir(options.scratchRoot);
  const probe = options.sandbox ?? resolveFileSandbox;
  const maxFileBytes = options.limits.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits.EXTRACT_CHILD_STALL_MS;
  const runtimeBin = resolveAbsoluteExecutable(process.execPath);
  const ffmpegCmd = resolveToolPath(options.ffmpegCommand ?? 'ffmpeg', searchPath);
  const heifConvertCmd = resolveToolPath(options.heifConvertCommand ?? 'heif-convert', searchPath);
  const ffmpegMajor = ffmpegCmd ? probeFfmpegMajorVersion(ffmpegCmd) : null;
  const ffmpegHeifCapable = ffmpegMajor !== null && ffmpegMajor >= 7; // number-ok: FFmpeg 7+ supports tiled HEIF/HEIC decode
  const heifSupported = Boolean(ffmpegCmd && (heifConvertCmd || ffmpegHeifCapable));
  const bwrapCmd = resolveToolPath(options.bwrapCommand ?? 'bwrap', searchPath);
  const probeCtx = { scratch, bwrapBin: bwrapCmd };
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => {
    if (cachedSandbox?.ok) return cachedSandbox;
    const res = withActiveProbeContext(probeCtx, () => probe(process.platform, probeCtx));
    if (res.ok) cachedSandbox = res;
    return res;
  };
  const findReader = (mimeType: string, filename?: string): RegisteredReader | undefined =>
    readers.find((r) =>
      r.supports
        ? r.supports(mimeType, filename)
        : r.supportedMimeTypes.some((p) => mimeMatches(p, mimeType)),
    );
  const mediaDeps: MediaExtractDeps | null = options.models
    ? {
        models: options.models,
        limits: options.limits,
        scratch,
        allowedRoot: options.allowedRoot,
        ffmpegCmd,
        heifConvertCmd,
        ffmpegHeifCapable,
        priority: options.priority,
        onProgress: options.onProgress,
        getSandbox,
      }
    : null;

  return {
    name: options.name ?? 'extract-runner',
    capabilityVersion: heifSupported ? 'extract-runner:5:heif' : 'extract-runner:5',
    get supportedMimeTypes(): readonly string[] {
      const mimes = readers.flatMap((r) => [...r.supportedMimeTypes]);
      if (mediaDeps) {
        mimes.push(...AUDIO_MIME_TYPES, ...IMAGE_MIME_TYPES);
        if (heifSupported) mimes.push(...HEIF_IMAGE_MIME_TYPES);
      }
      return [...new Set(mimes)];
    },
    register(reader: RegisteredReader): void {
      assertAbsolutePath(reader.modulePath, 'reader modulePath');
      readers.push(reader);
    },
    doctor(): ExtractDoctorReport {
      const sandbox = getSandbox();
      return {
        platform: process.platform,
        ffmpegPath: ffmpegCmd,
        bwrapPath: bwrapCmd,
        scratchDir: scratch.path,
        sandbox: sandbox.ok
          ? { ok: true, backend: sandbox.backend }
          : { ok: false, reason: sandbox.reason },
        checks: buildDoctorChecks(process.platform, ffmpegCmd, bwrapCmd, scratch.path, sandbox),
      };
    },
    supports(mimeType: string, filename?: string): boolean {
      if (findReader(mimeType, filename) !== undefined) return true;
      return Boolean(
        mediaDeps &&
          (supportsAudio(mimeType, filename) ||
            supportsImage(mimeType, filename, { heif: heifSupported })),
      );
    },
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) return { status: 'failed', error: 'aborted', retryable: true };
      const reader = findReader(req.mime_type, req.filename);
      if (!reader) {
        if (mediaDeps) {
          if (supportsAudio(req.mime_type, req.filename)) {
            return extractMediaWithModel(mediaDeps, req, 'transcribe');
          }
          if (supportsImage(req.mime_type, req.filename, { heif: heifSupported })) {
            return extractMediaWithModel(mediaDeps, req, 'see');
          }
        }
        return { status: 'skipped', reason: 'unsupported_mime' };
      }
      const checked = await validateExtractInput(req, maxFileBytes, options.allowedRoot);
      if (!checked.ok) return checked.result;
      const sandbox = getSandbox();
      if (!sandbox.ok) return { status: 'failed', error: 'sandbox_unavailable', retryable: false };
      const bundleBytes = await bundleReaderOnce(reader.modulePath);
      if (!bundleBytes || !runtimeBin) {
        return { status: 'failed', error: 'child_failed', retryable: false };
      }
      return withScratchDir(scratch, async (scratchDir): Promise<ExtractResult> => {
        const bundlePath = join(scratchDir, 'reader.js');
        await writeFile(bundlePath, bundleBytes, { flag: 'wx' });
        const box: { result: ExtractResult | null } = { result: null };
        const payload = JSON.stringify({
          exportName: reader.exportName ?? 'default',
          scratchDir,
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
          scope: { inputPath: checked.realPath, scratchDir },
          command: runtimeBin,
          args: [bundlePath, CHILD_FLAG],
          stallMs,
          label: reader.name,
          stdinText: `${payload}\n`,
          signal: req.signal,
          onStdoutLine: (line) => {
            box.result = parseRunnerReplyLine(line) ?? box.result;
          },
        });
        if (childRes.aborted) return { status: 'failed', error: 'aborted', retryable: true };
        if (childRes.stalled) return { status: 'failed', error: 'child_stalled', retryable: true };
        if (childRes.ok && box.result !== null) return box.result;
        // On Linux, bwrap forwards child fatal signals as POSIX exit code 128 + signal.
        const killedBySignal =
          childRes.signal !== null ||
          (childRes.exitCode !== null &&
            childRes.exitCode > 128 && // number-ok: POSIX 128 + signal exit base
            childRes.exitCode < 256); // number-ok: POSIX 8-bit exit code ceiling
        return { status: 'failed', error: 'child_failed', retryable: killedBySignal };
      });
    },
  };
}

/** Child-side IPC entrypoint called at the bottom of a reader module (avoids dynamic import). */
export function runReaderChildIfMain(
  moduleUrl: string,
  handlers: ReaderHandler | Readonly<Record<string, ReaderHandler>>,
): void {
  const entryArg = process.argv[1];
  const modulePath = fileURLToPath(moduleUrl);
  const isChild =
    typeof entryArg === 'string' &&
    isAbsolute(entryArg) &&
    isAbsolute(modulePath) &&
    safeRealpath(entryArg) === safeRealpath(modulePath) &&
    process.argv.includes(CHILD_FLAG);
  if (!isChild) return;
  (async () => {
    const input = await readStdinJson<{
      exportName: string;
      scratchDir: string;
      req: Omit<ExtractRequest, 'signal'>;
    }>();
    const isSingle =
      typeof handlers === 'function' ||
      ('extract' in handlers && typeof handlers.extract === 'function');
    const target = isSingle
      ? (handlers as ReaderHandler)
      : (handlers as Readonly<Record<string, ReaderHandler>>)[input.exportName];
    const ctx: ReaderContext = {
      scratchDir: input.scratchDir,
      onProgress: () => {
        process.stdout.write(`\n${IPC_PREFIX}{"type":"progress"}\n`);
      },
    };
    ctx.onProgress();
    let result: ExtractResult;
    if (typeof target === 'function') {
      result = await target(input.req, ctx);
    } else if (target && typeof target === 'object' && typeof target.extract === 'function') {
      result = await (target as { extract: ReaderFn }).extract(input.req, ctx);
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
