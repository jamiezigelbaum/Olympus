// Shared per-bucket daily spend reservation guard for concurrent metered syncs (Plan 11.6, step-back g).
// Sets aside one request's estimate before sending and reconciles once recordSpend commits.

import type { ConnectorSpendInput, SourceCostModel } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';

export const utcDayString = (ms: number): string => new Date(ms).toISOString().slice(0, 10); // number-ok: ISO-8601 YYYY-MM-DD length

export interface SpendReservation {
  readonly bucket: string;
  readonly dayUtc: string;
  readonly microusd: number;
  release(): void;
}

export interface SpendGuard {
  isCapReached(
    store: Store,
    costModel: SourceCostModel,
    limits: Limits,
    nowMs: number,
  ): Promise<boolean>;
  tryReserve(
    store: Store,
    costModel: SourceCostModel,
    limits: Limits,
    nowMs: number,
  ): Promise<
    | { readonly allowed: true; readonly reservation: SpendReservation | null }
    | { readonly allowed: false }
  >;
  recordAndRelease(
    store: Store,
    entry: ConnectorSpendInput,
    dayUtc: string,
    pending: SpendReservation[],
    trackedWrite?: <T>(fn: () => Promise<T>) => Promise<T>,
  ): Promise<void>;
}

export function createSpendGuard(): SpendGuard {
  const reserved = new Map<string, number>();
  const chains = new Map<string, Promise<void>>();

  async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    chains.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (chains.get(key) === tail) chains.delete(key);
    }
  }

  function addReserved(key: string, delta: number): void {
    const next = Math.max(0, (reserved.get(key) ?? 0) + delta);
    if (next === 0) reserved.delete(key);
    else reserved.set(key, next);
  }

  return {
    async isCapReached(store, costModel, limits, nowMs) {
      if (costModel.kind !== 'metered' || !costModel.daily_cap_limit_name) return false;
      const dayUtc = utcDayString(nowMs);
      const key = `${costModel.bucket}\0${dayUtc}`;
      return withLock(key, async () => {
        const spent = await store.getDailySpending(costModel.bucket, dayUtc);
        const total = spent.total_microusd + (reserved.get(key) ?? 0);
        return total >= limits[costModel.daily_cap_limit_name!];
      });
    },

    async tryReserve(store, costModel, limits, nowMs) {
      if (costModel.kind !== 'metered' || !costModel.daily_cap_limit_name) {
        return { allowed: true, reservation: null };
      }
      const dayUtc = utcDayString(nowMs);
      const key = `${costModel.bucket}\0${dayUtc}`;
      const estimate = Math.max(0, costModel.estimated_microusd_per_item);
      const cap = limits[costModel.daily_cap_limit_name];
      return withLock(key, async () => {
        const spent = await store.getDailySpending(costModel.bucket, dayUtc);
        const effective = spent.total_microusd + (reserved.get(key) ?? 0);
        if (effective >= cap) return { allowed: false };
        addReserved(key, estimate);
        let released = false;
        const reservation: SpendReservation = {
          bucket: costModel.bucket,
          dayUtc,
          microusd: estimate,
          release() {
            if (released) return;
            released = true;
            addReserved(key, -estimate);
          },
        };
        return { allowed: true, reservation };
      });
    },

    async recordAndRelease(store, entry, dayUtc, pending, trackedWrite) {
      const key = `${entry.bucket}\0${dayUtc}`;
      await withLock(key, async () => {
        const write = () =>
          store.recordSpending({
            ...entry,
            job: 'sync',
            day_utc: dayUtc,
          });
        await (trackedWrite ? trackedWrite(write) : write());
        const idx = pending.findIndex((r) => r.bucket === entry.bucket && r.dayUtc === dayUtc);
        if (idx >= 0) {
          const [matched] = pending.splice(idx, 1);
          matched?.release();
        }
      });
    },
  };
}
