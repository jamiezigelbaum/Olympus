// Per-turn raw Secure item cap (3 items) and per-turn Secure answer char cap (6,000 chars) (R18, R20).

import type { Limits } from '@olympus/memory-core';
import type { Asker } from './turn.ts';

export type TurnIdentity = Pick<Asker, 'turnKey'>;

interface TurnBucket<T> {
  inFlight: number;
  lastEndedAt: number;
  entries: T[];
}

export interface ReadBudgetInspection {
  readonly allowedUnits: ReadonlySet<string>;
  readonly blockedUnits: ReadonlySet<string>;
}

export type TurnCapTracker = ReturnType<typeof createTurnCapTracker>;

function createTurnStore<T>(windowMs: number) {
  const buckets = new Map<string, TurnBucket<T>>();

  const prune = (nowMs: number): void => {
    const cutoff = nowMs - windowMs;
    for (const [key, b] of buckets) {
      if (b.inFlight > 0) continue;
      if (b.entries.length === 0 || b.lastEndedAt <= cutoff) buckets.delete(key);
    }
  };

  const ensure = (turn: TurnIdentity, nowMs: number): TurnBucket<T> => {
    let b = buckets.get(turn.turnKey);
    if (!b) {
      b = { inFlight: 0, lastEndedAt: nowMs, entries: [] };
      buckets.set(turn.turnKey, b);
    }
    return b;
  };

  const active = (turn: TurnIdentity, nowMs: number): T[] => {
    const b = buckets.get(turn.turnKey);
    if (!b) return [];
    return b.inFlight > 0 || b.lastEndedAt > nowMs - windowMs ? b.entries : [];
  };

  const withLive = async <R>(
    turn: TurnIdentity,
    nowMs: () => number,
    fn: () => Promise<R>,
  ): Promise<R> => {
    const start = nowMs();
    prune(start);
    const b = ensure(turn, start);
    b.inFlight += 1;
    try {
      return await fn();
    } finally {
      const end = nowMs();
      b.inFlight = Math.max(0, b.inFlight - 1);
      b.lastEndedAt = end;
      prune(end);
    }
  };

  return {
    active,
    withLive,
    write(turn: TurnIdentity, entries: T[], nowMs: number): void {
      if (entries.length > 0) {
        const b = ensure(turn, nowMs);
        b.entries = entries;
        b.lastEndedAt = nowMs;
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
  const raw = createTurnStore<string>(limits.TURN_FALLBACK_WINDOW_MS);
  const answer = createTurnStore<number>(limits.TURN_FALLBACK_WINDOW_MS);

  const planRead = (
    turn: TurnIdentity,
    unitKeys: readonly string[],
    nowMs: number,
    commit: boolean,
  ): ReadBudgetInspection => {
    const active = raw.active(turn, nowMs);
    const seen = new Set(active);
    const allowedUnits = new Set<string>();
    const blockedUnits = new Set<string>();
    const added: string[] = [];
    for (const unit of unitKeys) {
      if (seen.has(unit)) allowedUnits.add(unit);
      else if (seen.size < limits.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN) {
        seen.add(unit);
        allowedUnits.add(unit);
        added.push(unit);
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
      const used = answer.active(turn, nowMs).reduce((s, n) => s + n, 0);
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },
    commitAnswerChars(turn: TurnIdentity, chars: number, nowMs: number): void {
      if (chars > 0) answer.write(turn, [...answer.active(turn, nowMs), chars], nowMs);
    },
    bucketCounts: (nowMs: number) => ({ raw: raw.size(nowMs), answer: answer.size(nowMs) }),
  };
}
