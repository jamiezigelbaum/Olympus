// Derived background queue (Plan 3.2, 9, R9, P12, P14, P21, Amendments 2, 6, 8, 9, 16).
// No jobs table, single writer, worker-thread stages, quiet idle, frozen surface.

import type { Connector } from '../contracts/connector.ts';
import type {
  CreateQueue,
  Queue,
  QueueDeps,
  QueueStageCounts,
  QueueState,
} from '../contracts/queue.ts';
import { type Account, assertMintedReadScope, type WorkStage } from '../types.ts';
import {
  accountNextScheduledMs,
  runAccountSync,
  runFreshnessRequest,
  type SyncRunnerDeps,
} from './freshness.ts';
import { runPrepareStage } from './prepare.ts';
import { createWorkerSupervisor } from './spawn.ts';
import { runEmbedStage, runJudgeStage, runScreenStage, type StageContext } from './stages.ts';

const STAGES: readonly WorkStage[] = ['extract', 'screen', 'judge', 'embed'];

export const createQueue: CreateQueue = (deps: QueueDeps): Queue => {
  assertMintedReadScope(deps.elevatedScope);
  if (!deps.limits || typeof deps.limits !== 'object')
    throw new Error('createQueue requires deps.limits');

  const nowMs = deps.nowMs ?? Date.now;
  const connectorsBySource = new Map<string, Connector>();
  for (const c of deps.connectors ?? []) connectorsBySource.set(c.descriptor.sourceId, c);

  const supervisor = createWorkerSupervisor();
  let state: QueueState = 'idle';
  let bgAbort = new AbortController();
  let inFlightWrites = 0;
  let activeSyncs = 0;
  let preemptedCount = 0;
  let journalClearOwedSince: number | null = null;
  const stageInFlight: Record<WorkStage, number> = { extract: 0, screen: 0, judge: 0, embed: 0 };

  let wakeResolve: (() => void) | null = null;
  let wakeupQueued = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let nextRetryAt: number | null = null;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let loopPromise: Promise<void> | null = null;
  let writeWaiters: (() => void)[] = [];
  const knownAccounts = new Map<string, Account>();

  const wake = (): void => {
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    } else {
      wakeupQueued = true;
    }
  };

  function scheduleRetry(atMs: number): void {
    if (state !== 'running') return;
    const delay = atMs - nowMs();
    if (delay <= 0) {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      nextRetryAt = null;
      wake();
      return;
    }
    if (nextRetryAt !== null && nextRetryAt <= atMs && retryTimer !== undefined) return;
    nextRetryAt = atMs;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      nextRetryAt = null;
      wake();
    }, delay);
  }

  function scheduleSyncTimer(): void {
    if (syncTimer !== undefined) clearTimeout(syncTimer);
    syncTimer = undefined;
    if (state !== 'running') return;
    let earliest: number | null = null;
    for (const acct of knownAccounts.values()) {
      const due = accountNextScheduledMs(
        acct,
        deps.connectorRegistry.find(acct.source),
        deps.limits,
      );
      if (due !== null && (earliest === null || due < earliest)) earliest = due;
    }
    if (earliest === null) return;
    syncTimer = setTimeout(
      () => {
        syncTimer = undefined;
        void runDueSyncs();
      },
      Math.max(0, earliest - nowMs()),
    );
  }

  async function trackedWrite<T>(fn: () => Promise<T>): Promise<T> {
    inFlightWrites += 1;
    try {
      return await fn();
    } finally {
      inFlightWrites -= 1;
      if (inFlightWrites === 0 && writeWaiters.length > 0) {
        for (const resolve of writeWaiters.splice(0)) resolve();
      }
    }
  }

  async function recordFailure(itemId: string, stage: WorkStage, err: unknown): Promise<void> {
    const wf = await trackedWrite(() =>
      deps.store.recordWorkFailure({
        item_id: itemId,
        stage,
        error: err instanceof Error ? err.message || err.name : String(err),
        now_ms: nowMs(),
      }),
    );
    if (!wf.parked) scheduleRetry(wf.next_attempt_at);
  }

  const syncDeps = (): SyncRunnerDeps => ({
    ...deps,
    connectorsBySource,
    nowMs,
    onEmit: wake,
    onSyncStart: () => {
      activeSyncs += 1;
    },
    onSyncEnd: (accountId, updated) => {
      activeSyncs = Math.max(0, activeSyncs - 1);
      if (updated) knownAccounts.set(accountId, updated);
      scheduleSyncTimer();
    },
    signal: bgAbort.signal,
  });

  async function runDueSyncs(): Promise<void> {
    if (state !== 'running') return;
    const now = nowMs();
    const sDeps = syncDeps();
    for (const acct of [...knownAccounts.values()]) {
      if (state !== 'running') break;
      const d = deps.connectorRegistry.find(acct.source);
      const due = accountNextScheduledMs(acct, d, deps.limits);
      const part = d?.parts.find((p) => p.partId === acct.part) ?? d?.parts[0];
      const conn = connectorsBySource.get(acct.source);
      if (due !== null && due <= now && d && part && conn) {
        await runAccountSync(sDeps, acct, d, part, conn);
      }
    }
    scheduleSyncTimer();
  }

  const runStageList = [runScreenStage, runPrepareStage, runJudgeStage, runEmbedStage] as const;

  async function runLoop(): Promise<void> {
    const ctx: StageContext = {
      ...deps,
      nowMs,
      supervisor,
      signal: bgAbort.signal,
      trackedWrite,
      setStageInFlight: (stage, count) => {
        stageInFlight[stage] = count;
      },
      recordFailure,
      onPreempted: () => {
        preemptedCount += 1;
      },
    };
    while (state === 'running') {
      wakeupQueued = false;
      let worked = false;
      for (const stageFn of runStageList) {
        if (state !== 'running') break;
        if (await stageFn(ctx)) worked = true;
      }
      if (state !== 'running') break;
      if (worked || wakeupQueued) continue;

      const busy = inFlightWrites + STAGES.reduce((sum, s) => sum + stageInFlight[s], 0);
      if (busy === 0 && typeof deps.store.settleJournal === 'function') {
        journalClearOwedSince = (await deps.store.settleJournal()).clear_owed_since;
      }
      if (state !== 'running' || wakeupQueued) continue;
      await new Promise<void>((resolve) => {
        wakeResolve = resolve;
      });
    }
  }

  const queue: Queue = {
    async start() {
      if (state === 'running') return;
      state = 'running';
      bgAbort = new AbortController();
      knownAccounts.clear();
      for (const acct of await deps.store.listAccounts()) knownAccounts.set(acct.id, acct);
      const pendingFailures = await deps.store.listWorkFailures({
        parked: false,
        limit: deps.limits.LIST_MAX_LIMIT,
      });
      for (const f of pendingFailures) scheduleRetry(f.next_attempt_at);
      scheduleSyncTimer();
      loopPromise = runLoop();
    },

    async stop() {
      if (state === 'stopped' || state === 'idle') {
        state = 'stopped';
        return;
      }
      state = 'stopping';
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (syncTimer !== undefined) clearTimeout(syncTimer);
      retryTimer = syncTimer = undefined;
      nextRetryAt = null;
      bgAbort.abort();
      wake();
      await loopPromise;
      loopPromise = null;
      if (inFlightWrites > 0) {
        await new Promise<void>((resolve) => writeWaiters.push(resolve));
      }
      await supervisor.stop();
      state = 'stopped';
    },

    requestFreshness: (filter, options) => runFreshnessRequest(syncDeps(), filter, options),

    async status() {
      const now = nowMs();
      const failures = await deps.store.listWorkFailures({ limit: deps.limits.LIST_MAX_LIMIT });
      const stages = {} as Record<WorkStage, QueueStageCounts>;
      let totalPending = 0;
      let totalParked = 0;
      for (const stage of STAGES) {
        const pending = (
          await deps.store.nextPendingWork(stage, {
            limit: deps.limits.LIST_MAX_LIMIT,
            now_ms: now,
            ...(stage === 'embed' && deps.activeIndexVersion !== undefined
              ? { active_index_version: deps.activeIndexVersion }
              : {}),
          })
        ).length;
        const retrying = failures.filter((f) => f.stage === stage && !f.parked).length;
        const parked = failures.filter((f) => f.stage === stage && f.parked).length;
        stages[stage] = { pending, in_flight: stageInFlight[stage], retrying, parked };
        totalPending += pending;
        totalParked += parked;
      }
      return {
        state,
        stages,
        in_flight_writes: inFlightWrites,
        active_syncs: activeSyncs,
        total_pending: totalPending,
        total_parked: totalParked,
        preempted_count: preemptedCount,
        journal_clear_owed_since: journalClearOwedSince,
      };
    },
  };
  return Object.freeze(queue);
};
