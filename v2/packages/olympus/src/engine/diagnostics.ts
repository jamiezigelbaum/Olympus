// Opt-in local-only, strictly content-free HTTP request diagnostic logger.
// Off by default; never transmits over the network; never records user text,
// queries, titles, filenames, item IDs, or arbitrary error messages.

import { appendFile, chmod, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HttpResponseSpec } from './http-server.ts';

export const DIAGNOSTICS_FILENAME = 'diagnostics.jsonl';
const MAX_DIAGNOSTICS_BYTES = 10 * 1024 * 1024; // number-ok: 10 MiB local ring cap
const MAX_KEY_COUNT = 20; // number-ok: bounded diagnostic key list
const SAFE_KEY_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const VALIDATION_FIELD_RE = /^(body(?:\.[a-zA-Z0-9_-]+)*):/;

export interface DiagnosticEntry {
  readonly ts: number;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly duration_ms: number;
  readonly surface?: string;
  readonly secure_agent?: boolean;
  readonly session_kind?: string;
  readonly error_code?: string;
  readonly validation_field?: string;
  readonly body_keys?: readonly string[];
  readonly filter_keys?: readonly string[];
  readonly result_count?: number;
  readonly omitted_count?: number;
  readonly withheld_count?: number;
  readonly response_bytes?: number;
  readonly has_approval_required?: boolean;
}

export interface DiagnosticLogger {
  readonly filePath: string;
  record(entry: DiagnosticEntry): void;
  flush(): Promise<void>;
}

export interface DiagnosticLoggerOptions {
  readonly dataDir: string;
  readonly maxBytes?: number;
}

function safeSortedKeys(
  value: unknown,
  exclude?: ReadonlySet<string>,
): readonly string[] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (exclude?.has(key)) continue;
    if (SAFE_KEY_RE.test(key)) out.push(key);
    if (out.length >= MAX_KEY_COUNT) break;
  }
  if (out.length === 0) return undefined;
  out.sort();
  return out;
}

const EXCLUDE_BODY_KEYS = new Set(['turn']);

export function summarizeRequestShape(body: unknown): {
  readonly body_keys?: readonly string[];
  readonly filter_keys?: readonly string[];
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const rec = body as Record<string, unknown>;
  const body_keys = safeSortedKeys(rec, EXCLUDE_BODY_KEYS);
  const filter_keys = safeSortedKeys(rec.filter);
  return {
    ...(body_keys ? { body_keys } : {}),
    ...(filter_keys ? { filter_keys } : {}),
  };
}

export function summarizeResponseMetrics(
  spec: HttpResponseSpec,
): Pick<
  DiagnosticEntry,
  | 'error_code'
  | 'validation_field'
  | 'result_count'
  | 'omitted_count'
  | 'withheld_count'
  | 'response_bytes'
  | 'has_approval_required'
> {
  if (spec.binary !== undefined) {
    return { response_bytes: spec.binary.bytes.byteLength };
  }
  const body = spec.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const rec = body as Record<string, unknown>;

  if (rec.ok === false && rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
    const err = rec.error as Record<string, unknown>;
    const error_code =
      typeof err.code === 'string' && SAFE_KEY_RE.test(err.code) ? err.code : undefined;
    let validation_field: string | undefined;
    if (error_code === 'bad_request' && typeof err.message === 'string') {
      const m = VALIDATION_FIELD_RE.exec(err.message);
      if (m?.[1]) validation_field = m[1];
    }
    const detail = err.detail;
    const has_approval_required =
      Boolean(
        detail &&
          typeof detail === 'object' &&
          !Array.isArray(detail) &&
          'approval_required' in detail &&
          (detail as Record<string, unknown>).approval_required,
      ) || undefined;
    return {
      ...(error_code ? { error_code } : {}),
      ...(validation_field ? { validation_field } : {}),
      ...(has_approval_required ? { has_approval_required } : {}),
    };
  }

  let result_count: number | undefined;
  let withheld_count: number | undefined;
  const listKeys = ['hits', 'messages', 'items', 'rows', 'results'] as const;
  const presentLists = listKeys.filter((k) => Array.isArray(rec[k]));
  const listKey =
    presentLists.find((k) => (rec[k] as readonly unknown[]).length > 0) ?? presentLists[0];
  if (listKey) {
    const arr = rec[listKey] as readonly unknown[];
    result_count = arr.length;
    let withheld = 0;
    for (const item of arr) {
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>).content_withheld === true
      ) {
        withheld += 1;
      }
    }
    if (withheld > 0) withheld_count = withheld;
  }

  let omitted_count: number | undefined;
  if (typeof rec.omitted_secure_count === 'number' && Number.isFinite(rec.omitted_secure_count)) {
    omitted_count = rec.omitted_secure_count;
  } else if (typeof rec.omitted === 'number' && Number.isFinite(rec.omitted)) {
    omitted_count = rec.omitted;
  }

  const has_approval_required =
    Boolean('approval_required' in rec && rec.approval_required) || undefined;

  return {
    ...(result_count !== undefined ? { result_count } : {}),
    ...(omitted_count !== undefined ? { omitted_count } : {}),
    ...(withheld_count !== undefined ? { withheld_count } : {}),
    ...(has_approval_required ? { has_approval_required } : {}),
  };
}

export function createDiagnosticLogger(options: DiagnosticLoggerOptions): DiagnosticLogger {
  const filePath = join(options.dataDir, DIAGNOSTICS_FILENAME);
  const rotatedPath = `${filePath}.1`;
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_DIAGNOSTICS_BYTES); // number-ok: minimum 1 KiB cap
  let chain: Promise<void> = Promise.resolve();
  let dirReady = false;

  const writeLine = async (line: string): Promise<void> => {
    try {
      if (!dirReady) {
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      try {
        const info = await stat(filePath);
        if (info.size >= maxBytes) {
          await rename(filePath, rotatedPath);
        }
      } catch {
        // File does not exist yet.
      }
      await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
      try {
        await chmod(filePath, 0o600);
      } catch {
        // Best-effort permission lock.
      }
    } catch {
      // Best-effort: diagnostic logging never interferes with serving requests.
    }
  };

  return {
    filePath,
    record(entry: DiagnosticEntry): void {
      const line = `${JSON.stringify(entry)}\n`;
      chain = chain.then(() => writeLine(line));
    },
    flush(): Promise<void> {
      return chain;
    },
  };
}
