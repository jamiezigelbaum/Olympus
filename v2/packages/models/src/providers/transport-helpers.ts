// Pure, timer-free, fetch-free helpers shared by transport.ts.

import type * as MC from '@olympus/memory-core';
import * as codecs from '../codecs.ts';
import { safeInstanceOf } from '../err-msg.ts';
import type { FixedEndingKey } from './endings.ts';

export class BodyErr extends Error {
  readonly kind: 'cancelled' | 'stall' | 'reset';
  readonly messagePrefix?: string;
  constructor(
    kind: 'cancelled' | 'stall' | 'reset',
    message?: string,
    cause?: unknown,
    messagePrefix?: string,
  ) {
    super(message ?? '', cause !== undefined ? { cause } : undefined);
    this.kind = kind;
    this.messagePrefix = messagePrefix;
  }
}

export type ClassifiedBodyErr =
  | { readonly kind: 'cancelled'; readonly cause?: unknown }
  | { readonly kind: 'unexpected' }
  | {
      readonly kind: 'fixed';
      readonly ending: FixedEndingKey;
      readonly message?: string;
      readonly messagePrefix?: string;
      readonly cause?: unknown;
    };

export const specKey = (s: MC.ModelSpec) =>
  `${s.short_name}\0${s.provider_model_id}\0${s.trust_kind}`;

export const isRedirect = (r: Response) =>
  (r.status >= 300 && r.status < 400) || r.type === 'opaqueredirect';

export const stallMsg = (first: boolean, job: MC.ModelJob, s: MC.ModelSpec, ms: number) =>
  `Model response stalled ${first ? 'waiting for first byte' : 'between bytes'} on "${job}" (${s.provider}/${s.short_name}) after ${ms}ms`;

export function isLoopback(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export async function raceAbort<T>(
  p: Promise<T>,
  sig: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  p.catch(() => undefined);
  if (sig.aborted) {
    onAbort?.();
    throw sig.reason;
  }
  let fn: (() => void) | undefined;
  const aborted = new Promise<never>((_, rej) => {
    fn = () => {
      onAbort?.();
      rej(sig.reason);
    };
    sig.addEventListener('abort', fn, { once: true });
  });
  try {
    return await Promise.race([p, aborted]);
  } finally {
    if (fn) sig.removeEventListener('abort', fn);
  }
}

export function classifyBodyErr(err: unknown, signal?: AbortSignal): ClassifiedBodyErr {
  if (signal?.aborted) return { kind: 'cancelled', cause: signal.reason };
  if (safeInstanceOf(err, BodyErr)) {
    if (err.kind === 'cancelled') return { kind: 'cancelled', cause: err.cause };
    const ending: FixedEndingKey =
      err.kind === 'stall' ? 'body: stalls between bytes' : 'body: connection reset';
    return {
      kind: 'fixed',
      ending,
      message: err.message || undefined,
      messagePrefix: err.messagePrefix,
      cause: err.cause,
    };
  }
  if (codecs.isCodecFailure(err) || safeInstanceOf(err, SyntaxError)) {
    return { kind: 'fixed', ending: 'body: undecodable success', cause: err };
  }
  return { kind: 'unexpected' };
}
