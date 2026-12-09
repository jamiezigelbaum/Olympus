// Security boundary primitives for @olympus/extract (Plan P9, 3.2, R37):
// closed error codes, single realpath containment helper, result normalization, and IPC framing.

import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type {
  ExtractRequest,
  ExtractResult,
  PreparedMediaInfo,
  RecordExtractResultInput,
} from '@olympus/memory-core';

export type ExtractErrorCode =
  | 'aborted'
  | 'child_stalled'
  | 'child_failed'
  | 'sandbox_unavailable'
  | 'unsupported_mime'
  | 'file_too_large'
  | 'file_empty'
  | 'file_not_found'
  | 'file_unreadable'
  | 'not_a_regular_file'
  | 'path_outside_root'
  | 'disallowed_job'
  | 'text_layer_present'
  | 'invalid_media'
  | 'audio_prep_failed'
  | 'audio_truncated'
  | 'audio_chunk_failed'
  | 'model_call_failed'
  | 'invalid_limit'
  | 'partial_read';

const ERROR_CODE_SET: ReadonlySet<string> = new Set(
  'aborted child_stalled child_failed sandbox_unavailable unsupported_mime file_too_large file_empty file_not_found file_unreadable not_a_regular_file path_outside_root disallowed_job text_layer_present invalid_media audio_prep_failed audio_truncated audio_chunk_failed model_call_failed invalid_limit partial_read'.split(
    ' ',
  ),
);

export function normalizeExtractErrorCode(
  value: unknown,
  fallback: ExtractErrorCode,
): ExtractErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value)
    ? (value as ExtractErrorCode)
    : fallback;
}

/** Closed-code error that never carries raw provider text, file text, file paths, or a cause. */
export class ExtractBoundaryError extends Error {
  readonly code: ExtractErrorCode;
  readonly retryable: boolean;

  constructor(code: ExtractErrorCode, retryable = false) {
    super(code);
    this.name = 'ExtractBoundaryError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface ResolvedAllowedFile {
  readonly realPath: string;
  readonly sizeBytes: number;
}

function mapFsErrorCode(err: unknown): ExtractErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'file_not_found' : 'file_unreadable';
}

/** Parent-side realpath containment helper choosing which regular file is handed into the sandbox. */
export async function resolveAllowedFile(
  filePath: string,
  allowedRoot?: string,
): Promise<ResolvedAllowedFile> {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new ExtractBoundaryError('file_not_found');
  }
  if (!isAbsolute(filePath)) {
    throw new ExtractBoundaryError('path_outside_root');
  }
  if (allowedRoot !== undefined && (typeof allowedRoot !== 'string' || !isAbsolute(allowedRoot))) {
    throw new ExtractBoundaryError('path_outside_root');
  }
  let realTarget: string;
  try {
    realTarget = await realpath(filePath);
  } catch (err) {
    throw new ExtractBoundaryError(mapFsErrorCode(err));
  }
  if (allowedRoot !== undefined) {
    let realRoot: string;
    try {
      realRoot = await realpath(allowedRoot);
    } catch {
      throw new ExtractBoundaryError('path_outside_root');
    }
    const rel = relative(realRoot, realTarget);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new ExtractBoundaryError('path_outside_root');
    }
  }
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(realTarget);
  } catch (err) {
    throw new ExtractBoundaryError(mapFsErrorCode(err));
  }
  if (!st.isFile()) {
    throw new ExtractBoundaryError('not_a_regular_file');
  }
  return { realPath: realTarget, sizeBytes: st.size };
}

/** Validates path containment, regular-file existence, and EXTRACT_MAX_FILE_BYTES once on source. */
export async function validateExtractInput(
  req: ExtractRequest,
  maxFileBytes: number,
  allowedRoot?: string,
): Promise<
  | { readonly ok: true; readonly realPath: string; readonly sizeBytes: number }
  | { readonly ok: false; readonly result: ExtractResult }
> {
  if (req.size_bytes > maxFileBytes) {
    return { ok: false, result: { status: 'skipped', reason: 'file_too_large' } };
  }
  try {
    const checked = await resolveAllowedFile(req.file_path, allowedRoot);
    if (checked.sizeBytes > maxFileBytes) {
      return { ok: false, result: { status: 'skipped', reason: 'file_too_large' } };
    }
    return { ok: true, realPath: checked.realPath, sizeBytes: checked.sizeBytes };
  } catch (err) {
    const code: ExtractErrorCode =
      err instanceof ExtractBoundaryError ? err.code : 'file_unreadable';
    return { ok: false, result: { status: 'failed', error: code, retryable: false } };
  }
}

/** Parses one framed child stdout line; unframed, malformed, or partial lines return null. */
export function parseFramedLine<T extends Record<string, unknown>>(
  line: string,
  prefix: string,
): T | null {
  const cleaned = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (!cleaned.startsWith(prefix)) return null;
  const body = cleaned.slice(prefix.length);
  if (body.length === 0 || !body.startsWith('{') || !body.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function normalizeMime(mime: string): string {
  return (mime.split(';')[0] ?? '').trim().toLowerCase();
}

export function mimeMatches(pattern: string, mime: string): boolean {
  const p = normalizeMime(pattern);
  const m = normalizeMime(mime);
  return p === '*/*' || p === m || (p.endsWith('/*') && m.startsWith(p.slice(0, -1)));
}

export function mergeSeeOutputText(output: {
  readonly text: string;
  readonly extracted_text?: string;
  readonly description?: string;
}): string {
  const parts: string[] = [];
  for (const raw of [output.text, output.extracted_text, output.description]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length === 0 || parts.some((existing) => existing.includes(trimmed))) continue;
    parts.push(trimmed);
  }
  return parts.join('\n');
}

export function normalizeExtractResult(raw: unknown): ExtractResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.status === 'ready' && typeof r.text === 'string') {
    const partialReason =
      typeof r.partial_reason === 'string'
        ? normalizeExtractErrorCode(r.partial_reason, 'partial_read')
        : undefined;
    const modelUsed =
      typeof r.model_used === 'string' || r.model_used === null ? r.model_used : undefined;
    const preparedMedia =
      r.prepared_media && typeof r.prepared_media === 'object'
        ? (r.prepared_media as PreparedMediaInfo)
        : undefined;
    return {
      status: 'ready',
      text: r.text,
      partial: Boolean(r.partial),
      ...(partialReason !== undefined ? { partial_reason: partialReason } : {}),
      ...(modelUsed !== undefined ? { model_used: modelUsed } : {}),
      ...(preparedMedia !== undefined ? { prepared_media: preparedMedia } : {}),
    };
  }
  if (r.status === 'skipped' && typeof r.reason === 'string') {
    return {
      status: 'skipped',
      reason: normalizeExtractErrorCode(r.reason, 'unsupported_mime'),
    };
  }
  if (r.status === 'failed' && typeof r.error === 'string') {
    return {
      status: 'failed',
      error: normalizeExtractErrorCode(r.error, 'child_failed'),
      retryable: Boolean(r.retryable),
    };
  }
  return null;
}

/** Maps ExtractResult into Store.recordExtractResult input: text enters body_text only. */
export function toRecordExtractResultInput(
  itemId: string,
  result: ExtractResult,
): RecordExtractResultInput {
  if (result.status === 'ready') {
    const hash = createHash('sha256').update(result.text, 'utf8').digest('hex');
    const partialCode = result.partial_reason
      ? normalizeExtractErrorCode(result.partial_reason, 'partial_read')
      : null;
    return {
      item_id: itemId,
      extract_status: 'ready',
      body_text: result.text,
      body_hash: hash,
      extract_partial: result.partial,
      extract_model: result.model_used ?? null,
      extract_error: partialCode,
    };
  }
  const errCode =
    result.status === 'skipped'
      ? normalizeExtractErrorCode(result.reason, 'unsupported_mime')
      : normalizeExtractErrorCode(result.error, 'child_failed');
  return {
    item_id: itemId,
    extract_status: result.status,
    body_text: null,
    body_hash: null,
    extract_partial: false,
    extract_model: null,
    extract_error: errCode,
  };
}
