// Derived background queue (Plan 3.2, 9, R9, P12, P14, P21, Amendments 2, 6, 8, 9, 16, 20).
// No jobs table, single writer, worker-thread pure work, unified scheduler, quiet idle, frozen surface.

import {
  createBuiltinHelperTable,
  createHelperSupervisor,
  type HelperTable,
} from '../connectors/helpers.ts';
import { createSpendGuard } from '../connectors/spend.ts';
import { validateSourceLocalDescriptors } from '../connectors/validate.ts';
import type { Connector, ConnectorLocal, CustomSessionStore } from '../contracts/connector.ts';
import { isModelCallError } from '../contracts/model-provider.ts';
import type {
  CreateQueue,
  Queue,
  QueueDeps,
  QueueStageCounts,
  QueueState,
} from '../contracts/queue.ts';
import type { OwnedDir } from '../owned-dir.ts';
import {
  type Account,
  assertMintedReadScope,
  WORK_FAILURE_CODES,
  type WorkFailureCode,
  type WorkStage,
} from '../types.ts';
import {
  accountNextScheduledMs,
  runAccountSync,
  runFreshnessRequest,
  runWithConnector,
  type SyncRunnerDeps,
} from './freshness.ts';
import { runPrepareStage, sweepExtractWorkDir } from './prepare.ts';
import { createWorkerSupervisor } from './spawn.ts';
import { runEmbedStage, runJudgeStage, runScreenStage, type StageContext } from './stages.ts';

const STAGES: readonly WorkStage[] = ['extract', 'screen', 'judge', 'embed'];

export interface QueueRuntimeDeps extends Omit<QueueDeps, 'dataDir' | 'installBinDir'> {
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly installBinDir?: string;
}

function toWorkFailureCode(err: unknown): WorkFailureCode {
  if (typeof err === 'string' && Object.hasOwn(WORK_FAILURE_CODES, err)) {
    return err as WorkFailureCode;
  }
  if (isModelCallError(err)) {
    switch (err.kind) {
      case 'unavailable':
        return 'model_unavailable';
      case 'cap_reached':
        return 'model_cap_reached';
      case 'stalled':
        return 'stalled';
      case 'cancelled':
        return 'cancelled';
      case 'bad_output':
        return 'model_bad_output';
      case 'provider_error':
        return 'provider_error';
    }
  }
  return 'internal';
}

export function createQueue(deps: QueueRuntimeDeps): Queue {
  assertMintedReadScope(deps.elevatedScope);
  if (!deps.limits || typeof deps.limits !== 'object')
    throw new Error('createQueue requires deps.limits');

  const limits = Object.isFrozen(deps.limits) ? deps.limits : Object.freeze({ ...deps.limits });
  const nowMs = deps.nowMs ?? Date.now;
  const connectorsBySource = new Map<string, Connector>();
  for (const c of deps.connectors ?? []) connectorsBySource.set(c.descriptor.sourceId, c);

  const supervisor = createWorkerSupervisor();
  const helpers =
    deps.helpers ?? (deps.installBinDir ? createBuiltinHelperTable(deps.installBinDir) : undefined);
  validateSourceLocalDescriptors(deps.connectorRegistry.descriptors, helpers);
  if (deps.connectors) {
    validateSourceLocalDescriptors(
      deps.connectors.map((c) => c.descriptor),
      helpers,
    );
  }
  const helperSupervisor = createHelperSupervisor({
    dataDir: deps.dataDir,
    helpers,
    limits,
  });
  const spendGuard = createSpendGuard();

  let state: QueueState = 'idle';
  let bgAbort = new AbortController();
  let inFlightWrites = 0;
  let activeSyncs = 0;
  let preemptedCount = 0;
  let journalClearOwedSince: number | null = null;
  let settlePending = false;
  const stageInFlight: Record<WorkStage, number> = { extract: 0, screen: 0, judge: 0, embed: 0 };

  let wakeResolve: (() => void) | null = null;
  let wakeupQueued = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let rearmSeq = 0;
  let extractWorkDir: OwnedDir | undefined;
  let loopPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let writeWaiters: (() => void)[] = [];
  const knownAccounts = new Map<string, Account>();
  const deferredWakeMs = new Map<string, number>();
  const inFlightSyncAccounts = new Set<string>();
  const activeSyncTasks = new Set<Promise<unknown>>();
  const accountHolds = new Map<string, Promise<void>>();
  const localHandles = new Map<string, ConnectorLocal>();
  const sessionStores = new Map<string, CustomSessionStore>();

  async function withAccountHold<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const previous = accountHolds.get(accountId);
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    accountHolds.set(accountId, next);
    try {
      if (previous) await previous;
      return await fn();
    } finally {
      release();
      if (accountHolds.get(accountId) === next) {
        accountHolds.delete(accountId);
      }
    }
  }

  const wake = (): void => {
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    } else {
      wakeupQueued = true;
    }
  };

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

  function trackSync<T>(promise: Promise<T>): Promise<T> {
    activeSyncTasks.add(promise);
    const cleanup = (): void => {
      activeSyncTasks.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  const syncDeps = (): SyncRunnerDeps => ({
    ...deps,
    limits,
    connectorsBySource,
    spendGuard,
    trackedWrite,
    trackSync,
    withAccountHold,
    isStopping: () => state === 'stopping' || state === 'stopped',
    nowMs,
    onEmit: wake,
    onSyncStart: (accountId) => {
      activeSyncs += 1;
      inFlightSyncAccounts.add(accountId);
    },
    onSyncEnd: (accountId, updated, deferUntilMs) => {
      activeSyncs = Math.max(0, activeSyncs - 1);
      inFlightSyncAccounts.delete(accountId);
      if (updated) knownAccounts.set(accountId, updated);
      if (deferUntilMs !== undefined) deferredWakeMs.set(accountId, deferUntilMs);
      else deferredWakeMs.delete(accountId);
      if (activeSyncs === 0 && settlePending) wake();
      void rearmWakeTimer(true).catch(() => undefined);
    },
    getSignal: () => bgAbort.signal,
    localHandles,
    sessionStores,
    dataDir: deps.dataDir,
    helpers,
    helperSupervisor,
  });

  function startDueSyncs(accounts: readonly Account[]): void {
    const sDeps = syncDeps();
    for (const acct of accounts) {
      if (state !== 'running') break;
      const d = deps.connectorRegistry.find(acct.source);
      const part = d?.parts.find((p) => p.partId === acct.part) ?? d?.parts[0];
      const conn = connectorsBySource.get(acct.source);
      if (!d || !part || !conn) continue;
      void runAccountSync(sDeps, acct, d, part, conn).catch(() => undefined);
    }
  }

  async function rearmWakeTimer(wakeIfRetryDue: boolean): Promise<void> {
    rearmSeq += 1;
    const seq = rearmSeq;
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    if (state !== 'running') return;
    const [nextRetry] = await deps.store.listWorkFailures({ parked: false, limit: 1 });
    if (seq !== rearmSeq || state !== 'running') return;
    const now = nowMs();
    let shouldWake = false;
    let earliest: number | null = null;
    if (nextRetry) {
      if (nextRetry.next_attempt_at <= now) {
        if (wakeIfRetryDue) shouldWake = true;
      } else {
        earliest = nextRetry.next_attempt_at;
      }
    }
    const dueAccounts: Account[] = [];
    for (const acct of knownAccounts.values()) {
      if (inFlightSyncAccounts.has(acct.id)) continue;
      const scheduled = accountNextScheduledMs(
        acct,
        deps.connectorRegistry.find(acct.source),
        deps.limits,
      );
      if (scheduled === null) continue;
      const deferred = deferredWakeMs.get(acct.id);
      const due =
        deferred !== undefined
          ? scheduled > now
            ? Math.min(scheduled, deferred)
            : deferred
          : scheduled;
      if (due <= now) {
        deferredWakeMs.delete(acct.id);
        dueAccounts.push(acct);
      } else if (earliest === null || due < earliest) {
        earliest = due;
      }
    }
    if (shouldWake) wake();
    if (dueAccounts.length > 0) startDueSyncs(dueAccounts);
    if (earliest !== null && seq === rearmSeq && state === 'running') {
      wakeTimer = setTimeout(
        () => {
          wakeTimer = undefined;
          void rearmWakeTimer(true).catch(() => undefined);
        },
        Math.max(0, earliest - now),
      );
    }
  }

  async function recordFailure(itemId: string, stage: WorkStage, err: unknown): Promise<void> {
    await trackedWrite(() =>
      deps.store.recordWorkFailure({
        item_id: itemId,
        stage,
        error: toWorkFailureCode(err),
        now_ms: nowMs(),
      }),
    );
    await rearmWakeTimer(true);
  }

  const runStageList = [runScreenStage, runPrepareStage, runJudgeStage, runEmbedStage] as const;

  async function runLoop(): Promise<void> {
    const ctx: StageContext = {
      ...deps,
      limits,
      extractWorkDir,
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

      const busy =
        inFlightWrites + activeSyncs + STAGES.reduce((sum, s) => sum + stageInFlight[s], 0);
      if (busy === 0) {
        settlePending = false;
        journalClearOwedSince = (await trackedWrite(() => deps.store.settleJournal()))
          .clear_owed_since;
      } else {
        settlePending = true;
      }
      if (state !== 'running' || wakeupQueued) continue;
      await rearmWakeTimer(false);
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
      stopPromise = null;
      bgAbort = new AbortController();
      knownAccounts.clear();
      deferredWakeMs.clear();
      settlePending = false;
      extractWorkDir = deps.dataDir ? sweepExtractWorkDir(deps.dataDir) : undefined;
      if (deps.activeIndexVersion !== undefined && deps.activeIndexVersion.trim() !== '') {
        const current = await deps.store.getActiveIndexVersion();
        if (current !== deps.activeIndexVersion) {
          await deps.store.setActiveIndexVersion(deps.activeIndexVersion);
        }
      }
      for (const acct of await deps.store.listAccounts()) knownAccounts.set(acct.id, acct);
      await helperSupervisor.reconcileAll([...knownAccounts.values()], (sourceId) =>
        deps.connectorRegistry.find(sourceId),
      );
      await rearmWakeTimer(true);
      loopPromise = runLoop();
    },

    async stop() {
      if (state === 'stopped') return;
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        state = 'stopping';
        rearmSeq += 1;
        if (wakeTimer !== undefined) {
          clearTimeout(wakeTimer);
          wakeTimer = undefined;
        }
        bgAbort.abort();
        wake();
        const activeLoop = loopPromise;
        loopPromise = null;
        try {
          if (activeLoop) await activeLoop;
        } finally {
          while (activeSyncTasks.size > 0) {
            await Promise.allSettled([...activeSyncTasks]);
          }
          if (inFlightWrites > 0) {
            await new Promise<void>((resolve) => writeWaiters.push(resolve));
          }
          await helperSupervisor.stopAll();
          await supervisor.stop();
          extractWorkDir = undefined;
          state = 'stopped';
        }
      })();
      return stopPromise;
    },

    requestFreshness: (filter, options) => runFreshnessRequest(syncDeps(), filter, options),

    withConnector: (accountId, fn) => runWithConnector(syncDeps(), accountId, fn),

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
}

const _assertCreateQueue: CreateQueue = createQueue;
void _assertCreateQueue;
