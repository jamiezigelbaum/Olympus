// Per-router serialized spend gate and spend accounting for billed model requests (L3 rule 3).
// Sole file in src/ that calls checkDailyCap() and recordSpend() on ModelSpendLedger.

import type * as MC from '@olympus/memory-core';
import { readNonNegativeQuirk, type TokenUsage } from '../codecs.ts';

export interface SpendRow {
  readonly bucket: string;
  readonly job: MC.ModelJob;
  readonly model_short_name: string;
  readonly day_utc: string;
  readonly cost_microusd: number;
  readonly units?: number;
}

export interface SpendReservation {
  readonly id: number;
  readonly bucket: string;
  readonly dayUtc: string;
  readonly estimateMicrousd: number;
  readonly ledger: MC.ModelSpendLedger;
}

export type SpendAdmitResult =
  | { readonly ok: true; readonly reservation: SpendReservation }
  | {
      readonly ok: false;
      readonly ending: 'admit: cap reached' | 'admit: ledger unavailable';
      readonly message: string;
      readonly cause?: unknown;
    }
  | { readonly ok: false; readonly ending: 'any: caller cancels'; readonly cause?: unknown };

export interface SpendGate {
  admit(input: {
    bucket: string;
    ledger: MC.ModelSpendLedger;
    estimateMicrousd: number;
    signal?: AbortSignal;
  }): Promise<SpendAdmitResult>;
  settle(
    reservation: SpendReservation,
    row: { job: MC.ModelJob; model_short_name: string; cost_microusd: number; units?: number },
  ): Promise<void>;
  releaseReservation(reservation: SpendReservation): Promise<void>;
}

interface BucketState {
  tail: Promise<void>;
  reservations: Map<number, SpendReservation>;
  pending: Array<{ ledger: MC.ModelSpendLedger; row: SpendRow }>;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().split('T')[0]!;
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function priceFromCounts(
  spec: MC.ModelSpec,
  billed: boolean,
  bucket: string,
  c: { inputTokens?: number; outputTokens?: number; audioSeconds?: number; imageCount?: number },
): MC.ModelSpendReport {
  const out: Record<string, unknown> = { bucket, cost_microusd: 0 };
  if (c.inputTokens !== undefined) out.input_tokens = c.inputTokens;
  if (c.outputTokens !== undefined) out.output_tokens = c.outputTokens;
  if (c.audioSeconds !== undefined) out.audio_seconds = c.audioSeconds;
  if (c.imageCount !== undefined) out.image_count = c.imageCount;
  if (!billed) return out as unknown as MC.ModelSpendReport;
  const q = (k: string) => readNonNegativeQuirk(spec, k) ?? 0;
  const raw =
    ((c.inputTokens ?? 0) * q('pricing_microusd_per_1m_in') +
      (c.outputTokens ?? 0) * q('pricing_microusd_per_1m_out')) /
      1_000_000 +
    (c.audioSeconds ?? 0) * q('pricing_microusd_per_audio_second') +
    (c.imageCount ?? 0) * q('pricing_microusd_per_image') +
    q('pricing_microusd_per_call');
  out.cost_microusd = Math.max(1, Math.ceil(raw));
  return out as unknown as MC.ModelSpendReport;
}

export function estimateStepSpend(
  spec: MC.ModelSpec,
  billed: boolean,
  bucket: string,
  i: {
    fallbackInputChars: number;
    maxOutputTokens?: number;
    audioSeconds?: number;
    imageCount?: number;
  },
): MC.ModelSpendReport {
  const inputTokens = billed ? Math.max(1, Math.ceil(i.fallbackInputChars / 2)) : undefined;
  const outputTokens =
    billed && i.maxOutputTokens && i.maxOutputTokens > 0 ? i.maxOutputTokens : undefined;
  return priceFromCounts(spec, billed, bucket, {
    inputTokens,
    outputTokens,
    audioSeconds: i.audioSeconds,
    imageCount: i.imageCount,
  });
}

export function computeUsageSpend(
  spec: MC.ModelSpec,
  billed: boolean,
  bucket: string,
  i: { usage: TokenUsage; audioSeconds?: number; imageCount?: number },
): MC.ModelSpendReport {
  return priceFromCounts(spec, billed, bucket, {
    inputTokens: i.usage.inputTokens,
    outputTokens: i.usage.outputTokens,
    audioSeconds: i.audioSeconds,
    imageCount: i.imageCount,
  });
}

export function mergeSpend(
  base: MC.ModelSpendReport | undefined,
  delta: MC.ModelSpendReport,
): MC.ModelSpendReport {
  if (!base) return delta;
  const out: Record<string, unknown> = {
    bucket: delta.bucket,
    cost_microusd: base.cost_microusd + delta.cost_microusd,
  };
  for (const k of ['input_tokens', 'output_tokens', 'audio_seconds', 'image_count'] as const) {
    if (base[k] !== undefined || delta[k] !== undefined) out[k] = (base[k] ?? 0) + (delta[k] ?? 0);
  }
  return out as unknown as MC.ModelSpendReport;
}

export function createSpendGate(options: { limits: MC.Limits; now?: () => number }): SpendGate {
  const { limits } = options;
  const now = options.now ?? Date.now;
  const buckets = new Map<string, BucketState>();
  let nextId = 1;

  function stateFor(bucket: string): BucketState {
    let state = buckets.get(bucket);
    if (!state) {
      state = { tail: Promise.resolve(), reservations: new Map(), pending: [] };
      buckets.set(bucket, state);
    }
    return state;
  }

  function enqueue<T>(bucket: string, task: () => Promise<T>): Promise<T> {
    const state = stateFor(bucket);
    const run = state.tail.then(task, task);
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const cancel = (s?: AbortSignal): SpendAdmitResult => ({
    ok: false,
    ending: 'any: caller cancels',
    cause: s?.reason,
  });
  const deny = (
    ending: 'admit: cap reached' | 'admit: ledger unavailable',
    message: string,
    cause?: unknown,
  ): SpendAdmitResult => ({
    ok: false,
    ending,
    message,
    cause,
  });

  return {
    admit: ({ bucket, ledger, estimateMicrousd, signal }) =>
      enqueue(bucket, async (): Promise<SpendAdmitResult> => {
        if (signal?.aborted) return cancel(signal);
        const state = stateFor(bucket);
        while (state.pending.length > 0) {
          if (signal?.aborted) return cancel(signal);
          const next = state.pending[0]!;
          try {
            await next.ledger.recordSpend(next.row);
            state.pending.shift();
          } catch (err) {
            if (signal?.aborted) return cancel(signal);
            return deny(
              'admit: ledger unavailable',
              `Spend could not be recorded for bucket "${bucket}"; refusing to send: ${errText(err)}`,
              err,
            );
          }
        }
        if (signal?.aborted) return cancel(signal);
        const dayUtc = utcDay(now());
        let cap: MC.ModelSpendCapStatus;
        try {
          cap = await ledger.checkDailyCap(bucket, dayUtc);
        } catch (err) {
          if (signal?.aborted) return cancel(signal);
          return deny(
            'admit: ledger unavailable',
            `Spend could not be recorded because the ledger read failed for bucket "${bucket}": ${errText(err)}`,
            err,
          );
        }
        if (signal?.aborted) return cancel(signal);
        const limit = cap.cap_microusd ?? limits.PROVIDER_DAILY_CAP_MICROUSD;
        let committed = cap.spent_microusd;
        for (const r of state.reservations.values())
          if (r.dayUtc === dayUtc) committed += r.estimateMicrousd;
        for (const p of state.pending)
          if (p.row.day_utc === dayUtc) committed += p.row.cost_microusd;
        if (!cap.allowed || committed + estimateMicrousd > limit) {
          return deny(
            'admit: cap reached',
            `Daily cap reached (${committed} + ${estimateMicrousd} > ${limit} microUSD on ${dayUtc})`,
          );
        }
        const reservation: SpendReservation = {
          id: nextId++,
          bucket,
          dayUtc,
          estimateMicrousd,
          ledger,
        };
        state.reservations.set(reservation.id, reservation);
        return { ok: true, reservation };
      }),

    settle: (reservation, row) =>
      enqueue(reservation.bucket, async () => {
        const state = stateFor(reservation.bucket);
        const fullRow: SpendRow = {
          ...row,
          bucket: reservation.bucket,
          day_utc: reservation.dayUtc,
        };
        try {
          await reservation.ledger.recordSpend(fullRow);
        } catch {
          state.pending.push({ ledger: reservation.ledger, row: fullRow });
        } finally {
          state.reservations.delete(reservation.id);
        }
      }),

    releaseReservation: (reservation) =>
      enqueue(reservation.bucket, async () => {
        stateFor(reservation.bucket).reservations.delete(reservation.id);
      }),
  };
}
