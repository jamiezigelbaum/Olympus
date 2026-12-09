// Single engine logger (Thirteenth step): closed log codes and places only,
// never an Error object or error message words.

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
const FRAME_RE = /^\s*at\s+/;

export interface UnexpectedErrorSummary {
  readonly [UNEXPECTED_ERROR_BRAND]: true;
  readonly errorClass: string;
  readonly frames: readonly string[];
}

export interface EngineLogEntry {
  readonly code: EngineLogCode;
  readonly place?: EngineLogPlace;
  readonly fault?: UnexpectedErrorSummary;
  readonly error?: never;
  readonly message?: never;
}

/** Extracts only class names and `at ` stack frames from an unexpected throw, never its words. */
export function summarizeUnexpectedError(thrown: unknown): UnexpectedErrorSummary {
  const classes = new Set<string>();
  const frames: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (seen.has(value)) return;
    seen.add(value);
    if (!(value instanceof Error)) {
      classes.add(value === null ? 'null' : typeof value);
      return;
    }
    const ctor = typeof value.constructor?.name === 'string' ? value.constructor.name : '';
    classes.add(CLASS_RE.test(ctor) ? ctor : CLASS_RE.test(value.name) ? value.name : 'Error');
    if (typeof value.stack === 'string') {
      const lines = value.stack.split('\n');
      const skip = FRAME_RE.test(lines[0] ?? '') ? 0 : value.message.split('\n').length;
      for (const line of lines.slice(skip)) {
        if (FRAME_RE.test(line)) frames.push(line);
      }
    }
    if (value instanceof AggregateError) {
      for (const inner of value.errors) visit(inner);
    }
    if ('cause' in value && value.cause !== undefined) visit(value.cause);
  };
  visit(thrown);
  return {
    [UNEXPECTED_ERROR_BRAND]: true,
    errorClass: [...classes].join(' <- ') || 'unknown',
    frames,
  };
}

export function logEngineEvent(entry: EngineLogEntry): void {
  const parts = ['[olympus-engine]', entry.code];
  if (entry.place) parts.push(entry.place);
  if (entry.fault) parts.push(entry.fault.errorClass);
  const head = parts.join(' ');
  console.error(entry.fault?.frames.length ? `${head}\n${entry.fault.frames.join('\n')}` : head);
}
