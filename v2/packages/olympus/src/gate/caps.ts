// Per-turn raw Secure item cap (3 items) and per-turn Secure answer char cap (6,000 chars) (R18, R20).

import type { Limits } from '@olympus/memory-core';
import type { Asker } from './turn.ts';

export type TurnIdentity = Pick<Asker, 'turnKey'>;

interface TurnRecord {
  inFlight: number;
  lastEndedAt: number;
  secureUnits: string[];
  answerChars: number;
}

export interface ReadBudgetInspection {
  readonly allowedUnits: ReadonlySet<string>;
  readonly blockedUnits: ReadonlySet<string>;
}

export type TurnCapTracker = ReturnType<typeof createTurnCapTracker>;

export function createTurnCapTracker(limits: Limits) {
  const windowMs = limits.TURN_FALLBACK_WINDOW_MS;
  const turns = new Map<string, TurnRecord>();

  const prune = (nowMs: number): void => {
    const cutoff = nowMs - windowMs;
    for (const [key, r] of turns) {
      if (r.inFlight > 0) continue;
      if ((r.secureUnits.length === 0 && r.answerChars === 0) || r.lastEndedAt <= cutoff) {
        turns.delete(key);
      }
    }
  };

  const ensure = (turn: TurnIdentity, nowMs: number): TurnRecord => {
    let r = turns.get(turn.turnKey);
    if (!r) {
      r = { inFlight: 0, lastEndedAt: nowMs, secureUnits: [], answerChars: 0 };
      turns.set(turn.turnKey, r);
    }
    return r;
  };

  const active = (turn: TurnIdentity, nowMs: number): TurnRecord | undefined => {
    const r = turns.get(turn.turnKey);
    return r && (r.inFlight > 0 || r.lastEndedAt > nowMs - windowMs) ? r : undefined;
  };

  const planRead = (
    turn: TurnIdentity,
    unitKeys: readonly string[],
    nowMs: number,
    commit: boolean,
  ): ReadBudgetInspection => {
    const seen = new Set(active(turn, nowMs)?.secureUnits ?? []);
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
    if (commit && added.length > 0) {
      prune(nowMs);
      ensure(turn, nowMs).secureUnits.push(...added);
    }
    return { allowedUnits, blockedUnits };
  };

  return {
    async withLive<R>(turn: TurnIdentity, nowMs: () => number, fn: () => Promise<R>): Promise<R> {
      const start = nowMs();
      prune(start);
      const r = ensure(turn, start);
      r.inFlight += 1;
      try {
        return await fn();
      } finally {
        const end = nowMs();
        r.inFlight = Math.max(0, r.inFlight - 1);
        r.lastEndedAt = end;
        prune(end);
      }
    },
    inspectReadUnits: (turn: TurnIdentity, units: readonly string[], nowMs: number) =>
      planRead(turn, units, nowMs, false),
    reserveReadUnits: (turn: TurnIdentity, units: readonly string[], nowMs: number) =>
      planRead(turn, units, nowMs, true),
    getRemainingAnswerChars(turn: TurnIdentity, nowMs: number): number {
      const used = active(turn, nowMs)?.answerChars ?? 0;
      return Math.max(0, limits.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS - used);
    },
    commitAnswerChars(turn: TurnIdentity, chars: number, nowMs: number): void {
      if (chars <= 0) return;
      prune(nowMs);
      ensure(turn, nowMs).answerChars += chars;
    },
    count(nowMs: number): number {
      prune(nowMs);
      return turns.size;
    },
  };
}
