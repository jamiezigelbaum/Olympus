// Per-turn raw Secure item cap (3 items) and per-turn Secure answer char cap (6,000 chars) (R18, R20).

import type { CallerContext, Limits } from '@olympus/memory-core';

interface TimedUnit {
  readonly unitKey: string;
  readonly ts: number;
}

interface TimedChars {
  readonly chars: number;
  readonly ts: number;
}

export interface ReadBudgetInspection {
  readonly allowedUnits: ReadonlySet<string>;
  readonly blockedUnits: ReadonlySet<string>;
}

export interface TurnCapTracker {
  inspectReadUnits(
    caller: CallerContext,
    unitKeys: readonly string[],
    nowMs: number,
  ): ReadBudgetInspection;
  /** Atomically computes eligible units and reserves them before any Secure read executes. */
  reserveReadUnits(
    caller: CallerContext,
    unitKeys: readonly string[],
    nowMs: number,
  ): ReadBudgetInspection;
  getRemainingAnswerChars(caller: CallerContext, nowMs: number): number;
  commitAnswerChars(caller: CallerContext, chars: number, nowMs: number): void;
}

function resolveTurnBucket(caller: CallerContext): {
  readonly key: string;
  readonly windowed: boolean;
} {
  const base = `${caller.surface_token_id}|${caller.session_id}`;
  if (caller.turn_id && caller.turn_id.trim().length > 0) {
    return { key: `${base}|turn:${caller.turn_id}`, windowed: false };
  }
  return { key: `${base}|window`, windowed: true };
}

export function createTurnCapTracker(limits: Limits): TurnCapTracker {
  const rawUnitsByBucket = new Map<string, TimedUnit[]>();
  const answerCharsByBucket = new Map<string, TimedChars[]>();

  const activeEntries = <T extends { readonly ts: number }>(
    store: Map<string, T[]>,
    bucket: { readonly key: string; readonly windowed: boolean },
    nowMs: number,
  ): T[] => {
    const existing = store.get(bucket.key) ?? [];
    if (!bucket.windowed) return existing;
    const cutoff = nowMs - limits.TURN_FALLBACK_WINDOW_MS;
    const kept = existing.filter((entry) => entry.ts > cutoff);
    store.set(bucket.key, kept);
    return kept;
  };

  const planReadUnits = (
    caller: CallerContext,
    unitKeys: readonly string[],
    nowMs: number,
    commit: boolean,
  ): ReadBudgetInspection => {
    const bucket = resolveTurnBucket(caller);
    const active = activeEntries(rawUnitsByBucket, bucket, nowMs);
    const alreadyReleased = new Set(active.map((entry) => entry.unitKey));
    const allowedUnits = new Set<string>();
    const blockedUnits = new Set<string>();
    const plannedNew = new Set<string>();
    const maxUnits = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
    const updated = commit ? [...active] : active;

    for (const unit of unitKeys) {
      if (alreadyReleased.has(unit) || plannedNew.has(unit)) {
        allowedUnits.add(unit);
        continue;
      }
      if (alreadyReleased.size + plannedNew.size < maxUnits) {
        plannedNew.add(unit);
        allowedUnits.add(unit);
        if (commit) updated.push({ unitKey: unit, ts: nowMs });
      } else {
        blockedUnits.add(unit);
      }
    }
    if (commit && plannedNew.size > 0) {
      rawUnitsByBucket.set(bucket.key, updated);
    }
    return { allowedUnits, blockedUnits };
  };

  return {
    inspectReadUnits: (caller, unitKeys, nowMs) => planReadUnits(caller, unitKeys, nowMs, false),
    reserveReadUnits: (caller, unitKeys, nowMs) => planReadUnits(caller, unitKeys, nowMs, true),

    getRemainingAnswerChars(caller, nowMs) {
      const active = activeEntries(answerCharsByBucket, resolveTurnBucket(caller), nowMs);
      const used = active.reduce((sum, entry) => sum + entry.chars, 0);
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },

    commitAnswerChars(caller, chars, nowMs) {
      if (chars <= 0) return;
      const bucket = resolveTurnBucket(caller);
      const active = activeEntries(answerCharsByBucket, bucket, nowMs);
      answerCharsByBucket.set(bucket.key, [...active, { chars, ts: nowMs }]);
    },
  };
}
