// Per-router serialized spend gate and spend accounting for billed model requests (L3 rule 3).
// Sole file in src/ that calls checkDailyCap() and recordSpend() on ModelSpendLedger.

import type {
  Limits,
  ModelCallError,
  ModelJob,
  ModelSpec,
  ModelSpendCapStatus,
  ModelSpendLedger,
  ModelSpendReport,
} from '@olympus/memory-core';
import { cancelledError, modelError, readNonNegativeQuirk, type TokenUsage } from '../codecs.ts';

export interface SpendRow {
  readonly bucket: string;
  readonly job: ModelJob;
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
  readonly ledger: ModelSpendLedger;
}

export interface SpendGateAdmitInput {
  readonly bucket: string;
  readonly ledger: ModelSpendLedger;
  readonly spec: ModelSpec;
  readonly estimateMicrousd: number;
  readonly signal?: AbortSignal;
  readonly priorSpend?: ModelSpendReport;
}

export interface SpendGateSettleInput {
  readonly job: ModelJob;
  readonly model_short_name: string;
  readonly cost_microusd: number;
  readonly units?: number;
}

export interface SpendGateOptions {
  readonly limits: Limits;
  readonly now?: () => number;
}

export interface SpendGate {
  admit(input: SpendGateAdmitInput): Promise<SpendReservation>;
  settle(reservation: SpendReservation, row: SpendGateSettleInput): Promise<void>;
}

export interface StepSpendInput {
  readonly usage?: TokenUsage;
  readonly fallbackInputChars: number;
  readonly fallbackOutputChars: number;
  readonly estimatedOutputTokens?: number;
  readonly audioSeconds?: number;
  readonly imageCount?: number;
}

interface PendingSpendRow {
  readonly ledger: ModelSpendLedger;
  readonly row: SpendRow;
}

interface BucketState {
  tail: Promise<void>;
  readonly reservations: Map<number, SpendReservation>;
  readonly pending: PendingSpendRow[];
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().split('T')[0]!;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function attachSpend(err: ModelCallError, spend?: ModelSpendReport): ModelCallError {
  if (!spend) {
    return err;
  }
  const spec = { provider: err.provider, short_name: err.model_short_name } as ModelSpec;
  return modelError(err.kind, spec, err.retryable, err.message, err.cause, spend);
}

export function computeStepSpend(
  spec: ModelSpec,
  billed: boolean,
  bucket: string,
  m: StepSpendInput,
): ModelSpendReport {
  const inTok =
    m.usage?.inputTokens ??
    (billed ? Math.max(1, Math.ceil(m.fallbackInputChars / 2)) : undefined);
  const outTok =
    m.usage?.outputTokens ??
    (billed && m.estimatedOutputTokens !== undefined && m.estimatedOutputTokens > 0
      ? m.estimatedOutputTokens
      : billed && m.fallbackOutputChars > 0
        ? Math.ceil(m.fallbackOutputChars / 2)
        : undefined);
  const meta = {
    ...(inTok !== undefined ? { input_tokens: inTok } : {}),
    ...(outTok !== undefined ? { output_tokens: outTok } : {}),
    ...(m.audioSeconds !== undefined ? { audio_seconds: m.audioSeconds } : {}),
    ...(m.imageCount !== undefined ? { image_count: m.imageCount } : {}),
  };
  if (!billed) {
    return { bucket, cost_microusd: 0, ...meta };
  }
  const inRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_in') ?? 0;
  const outRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_1m_out') ?? 0;
  const audioRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0;
  const imageRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_image') ?? 0;
  const callRate = readNonNegativeQuirk(spec, 'pricing_microusd_per_call') ?? 0;
  const raw =
    ((inTok ?? 0) * inRate + (outTok ?? 0) * outRate) / 1_000_000 +
    (m.audioSeconds ?? 0) * audioRate +
    (m.imageCount ?? 0) * imageRate +
    callRate;
  return { bucket, cost_microusd: Math.max(1, Math.ceil(raw)), ...meta };
}

export function mergeSpend(
  base: ModelSpendReport | undefined,
  delta: ModelSpendReport,
): ModelSpendReport {
  if (!base) {
    return delta;
  }
  const add = (a?: number, b?: number) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const inT = add(base.input_tokens, delta.input_tokens);
  const outT = add(base.output_tokens, delta.output_tokens);
  const aud = add(base.audio_seconds, delta.audio_seconds);
  const img = add(base.image_count, delta.image_count);
  return {
    bucket: delta.bucket,
    cost_microusd: base.cost_microusd + delta.cost_microusd,
    ...(inT !== undefined ? { input_tokens: inT } : {}),
    ...(outT !== undefined ? { output_tokens: outT } : {}),
    ...(aud !== undefined ? { audio_seconds: aud } : {}),
    ...(img !== undefined ? { image_count: img } : {}),
  };
}

function sumReservationsForDay(
  reservations: ReadonlyMap<number, SpendReservation>,
  dayUtc: string,
): number {
  let total = 0;
  for (const res of reservations.values()) {
    if (res.dayUtc === dayUtc) {
      total += res.estimateMicrousd;
    }
  }
  return total;
}

function sumPendingForDay(pending: readonly PendingSpendRow[], dayUtc: string): number {
  let total = 0;
  for (const item of pending) {
    if (item.row.day_utc === dayUtc) {
      total += item.row.cost_microusd;
    }
  }
  return total;
}

export function createSpendGate(options: SpendGateOptions): SpendGate {
  const { limits } = options;
  const now = options.now ?? Date.now;
  const buckets = new Map<string, BucketState>();
  let nextReservationId = 1;

  function stateFor(bucket: string): BucketState {
    let state = buckets.get(bucket);
    if (!state) {
      state = {
        tail: Promise.resolve(),
        reservations: new Map(),
        pending: [],
      };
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

  return {
    admit(input: SpendGateAdmitInput): Promise<SpendReservation> {
      const { bucket, ledger, spec, estimateMicrousd, signal, priorSpend } = input;
      return enqueue(bucket, async () => {
        if (signal?.aborted) {
          throw cancelledError(spec, signal.reason, priorSpend);
        }
        const state = stateFor(bucket);

        while (state.pending.length > 0) {
          if (signal?.aborted) {
            throw cancelledError(spec, signal.reason, priorSpend);
          }
          const next = state.pending[0]!;
          try {
            await next.ledger.recordSpend(next.row);
            state.pending.shift();
          } catch (err) {
            if (signal?.aborted) {
              throw cancelledError(spec, signal.reason, priorSpend);
            }
            const msg =
              `Spend could not be recorded for bucket "${bucket}"; refusing to send: ` +
              formatError(err);
            throw modelError('provider_error', spec, true, msg, err, priorSpend);
          }
        }

        if (signal?.aborted) {
          throw cancelledError(spec, signal.reason, priorSpend);
        }

        const dayUtc = utcDay(now());
        let cap: ModelSpendCapStatus;
        try {
          cap = await ledger.checkDailyCap(bucket, dayUtc);
        } catch (err) {
          if (signal?.aborted) {
            throw cancelledError(spec, signal.reason, priorSpend);
          }
          const msg =
            `Spend could not be recorded because the ledger read failed for bucket "${bucket}": ` +
            formatError(err);
          throw modelError('provider_error', spec, true, msg, err, priorSpend);
        }

        if (signal?.aborted) {
          throw cancelledError(spec, signal.reason, priorSpend);
        }

        const limit = cap.cap_microusd ?? limits.PROVIDER_DAILY_CAP_MICROUSD;
        const reserved = sumReservationsForDay(state.reservations, dayUtc);
        const pending = sumPendingForDay(state.pending, dayUtc);
        const committed = cap.spent_microusd + reserved + pending;
        if (!cap.allowed || committed + estimateMicrousd > limit) {
          const msg =
            `Daily cap reached (${committed} + ${estimateMicrousd} > ${limit} ` +
            `microUSD on ${dayUtc})`;
          throw modelError('cap_reached', spec, false, msg, undefined, priorSpend);
        }

        const id = nextReservationId;
        nextReservationId += 1;
        const reservation: SpendReservation = {
          id,
          bucket,
          dayUtc,
          estimateMicrousd,
          ledger,
        };
        state.reservations.set(id, reservation);
        return reservation;
      });
    },

    settle(reservation: SpendReservation, row: SpendGateSettleInput): Promise<void> {
      return enqueue(reservation.bucket, async () => {
        const state = stateFor(reservation.bucket);
        const fullRow: SpendRow = {
          bucket: reservation.bucket,
          job: row.job,
          model_short_name: row.model_short_name,
          day_utc: reservation.dayUtc,
          cost_microusd: row.cost_microusd,
          ...(row.units !== undefined ? { units: row.units } : {}),
        };
        try {
          await reservation.ledger.recordSpend(fullRow);
        } catch {
          state.pending.push({ ledger: reservation.ledger, row: fullRow });
        } finally {
          state.reservations.delete(reservation.id);
        }
      });
    },
  };
}
