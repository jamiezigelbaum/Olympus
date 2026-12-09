// In-memory `call_id` async-wait registry for verbs (Plan 5.1, R36).
// Expiry uses `limits.ASYNC_CALL_TTL_MS` + `nowMs`; wait budget uses `limits.SURFACE_WAIT_BUDGET_MS`.

import { createHash, randomUUID } from 'node:crypto';
import type { Limits } from '../limits.ts';
import type { ReadScope, VerbOutcome } from '../types.ts';

export type VerbName = 'list' | 'read' | 'search' | 'answer';

interface CallEntry {
  readonly callId: string;
  readonly verb: VerbName;
  readonly fingerprint: string;
  state: 'running' | 'done' | 'failed';
  result?: unknown;
  error?: unknown;
  finishedAt: number | null;
  promise: Promise<void>;
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const pairs = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, val]) => `${JSON.stringify(k)}:${stableJson(val)}`);
  return `{${pairs.join(',')}}`;
}

function fingerprintOf(verb: VerbName, scope: ReadScope, input: object): string {
  const clean = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'call_id'));
  const unitsKey = scope.secureUnits === undefined ? '*' : [...scope.secureUnits].sort().join(',');
  return createHash('sha256')
    .update(`${verb}:${scope.maxLevel}:${scope.callerId}:${unitsKey}:${stableJson(clean)}`)
    .digest('hex');
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === 'string' ? signal.reason : 'Verb call aborted');
  err.name = 'AbortError';
  return err;
}

function waitBudget(
  promise: Promise<void>,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<boolean>((resolve, reject) => {
    let done = false;
    const end = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => end(() => reject(abortError(signal!)));
    const timer = setTimeout(() => end(() => resolve(false)), Math.max(0, budgetMs));
    (timer as { unref?: () => void }).unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => end(() => resolve(true)),
      () => end(() => resolve(true)),
    );
  });
}

export function createAsyncCallRegistry(limits: Limits, nowMs: () => number) {
  const entries = new Map<string, CallEntry>();
  const expiredIds = new Set<string>();
  return {
    async run<T extends object>(
      verb: VerbName,
      scope: ReadScope,
      input: { readonly call_id?: string },
      signal: AbortSignal | undefined,
      execute: () => Promise<T>,
    ): Promise<VerbOutcome<T>> {
      const now = nowMs();
      for (const [id, e] of entries) {
        if (e.finishedAt !== null && now - e.finishedAt >= limits.ASYNC_CALL_TTL_MS) {
          entries.delete(id);
          expiredIds.add(id);
        }
      }
      const fp = fingerprintOf(verb, scope, input);
      let entry: CallEntry | undefined;
      if (input.call_id !== undefined) {
        if (expiredIds.has(input.call_id)) {
          throw new Error(`Expired call_id: ${input.call_id}`);
        }
        const existing = entries.get(input.call_id);
        if (existing) {
          if (existing.verb !== verb || existing.fingerprint !== fp) {
            throw new Error(`call_id does not match caller scope or input: ${input.call_id}`);
          }
          entry = existing;
        }
      }
      if (!entry) {
        const callId = input.call_id ?? randomUUID();
        entry = {
          callId,
          verb,
          fingerprint: fp,
          state: 'running',
          finishedAt: null,
          promise: Promise.resolve(),
        };
        entry.promise = Promise.resolve()
          .then(execute)
          .then(
            (res) => {
              entry!.state = 'done';
              entry!.result = res;
              entry!.finishedAt = nowMs();
            },
            (err: unknown) => {
              entry!.state = 'failed';
              entry!.error = err;
              entry!.finishedAt = nowMs();
            },
          );
        entries.set(callId, entry);
      }
      if (entry.state === 'running') {
        const settled = await waitBudget(entry.promise, limits.SURFACE_WAIT_BUDGET_MS, signal);
        if (!settled && entry.state === 'running') {
          return { status: 'running', call_id: entry.callId, stage: verb };
        }
      }
      if (entry.state === 'failed') throw entry.error;
      return { status: 'done', ...(entry.result as T) };
    },
  };
}
