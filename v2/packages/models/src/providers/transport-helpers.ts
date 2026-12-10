// Pure, timer-free, fetch-free helpers shared by transport.ts.

import type * as MC from '@olympus/memory-core';
import * as codecs from '../codecs.ts';
import { safeInstanceOf } from '../err-msg.ts';
import type { FixedEndingKey } from './endings.ts';

export class BodyErr extends Error {
  readonly kind: 'cancelled' | 'stall' | 'reset';
  readonly waitMs?: number;
  constructor(kind: 'cancelled' | 'stall' | 'reset', waitMs?: number) {
    super(kind);
    this.kind = kind;
    this.waitMs = waitMs;
  }
}

export type ClassifiedBodyErr =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'unexpected' }
  | {
      readonly kind: 'fixed';
      readonly ending: FixedEndingKey;
      readonly detail?: codecs.ModelErrorDetail;
      readonly nums?: codecs.ModelErrorNumbers;
    };

export const specKey = (s: MC.ModelSpec) =>
  `${s.short_name}\0${s.provider_model_id}\0${s.trust_kind}`;

export const isRedirect = (r: Response) =>
  (r.status >= 300 && r.status < 400) || r.type === 'opaqueredirect';

export function isLoopback(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function classifyBodyErr(err: unknown, signal?: AbortSignal): ClassifiedBodyErr {
  if (signal?.aborted) return { kind: 'cancelled' };
  if (safeInstanceOf(err, BodyErr)) {
    if (err.kind === 'cancelled') return { kind: 'cancelled' };
    const ending: FixedEndingKey =
      err.kind === 'stall' ? 'body: stalls between bytes' : 'body: connection reset';
    return {
      kind: 'fixed',
      ending,
      nums: err.waitMs !== undefined ? { waitMs: err.waitMs } : undefined,
    };
  }
  if (codecs.isCodecFailure(err) || safeInstanceOf(err, SyntaxError)) {
    return {
      kind: 'fixed',
      ending: 'body: undecodable success',
      detail: codecs.isCodecFailure(err) ? err.detail : undefined,
      nums: codecs.isCodecFailure(err) ? err.nums : undefined,
    };
  }
  return { kind: 'unexpected' };
}
