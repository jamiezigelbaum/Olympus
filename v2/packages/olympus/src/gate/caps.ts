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
  if (caller.turn_id && caller.turn_id.trim().length > 0) {
    return {
      key: `${caller.surface_token_id}|${caller.session_id}|turn:${caller.turn_id}`,
      windowed: false,
    };
  }
  return {
    key: `${caller.surface_token_id}|${caller.session_id}|window`,
    windowed: true,
  };
}

export function createTurnCapTracker(limits: Limits): TurnCapTracker {
  const rawUnitsByBucket = new Map<string, TimedUnit[]>();
  const answerCharsByBucket = new Map<string, TimedChars[]>();

  const activeRawUnits = (
    bucket: { readonly key: string; readonly windowed: boolean },
    nowMs: number,
  ): TimedUnit[] => {
    const existing = rawUnitsByBucket.get(bucket.key) ?? [];
    if (!bucket.windowed) {
      return existing;
    }
    const cutoff = nowMs - limits.TURN_FALLBACK_WINDOW_MS;
    const kept = existing.filter((entry) => entry.ts > cutoff);
    rawUnitsByBucket.set(bucket.key, kept);
    return kept;
  };

  const activeAnswerChars = (
    bucket: { readonly key: string; readonly windowed: boolean },
    nowMs: number,
  ): TimedChars[] => {
    const existing = answerCharsByBucket.get(bucket.key) ?? [];
    if (!bucket.windowed) {
      return existing;
    }
    const cutoff = nowMs - limits.TURN_FALLBACK_WINDOW_MS;
    const kept = existing.filter((entry) => entry.ts > cutoff);
    answerCharsByBucket.set(bucket.key, kept);
    return kept;
  };

  return {
    inspectReadUnits(caller, unitKeys, nowMs) {
      const bucket = resolveTurnBucket(caller);
      const active = activeRawUnits(bucket, nowMs);
      const alreadyReleased = new Set(active.map((entry) => entry.unitKey));
      const allowedUnits = new Set<string>();
      const blockedUnits = new Set<string>();
      const maxUnits = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;

      const plannedNew = new Set<string>();
      for (const unit of unitKeys) {
        if (alreadyReleased.has(unit) || plannedNew.has(unit)) {
          allowedUnits.add(unit);
          continue;
        }
        if (alreadyReleased.size + plannedNew.size < maxUnits) {
          plannedNew.add(unit);
          allowedUnits.add(unit);
        } else {
          blockedUnits.add(unit);
        }
      }
      return { allowedUnits, blockedUnits };
    },

    reserveReadUnits(caller, unitKeys, nowMs) {
      const bucket = resolveTurnBucket(caller);
      const active = activeRawUnits(bucket, nowMs);
      const alreadyReleased = new Set(active.map((entry) => entry.unitKey));
      const allowedUnits = new Set<string>();
      const blockedUnits = new Set<string>();
      const maxUnits = limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN;
      const updated = [...active];

      const plannedNew = new Set<string>();
      for (const unit of unitKeys) {
        if (alreadyReleased.has(unit) || plannedNew.has(unit)) {
          allowedUnits.add(unit);
          continue;
        }
        if (alreadyReleased.size + plannedNew.size < maxUnits) {
          plannedNew.add(unit);
          allowedUnits.add(unit);
          updated.push({ unitKey: unit, ts: nowMs });
        } else {
          blockedUnits.add(unit);
        }
      }
      if (plannedNew.size > 0) {
        rawUnitsByBucket.set(bucket.key, updated);
      }
      return { allowedUnits, blockedUnits };
    },

    getRemainingAnswerChars(caller, nowMs) {
      const bucket = resolveTurnBucket(caller);
      const active = activeAnswerChars(bucket, nowMs);
      let used = 0;
      for (const entry of active) {
        used += entry.chars;
      }
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },

    commitAnswerChars(caller, chars, nowMs) {
      if (chars <= 0) {
        return;
      }
      const bucket = resolveTurnBucket(caller);
      const active = activeAnswerChars(bucket, nowMs);
      answerCharsByBucket.set(bucket.key, [...active, { chars, ts: nowMs }]);
    },
  };
}
