// Per-turn raw Secure item cap (3 items) and per-turn Secure answer char cap (6,000 chars) (R18, R20).

import type { CallerContext, Limits } from '@olympus/memory-core';

interface TurnBucket<T> {
  readonly turnId: string | null;
  readonly lastTs: number;
  readonly entries: T[];
}

export interface ReadBudgetInspection {
  readonly allowedUnits: ReadonlySet<string>;
  readonly blockedUnits: ReadonlySet<string>;
}

export type TurnCapTracker = ReturnType<typeof createTurnCapTracker>;

const sessionKeyOf = (c: CallerContext): string => `${c.surface_token_id}|${c.session_id}`;
const turnIdOf = (c: CallerContext): string | null =>
  c.turn_id && c.turn_id.trim().length > 0 ? c.turn_id : null;

export function createTurnCapTracker(limits: Limits) {
  const rawUnits = new Map<string, TurnBucket<{ readonly unitKey: string; readonly ts: number }>>();
  const answerChars = new Map<
    string,
    TurnBucket<{ readonly chars: number; readonly ts: number }>
  >();

  const pruneStale = <T extends { readonly ts: number }>(
    store: Map<string, TurnBucket<T>>,
    nowMs: number,
  ): void => {
    const cutoff = nowMs - limits.TURN_FALLBACK_WINDOW_MS;
    for (const [key, bucket] of store) {
      if (bucket.turnId === null) {
        const kept = bucket.entries.filter((e) => e.ts > cutoff);
        if (kept.length === 0) store.delete(key);
        else if (kept.length !== bucket.entries.length) {
          store.set(key, { turnId: null, lastTs: bucket.lastTs, entries: kept });
        }
      } else if (bucket.lastTs <= cutoff) {
        store.delete(key);
      }
    }
  };

  const activeEntries = <T extends { readonly ts: number }>(
    store: Map<string, TurnBucket<T>>,
    caller: CallerContext,
    nowMs: number,
  ): T[] => {
    const bucket = store.get(sessionKeyOf(caller));
    if (!bucket) return [];
    const turnId = turnIdOf(caller);
    if (turnId !== null) return bucket.turnId === turnId ? bucket.entries : [];
    if (bucket.turnId !== null) return [];
    const cutoff = nowMs - limits.TURN_FALLBACK_WINDOW_MS;
    return bucket.entries.filter((e) => e.ts > cutoff);
  };

  const planRead = (
    caller: CallerContext,
    unitKeys: readonly string[],
    nowMs: number,
    commit: boolean,
  ): ReadBudgetInspection => {
    const active = activeEntries(rawUnits, caller, nowMs);
    const seen = new Set(active.map((e) => e.unitKey));
    const allowedUnits = new Set<string>();
    const blockedUnits = new Set<string>();
    const added: { readonly unitKey: string; readonly ts: number }[] = [];
    for (const unit of unitKeys) {
      if (seen.has(unit)) allowedUnits.add(unit);
      else if (seen.size < limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN) {
        seen.add(unit);
        allowedUnits.add(unit);
        added.push({ unitKey: unit, ts: nowMs });
      } else blockedUnits.add(unit);
    }
    if (commit) {
      pruneStale(rawUnits, nowMs);
      const next = added.length > 0 ? [...active, ...added] : active;
      if (next.length > 0) {
        rawUnits.set(sessionKeyOf(caller), {
          turnId: turnIdOf(caller),
          lastTs: nowMs,
          entries: next,
        });
      } else {
        rawUnits.delete(sessionKeyOf(caller));
      }
    }
    return { allowedUnits, blockedUnits };
  };

  return {
    inspectReadUnits: (caller: CallerContext, units: readonly string[], nowMs: number) =>
      planRead(caller, units, nowMs, false),
    reserveReadUnits: (caller: CallerContext, units: readonly string[], nowMs: number) =>
      planRead(caller, units, nowMs, true),
    getRemainingAnswerChars(caller: CallerContext, nowMs: number): number {
      const used = activeEntries(answerChars, caller, nowMs).reduce((s, e) => s + e.chars, 0);
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },
    commitAnswerChars(caller: CallerContext, chars: number, nowMs: number): void {
      if (chars <= 0) return;
      pruneStale(answerChars, nowMs);
      const active = activeEntries(answerChars, caller, nowMs);
      answerChars.set(sessionKeyOf(caller), {
        turnId: turnIdOf(caller),
        lastTs: nowMs,
        entries: [...active, { chars, ts: nowMs }],
      });
    },
    bucketCounts(nowMs: number) {
      pruneStale(rawUnits, nowMs);
      pruneStale(answerChars, nowMs);
      return { raw: rawUnits.size, answer: answerChars.size };
    },
  };
}
