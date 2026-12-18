// Extract/prepare stage runner, original file resolution, work-folder lifecycle,
// and extract-before-screen media exception (Plan 3.2, 7, P9, L0 Amendments 17 & 18).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { accountOriginalPath } from '../account-files.ts';
import { fetchOriginalForItemDetailed } from '../connectors/fetch-original.ts';
import { createConnectorHttp } from '../connectors/http.ts';
import { orderByParent } from '../connectors/ingest.ts';
import { walkPathUnderDataDir } from '../layout-walk.ts';
import type {
  ExtractWorkLane,
  ItemOriginal,
  RecordExtractResultInput,
  ScopedItem,
} from '../contracts/store.ts';
import { type OwnedDir, OwnedDirError, openOwnedDir } from '../owned-dir.ts';
import { EXTRACT_ERROR_CODES, type ExtractErrorCode, type WorkFailureCode } from '../types.ts';
import { handleStageErr, type StageContext } from './stages.ts';

const OWNER_FILE_MODE = 0o600; // number-ok: POSIX owner-only file permissions
const EXTRACT_WORK_DIR = 'extract-work';
const EXTRACT_WORK_OWNER = '@olympus/memory-core/queue';
const EXTRACT_WORK_LEAF_PREFIX = 'item';
const EXTRACT_WORK_FILENAME = 'original.bin';
const FIXED_SEE_PROMPT =
  'Transcribe any visible text verbatim and briefly describe what the image shows.';

export interface ExtractFileHandle {
  readonly file_path: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes: number;
  readonly release?: () => Promise<void>;
}

type ResolveExtractOutcome =
  | { readonly kind: 'file'; readonly file: ExtractFileHandle }
  | { readonly kind: 'skip'; readonly reason: ExtractErrorCode }
  | { readonly kind: 'retry'; readonly code: WorkFailureCode }
  | { readonly kind: 'failed'; readonly error: ExtractErrorCode };

const EXTRACT_CODE_ALIASES: Readonly<Record<string, ExtractErrorCode>> = Object.freeze({
  file_empty: 'empty',
  file_too_large: 'too_large',
  unsupported_mime: 'unsupported',
  file_not_found: 'no_file',
  file_unreadable: 'failed',
  not_a_regular_file: 'not_regular_file',
  path_outside_root: 'work_folder',
  disallowed_job: 'unsupported',
});

export function toExtractErrorCode(raw: string | null | undefined): ExtractErrorCode {
  if (raw === undefined || raw === null) return 'failed';
  if (Object.hasOwn(EXTRACT_ERROR_CODES, raw)) return raw as ExtractErrorCode;
  if (Object.hasOwn(EXTRACT_CODE_ALIASES, raw)) return EXTRACT_CODE_ALIASES[raw]!;
  return 'failed';
}

function classifyMissingOriginalReason(
  item: ScopedItem,
  maxExtractBytes: number,
): ExtractErrorCode {
  if (item.names_only) return 'names_only';
  if (item.metadata_json && item.metadata_json !== '{}') {
    try {
      const meta = JSON.parse(item.metadata_json) as Record<string, unknown>;
      if (meta.too_large === true) return 'too_large';
      if (typeof meta.size_bytes === 'number' && meta.size_bytes > maxExtractBytes) {
        return 'too_large';
      }
      if (typeof meta.content_skipped === 'string') return 'unsupported';
    } catch {
      // Ignore malformed metadata JSON and fall through to media_kind/no_file.
    }
  }
  if (item.media_kind === 'video') return 'unsupported';
  return 'no_file';
}

function toRetryableWorkFailureCode(res: {
  readonly error: string;
  readonly failure_code?: WorkFailureCode;
}): WorkFailureCode {
  if (res.failure_code) return res.failure_code;
  if (res.error === 'child_stalled') return 'stalled';
  if (res.error === 'aborted') return 'cancelled';
  return 'extract_failed';
}

function hasMediaFamilyExtractor(
  extractors: StageContext['extractors'],
  mediaKind: 'audio' | 'image',
): boolean {
  const prefix = `${mediaKind}/`;
  return extractors.some((e) =>
    e.supportedMimeTypes.some((m) => m.toLowerCase().startsWith(prefix)),
  );
}

export function openExtractWorkDir(dataDir: string): OwnedDir {
  return openOwnedDir({
    parent: dataDir,
    name: EXTRACT_WORK_DIR,
    owner: EXTRACT_WORK_OWNER,
  });
}

export function sweepExtractWorkDir(dataDir: string): OwnedDir {
  const workDir = openExtractWorkDir(dataDir);
  for (const leaf of workDir.leaves()) {
    workDir.removeLeafTree(leaf);
  }
  return workDir;
}

async function writeExtractWorkFile(
  ctx: StageContext,
  dataDir: string,
  bytes: Uint8Array,
  mimeType: string,
  filename?: string,
): Promise<ResolveExtractOutcome> {
  let workDir: OwnedDir;
  let leaf: string;
  try {
    workDir = ctx.extractWorkDir ?? openExtractWorkDir(dataDir);
    leaf = workDir.makeLeaf(EXTRACT_WORK_LEAF_PREFIX);
  } catch (err) {
    if (err instanceof OwnedDirError) return { kind: 'failed', error: 'work_folder' };
    throw err;
  }
  const tempPath = join(leaf, EXTRACT_WORK_FILENAME);
  try {
    await writeFile(tempPath, bytes, { mode: OWNER_FILE_MODE });
  } catch (err) {
    workDir.removeLeafFiles(leaf, [EXTRACT_WORK_FILENAME]);
    if (err instanceof OwnedDirError) return { kind: 'failed', error: 'work_folder' };
    throw err;
  }
  return {
    kind: 'file',
    file: {
      file_path: tempPath,
      mime_type: mimeType,
      filename,
      size_bytes: bytes.byteLength,
      release: async () => {
        workDir.removeLeafFiles(leaf, [EXTRACT_WORK_FILENAME]);
      },
    },
  };
}

async function resolveExtractFile(
  ctx: StageContext,
  item: ScopedItem,
  original: ItemOriginal | undefined,
): Promise<ResolveExtractOutcome> {
  if (!ctx.dataDir) {
    return {
      kind: 'skip',
      reason: classifyMissingOriginalReason(item, ctx.limits.EXTRACT_MAX_FILE_BYTES),
    };
  }

  if (!original) {
    const missingReason = classifyMissingOriginalReason(item, ctx.limits.EXTRACT_MAX_FILE_BYTES);
    if (missingReason !== 'no_file') {
      return { kind: 'skip', reason: missingReason };
    }
    const connector = ctx.connectorsBySource?.get(item.source);
    if (!connector?.fetchOriginal) {
      return { kind: 'skip', reason: 'no_file' };
    }
    const parentExternalId =
      item.parent_item_id !== null
        ? ((await ctx.store.getItem(ctx.elevatedScope, item.parent_item_id))?.external_id ?? null)
        : null;
    const boundedLimits = {
      ...ctx.limits,
      CONNECTOR_HTTP_MAX_RETRIES: Math.min(1, ctx.limits.CONNECTOR_HTTP_MAX_RETRIES), // number-ok: keep extract retry loop bounded; queue backoff handles retries
    };
    const fetchRes = await fetchOriginalForItemDetailed(
      {
        store: ctx.store,
        credentials: ctx.credentialStore,
        connectorRegistry: ctx.connectorRegistry,
        connectorsBySource: ctx.connectorsBySource!,
        limits: boundedLimits,
        dataDir: ctx.dataDir,
        helpers: ctx.helpers,
        spendGuard: ctx.spendGuard,
        nowMs: ctx.nowMs,
      },
      {
        item,
        original: null,
        parent_external_id: parentExternalId,
        signal: ctx.signal,
      },
    );
    if (ctx.signal.aborted) return { kind: 'retry', code: 'cancelled' };
    if (fetchRes.kind === 'too_large') return { kind: 'skip', reason: 'too_large' };
    if (fetchRes.kind === 'transient' || fetchRes.kind === 'auth_expired') {
      return { kind: 'retry', code: 'original_unreadable' };
    }
    if (fetchRes.kind !== 'ok') return { kind: 'retry', code: 'original_missing' };
    const { fetched } = fetchRes;
    if (fetched.bytes.byteLength > ctx.limits.EXTRACT_MAX_FILE_BYTES) {
      return { kind: 'skip', reason: 'too_large' };
    }
    return writeExtractWorkFile(
      ctx,
      ctx.dataDir,
      fetched.bytes,
      fetched.mime_type,
      fetched.filename,
    );
  }

  if (original.kind === 'local') {
    const filePath = accountOriginalPath(ctx.dataDir, item.account_id, item.id);
    const check = walkPathUnderDataDir(ctx.dataDir, filePath, {
      createDirs: false,
      leaf: 'file',
    });
    if (!check.ok) {
      if (check.notFound) return { kind: 'retry', code: 'original_missing' };
      if (check.failure.outcome === 'transient') {
        return { kind: 'retry', code: 'original_unreadable' };
      }
      return { kind: 'failed', error: 'not_regular_file' };
    }
    const size = check.stat!.size;
    if (size > ctx.limits.EXTRACT_MAX_FILE_BYTES) {
      return { kind: 'skip', reason: 'too_large' };
    }
    return {
      kind: 'file',
      file: {
        file_path: filePath,
        mime_type: original.mime_type,
        filename: original.filename,
        size_bytes: size,
      },
    };
  }

  if (
    original.size_bytes !== undefined &&
    original.size_bytes > ctx.limits.EXTRACT_MAX_FILE_BYTES
  ) {
    return { kind: 'skip', reason: 'too_large' };
  }
  const descriptor = ctx.connectorRegistry.find(item.source);
  if (!descriptor) return { kind: 'retry', code: 'no_connector' };
  const http = createConnectorHttp({
    accountId: item.account_id,
    auth: descriptor.auth,
    httpSpec: descriptor.http,
    credentialStore: ctx.credentialStore,
    limits: {
      ...ctx.limits,
      CONNECTOR_HTTP_MAX_RETRIES: Math.min(1, ctx.limits.CONNECTOR_HTTP_MAX_RETRIES), // number-ok: avoid 450s loop stalls; queue backoff handles retries
    },
    signal: ctx.signal,
    nowMs: ctx.nowMs,
    maxBytes: ctx.limits.EXTRACT_MAX_FILE_BYTES,
  });
  const res = await http({ method: 'GET', url: original.url });
  if (ctx.signal.aborted) return { kind: 'retry', code: 'cancelled' };
  if (res.outcome !== 'ok') {
    if (res.outcome === 'item_bad' && res.status === 413) {
      return { kind: 'skip', reason: 'too_large' };
    }
    if (res.outcome === 'item_bad' && res.status !== 404) {
      return { kind: 'failed', error: 'failed' };
    }
    return {
      kind: 'retry',
      code: res.status === 404 ? 'original_missing' : 'original_unreadable',
    };
  }
  const bytes = res.bodyBytes ?? new TextEncoder().encode(res.bodyText);
  if (bytes.byteLength > ctx.limits.EXTRACT_MAX_FILE_BYTES) {
    return { kind: 'skip', reason: 'too_large' };
  }
  return writeExtractWorkFile(ctx, ctx.dataDir, bytes, original.mime_type, original.filename);
}

const writeExtract = (ctx: StageContext, input: RecordExtractResultInput) =>
  ctx.store.recordExtractResult({
    ...input,
    ...(input.extract_error !== undefined && input.extract_error !== null
      ? { extract_error: toExtractErrorCode(input.extract_error) }
      : {}),
  });

const skipExtract = (ctx: StageContext, itemId: string, reason: string) =>
  writeExtract(ctx, {
    item_id: itemId,
    extract_status: 'skipped',
    extract_error: toExtractErrorCode(reason),
  });

function mergeWithCaption(existingBody: string | null, extractedText: string): string {
  const caption = existingBody?.trim() ?? '';
  const extracted = extractedText.trim();
  if (!caption) return extractedText;
  if (!extracted) return existingBody!;
  if (caption.includes(extracted)) return existingBody!;
  return `${caption}\n\n${extracted}`;
}

const skipOrKeepCaption = (ctx: StageContext, item: ScopedItem, reason: string) => {
  if (item.body_text !== null && item.body_text.trim().length > 0) {
    return writeExtract(ctx, { item_id: item.id, extract_status: 'ready' });
  }
  return skipExtract(ctx, item.id, reason);
};

async function processExtractFile(
  ctx: StageContext,
  item: ScopedItem,
  file: ExtractFileHandle,
): Promise<void> {
  if (file.size_bytes > ctx.limits.EXTRACT_MAX_FILE_BYTES) {
    await skipOrKeepCaption(ctx, item, 'too_large');
    return;
  }
  const ext = ctx.extractors.find((e) => e.supports(file.mime_type, file.filename));
  if (ext) {
    const res = await ext.extract({ ...file, item_id: item.id, signal: ctx.signal });
    if (ctx.signal.aborted) return;
    if (res.status === 'ready') {
      await writeExtract(ctx, {
        item_id: item.id,
        extract_status: 'ready',
        body_text: mergeWithCaption(item.body_text, res.text),
        extract_partial: res.partial,
        extract_model: res.model_used ?? null,
      });
    } else if (res.status === 'skipped') {
      await skipOrKeepCaption(ctx, item, res.reason);
    } else if (res.retryable) {
      await ctx.recordFailure(item.id, 'extract', toRetryableWorkFailureCode(res));
    } else {
      await writeExtract(ctx, {
        item_id: item.id,
        extract_status: 'failed',
        extract_error: toExtractErrorCode(res.error),
      });
    }
    return;
  }
  if (
    (item.media_kind === 'audio' || item.media_kind === 'image') &&
    !hasMediaFamilyExtractor(ctx.extractors, item.media_kind)
  ) {
    // Extract-before-screen exception (P9): only when no sandboxed media extractor is registered.
    const opts = { signal: ctx.signal, priority: 'background' as const };
    const res =
      item.media_kind === 'audio'
        ? await ctx.models.run(
            'transcribe',
            { audio_path: file.file_path, mime_type: file.mime_type },
            opts,
          )
        : await ctx.models.run(
            'see',
            { image_path: file.file_path, mime_type: file.mime_type, prompt: FIXED_SEE_PROMPT },
            opts,
          );
    if (ctx.signal.aborted) return;
    await writeExtract(ctx, {
      item_id: item.id,
      extract_status: 'ready',
      body_text: mergeWithCaption(item.body_text, res.output.text),
      extract_model: res.model_short_name,
    });
    return;
  }
  await skipOrKeepCaption(ctx, item, 'unsupported');
}

const EXTRACT_FAST_BATCH_MAX_ITEMS = 4; // number-ok: fast local CPU extractors (PDF/OOXML/text) drain quickly without blocking screen/embed
const EXTRACT_MEDIA_BATCH_MAX_ITEMS = 1; // number-ok: slow model-backed media extraction (see/transcribe) yields promptly after each item

export async function runPrepareStage(ctx: StageContext, lane?: ExtractWorkLane): Promise<boolean> {
  const maxBatch = lane === 'media' ? EXTRACT_MEDIA_BATCH_MAX_ITEMS : EXTRACT_FAST_BATCH_MAX_ITEMS;
  const pending = await ctx.store.nextPendingWork('extract', {
    limit: Math.min(ctx.limits.JUDGE_BATCH_SIZE, maxBatch),
    now_ms: ctx.nowMs(),
    ...(lane ? { extract_lane: lane } : {}),
  });
  if (pending.length === 0) return false;
  const originalsById = new Map<string, ItemOriginal | undefined>(
    pending.map((p) => [p.item_id, p.original]),
  );
  const items = orderByParent(
    await ctx.store.getItems(
      ctx.elevatedScope,
      pending.map((p) => p.item_id),
    ),
    (i) => i.id,
    (i) => i.parent_item_id,
  );
  if (items.length === 0) return false;
  const setFlight = (count: number) => {
    if (lane && ctx.setExtractLaneInFlight) {
      ctx.setExtractLaneInFlight(lane, count);
    } else {
      ctx.setStageInFlight('extract', count);
    }
  };
  setFlight(items.length);
  try {
    for (const item of items) {
      const itemStarted = ctx.nowMs();
      if (ctx.signal.aborted || item.status !== 'live' || item.extract_status !== 'pending') {
        continue;
      }
      try {
        const orig = originalsById.get(item.id);
        if (item.body_text !== null && !orig) {
          await writeExtract(ctx, { item_id: item.id, extract_status: 'ready' });
          ctx.recordCompleted?.('extract', 1, Math.max(1, ctx.nowMs() - itemStarted));
          continue;
        }
        if (item.names_only) {
          await skipOrKeepCaption(ctx, item, 'names_only');
          ctx.recordCompleted?.('extract', 1, Math.max(1, ctx.nowMs() - itemStarted));
          continue;
        }
        const resolved = await resolveExtractFile(ctx, item, orig);
        if (ctx.signal.aborted) break;
        if (resolved.kind === 'skip') {
          await skipOrKeepCaption(ctx, item, resolved.reason);
          ctx.recordCompleted?.('extract', 1, Math.max(1, ctx.nowMs() - itemStarted));
          continue;
        }
        if (resolved.kind === 'retry') {
          await ctx.recordFailure(item.id, 'extract', resolved.code);
          continue;
        }
        if (resolved.kind === 'failed') {
          await writeExtract(ctx, {
            item_id: item.id,
            extract_status: 'failed',
            extract_error: resolved.error,
          });
          ctx.recordCompleted?.('extract', 1, Math.max(1, ctx.nowMs() - itemStarted));
          continue;
        }
        try {
          await processExtractFile(ctx, item, resolved.file);
          ctx.recordCompleted?.('extract', 1, Math.max(1, ctx.nowMs() - itemStarted));
        } finally {
          await resolved.file.release?.();
        }
      } catch (err) {
        await handleStageErr(ctx, 'extract', [item.id], err);
      }
    }
  } finally {
    setFlight(0);
  }
  return true;
}
