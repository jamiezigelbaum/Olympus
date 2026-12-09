// Single engine logger (Thirteenth & Fourteenth steps): closed log codes and places only,
// constructor class name only, and shipped engine file frames only — never any error text.

import { readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ENGINE_V1_ROUTES, EnginePart } from './api-types.ts';

export const ENGINE_LOG_CODES = [
  'engine_startup_failed',
  'background_start_failed',
  'route_unexpected_error',
  'session_renewal_failed',
  'http_send_failed',
  'http_fallback_send_failed',
  'policy_approval_reconcile_failed',
  'restart_request_failed',
  'restart_shutdown_failed',
  'signal_shutdown_failed',
] as const;

export type EngineLogCode = (typeof ENGINE_LOG_CODES)[number];
export type RoutePattern = (typeof ENGINE_V1_ROUTES)[keyof typeof ENGINE_V1_ROUTES];
export type EngineLogPlace = EnginePart | RoutePattern | 'request';

const UNEXPECTED_ERROR_BRAND: unique symbol = Symbol('unexpected_error');
const CLASS_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SOURCE_FILE_RE = /\.[cm]?[jt]s$/;
const PAREN_FRAME_RE = /^\s*at\s+.*\(([^()]+):(\d+):(\d+)\)\s*$/;
const BARE_FRAME_RE = /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;

const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = resolve(ENGINE_DIR, '../..');
const SHIPPED_FILES = new Map<string, string>();

const safeRead = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

function collectShippedFiles(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) collectShippedFiles(abs);
    else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
      const rel = relative(INSTALL_ROOT, abs).split(sep).join('/');
      SHIPPED_FILES.set(resolve(abs), rel);
      const real = safeRead(() => realpathSync(abs));
      if (real) SHIPPED_FILES.set(real, rel);
    }
  }
}
collectShippedFiles(ENGINE_DIR);

function constructorClassName(error: Error): string {
  const name = safeRead(() => {
    const proto: unknown = Object.getPrototypeOf(error);
    const ctor = (proto as { constructor?: unknown } | null)?.constructor;
    const desc = typeof ctor === 'function' ? Object.getOwnPropertyDescriptor(ctor, 'name') : null;
    return desc && 'value' in desc ? desc.value : undefined;
  });
  return typeof name === 'string' && CLASS_RE.test(name) ? name : 'Error';
}

function parseShippedFrame(line: string): string | null {
  const match = PAREN_FRAME_RE.exec(line) ?? BARE_FRAME_RE.exec(line);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const rawLoc = match[1].trim();
  const filePath = rawLoc.startsWith('file://') ? safeRead(() => fileURLToPath(rawLoc)) : rawLoc;
  if (!filePath) return null;
  const rel = SHIPPED_FILES.get(resolve(INSTALL_ROOT, filePath));
  return rel ? `    at ${rel}:${match[2]}:${match[3]}` : null;
}

export interface UnexpectedErrorSummary {
  readonly [UNEXPECTED_ERROR_BRAND]: true;
  readonly errorClass: string;
  readonly frames: readonly string[];
  readonly droppedFrames: number;
}

export interface EngineLogEntry {
  readonly code: EngineLogCode;
  readonly place?: EngineLogPlace;
  readonly fault?: UnexpectedErrorSummary;
  readonly error?: never;
  readonly message?: never;
}

/** Extracts only constructor class names and shipped-file stack frames, never error text. */
export function summarizeUnexpectedError(thrown: unknown): UnexpectedErrorSummary {
  const classes = new Set<string>();
  const frames: string[] = [];
  let droppedFrames = 0;
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (seen.has(value)) return;
    seen.add(value);
    if (!safeRead(() => value instanceof Error)) {
      classes.add(value === null ? 'null' : typeof value);
      return;
    }
    const err = value as Error;
    classes.add(constructorClassName(err));
    const stack = safeRead(() => err.stack);
    if (typeof stack === 'string') {
      for (const line of stack.split('\n')) {
        const frame = parseShippedFrame(line);
        if (frame) frames.push(frame);
        else if (line.trim().length > 0) droppedFrames += 1;
      }
    }
    if (safeRead(() => err instanceof AggregateError)) {
      const innerErrors = safeRead(() => (err as AggregateError).errors);
      if (Array.isArray(innerErrors)) {
        for (const inner of innerErrors) visit(inner);
      }
    }
    const cause = safeRead(() => ('cause' in err ? err.cause : undefined));
    if (cause !== undefined) visit(cause);
  };
  visit(thrown);
  return {
    [UNEXPECTED_ERROR_BRAND]: true,
    errorClass: [...classes].join(' <- ') || 'unknown',
    frames,
    droppedFrames,
  };
}

export function logEngineEvent(entry: EngineLogEntry): void {
  const parts = ['[olympus-engine]', entry.code];
  if (entry.place) parts.push(entry.place);
  if (entry.fault) parts.push(entry.fault.errorClass);
  const head = parts.join(' ');
  console.error(entry.fault?.frames.length ? `${head}\n${entry.fault.frames.join('\n')}` : head);
}
