// Per-turn raw Secure item cap (3 items) and per-turn Secure answer char cap (6,000 chars) (R18, R20).

import type { Limits } from '@olympus/memory-core';
import type { Asker } from './turn.ts';

export type TurnIdentity = Pick<Asker, 'sessionKey' | 'turnKey' | 'hasTurnId'>;

interface TurnBucket<T> {
  readonly sessionKey: string;
  readonly hasTurnId: boolean;
  inFlight: number;
  lastTs: number;
  entries: T[];
}

export interface ReadBudgetInspection {
  readonly allowedUnits: ReadonlySet<string>;
  readonly blockedUnits: ReadonlySet<string>;
}

export type TurnCapTracker = ReturnType<typeof createTurnCapTracker>;

function createTurnStore<T extends { readonly ts: number }>(windowMs: number) {
  const buckets = new Map<string, TurnBucket<T>>();
  const latest = new Map<string, string>();

  const prune = (nowMs: number): void => {
    const cutoff = nowMs - windowMs;
    for (const [key, b] of buckets) {
      if (b.inFlight > 0) continue;
      if (b.hasTurnId) {
        if (b.entries.length === 0 || b.lastTs <= cutoff || latest.get(b.sessionKey) !== key) {
          buckets.delete(key);
        }
        continue;
      }
      const kept = b.entries.filter((e) => e.ts > cutoff);
      if (kept.length === 0) buckets.delete(key);
      else b.entries = kept;
    }
    for (const [sess, key] of latest) {
      if (!buckets.has(key)) latest.delete(sess);
    }
  };

  const ensure = (turn: TurnIdentity, nowMs: number): TurnBucket<T> => {
    let b = buckets.get(turn.turnKey);
    if (!b) {
      b = {
        sessionKey: turn.sessionKey,
        hasTurnId: turn.hasTurnId,
        inFlight: 0,
        lastTs: nowMs,
        entries: [],
      };
      buckets.set(turn.turnKey, b);
      latest.set(turn.sessionKey, turn.turnKey);
    }
    return b;
  };

  const active = (turn: TurnIdentity, nowMs: number): T[] => {
    const b = buckets.get(turn.turnKey);
    if (!b) return [];
    const cutoff = nowMs - windowMs;
    if (b.hasTurnId) return b.inFlight > 0 || b.lastTs > cutoff ? b.entries : [];
    return b.entries.filter((e) => e.ts > cutoff);
  };

  const withLive = async <R>(
    turn: TurnIdentity,
    nowMs: () => number,
    fn: () => Promise<R>,
  ): Promise<R> => {
    const b = ensure(turn, nowMs());
    b.inFlight += 1;
    try {
      return await fn();
    } finally {
      b.inFlight = Math.max(0, b.inFlight - 1);
      prune(nowMs());
    }
  };

  return {
    active,
    withLive,
    write(turn: TurnIdentity, entries: T[], nowMs: number): void {
      if (entries.length > 0) {
        const b = ensure(turn, nowMs);
        b.entries = entries;
        b.lastTs = nowMs;
      }
      prune(nowMs);
    },
    size(nowMs: number): number {
      prune(nowMs);
      return buckets.size;
    },
  };
}

export function createTurnCapTracker(limits: Limits) {
  const raw = createTurnStore<{ readonly unitKey: string; readonly ts: number }>(
    limits.TURN_FALLBACK_WINDOW_MS,
  );
  const answer = createTurnStore<{ readonly chars: number; readonly ts: number }>(
    limits.TURN_FALLBACK_WINDOW_MS,
  );

  const planRead = (
    turn: TurnIdentity,
    unitKeys: readonly string[],
    nowMs: number,
    commit: boolean,
  ): ReadBudgetInspection => {
    const active = raw.active(turn, nowMs);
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
    if (commit) raw.write(turn, added.length > 0 ? [...active, ...added] : active, nowMs);
    return { allowedUnits, blockedUnits };
  };

  return {
    withLive: <R>(
      kind: 'raw' | 'answer',
      turn: TurnIdentity,
      nowMs: () => number,
      fn: () => Promise<R>,
    ) => (kind === 'raw' ? raw : answer).withLive(turn, nowMs, fn),
    inspectReadUnits: (turn: TurnIdentity, units: readonly string[], nowMs: number) =>
      planRead(turn, units, nowMs, false),
    reserveReadUnits: (turn: TurnIdentity, units: readonly string[], nowMs: number) =>
      planRead(turn, units, nowMs, true),
    getRemainingAnswerChars(turn: TurnIdentity, nowMs: number): number {
      const used = answer.active(turn, nowMs).reduce((s, e) => s + e.chars, 0);
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },
    commitAnswerChars(turn: TurnIdentity, chars: number, nowMs: number): void {
      if (chars > 0)
        answer.write(turn, [...answer.active(turn, nowMs), { chars, ts: nowMs }], nowMs);
    },
    bucketCounts: (nowMs: number) => ({ raw: raw.size(nowMs), answer: answer.size(nowMs) }),
  };
}
