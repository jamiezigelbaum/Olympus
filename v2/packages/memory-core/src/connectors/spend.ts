// Shared per-bucket daily spend hold and atomic settlement for concurrent metered requests
// (Plan 11.6, L0 Amendment 34). Holds a request's maximum before sending and settles once at end.

import type {
  ConnectorBilled,
  ConnectorHttpResponse,
  ConnectorRequestSpend,
  SourceCostModel,
} from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';

export const utcDayString = (ms: number): string => new Date(ms).toISOString().slice(0, 10); // number-ok: ISO-8601 YYYY-MM-DD length

export interface SpendHold {
  settle(booking: ConnectorBilled | null): Promise<void>;
}

export interface SpendGuard {
  isCapReached(
    store: Store,
    costModel: SourceCostModel,
    limits: Limits,
    nowMs: number,
  ): Promise<boolean>;
  tryHold(
    store: Store,
    costModel: Extract<SourceCostModel, { readonly kind: 'metered' }>,
    limits: Limits,
    nowMs: number,
    maxCostMicrousd: number,
    isOpen?: () => boolean,
  ): Promise<{ readonly allowed: true; readonly hold: SpendHold } | { readonly allowed: false }>;
}

const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function validateRequestSpend(spend: ConnectorRequestSpend | undefined): string | null {
  if (!spend || typeof spend !== 'object') return 'metered request requires spend';
  if (!isNonNegInt(spend.max_cost_microusd)) {
    return 'spend.max_cost_microusd must be a non-negative integer';
  }
  if (spend.max_cost_microusd > 0 && typeof spend.billed !== 'function') {
    return 'spend.billed is required when max_cost_microusd > 0';
  }
  if (spend.billed !== undefined && typeof spend.billed !== 'function') {
    return 'spend.billed must be a function';
  }
  return null;
}

export function resolveBilledSpend(
  spend: ConnectorRequestSpend,
  res: Extract<ConnectorHttpResponse, { readonly outcome: 'ok' }>,
): ConnectorBilled {
  if (!spend.billed) return { units: 0, cost_microusd: 0 };
  try {
    const billed = spend.billed(res);
    if (
      billed &&
      typeof billed === 'object' &&
      isNonNegInt(billed.units) &&
      isNonNegInt(billed.cost_microusd)
    ) {
      return { units: billed.units, cost_microusd: billed.cost_microusd };
    }
  } catch {
    // Fall through to booking the stated maximum.
  }
  return { units: 0, cost_microusd: spend.max_cost_microusd };
}

export function createSpendGuard(): SpendGuard {
  const heldByKey = new Map<string, number>();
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

  function addHeld(key: string, delta: number): void {
    const next = Math.max(0, (heldByKey.get(key) ?? 0) + delta);
    if (next === 0) heldByKey.delete(key);
    else heldByKey.set(key, next);
  }

  return {
    async isCapReached(store, costModel, limits, nowMs) {
      if (costModel.kind !== 'metered' || !costModel.daily_cap_limit_name) return false;
      const dayUtc = utcDayString(nowMs);
      const key = `${costModel.bucket}\0${dayUtc}`;
      return withLock(key, async () => {
        const spent = await store.getDailySpending(costModel.bucket, dayUtc);
        const total = spent.total_microusd + (heldByKey.get(key) ?? 0);
        return total >= limits[costModel.daily_cap_limit_name!];
      });
    },

    async tryHold(store, costModel, limits, nowMs, maxCostMicrousd, isOpen) {
      const dayUtc = utcDayString(nowMs);
      const key = `${costModel.bucket}\0${dayUtc}`;
      const cap = costModel.daily_cap_limit_name ? limits[costModel.daily_cap_limit_name] : null;
      return withLock(key, async () => {
        if (isOpen && !isOpen()) throw new Error('Connector context is closed');
        if (cap !== null) {
          const spent = await store.getDailySpending(costModel.bucket, dayUtc);
          if (isOpen && !isOpen()) throw new Error('Connector context is closed');
          const effective = spent.total_microusd + (heldByKey.get(key) ?? 0) + maxCostMicrousd;
          if (effective > cap) return { allowed: false };
        }
        if (maxCostMicrousd > 0) addHeld(key, maxCostMicrousd);
        let settled = false;
        const hold: SpendHold = {
          async settle(booking) {
            await withLock(key, async () => {
              if (settled) return;
              settled = true;
              try {
                if (
                  booking &&
                  (booking.cost_microusd > 0 || booking.units > 0) &&
                  (!isOpen || isOpen())
                ) {
                  await store.recordSpending({
                    bucket: costModel.bucket,
                    job: 'sync',
                    day_utc: dayUtc,
                    cost_microusd: booking.cost_microusd,
                    units: booking.units,
                  });
                }
              } finally {
                if (maxCostMicrousd > 0) addHeld(key, -maxCostMicrousd);
              }
            });
          },
        };
        return { allowed: true, hold };
      });
    },
  };
}
