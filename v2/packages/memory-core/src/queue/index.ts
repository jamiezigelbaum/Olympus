// Derived background queue (Plan 3.2, 9, R9, P12, P14, P21, Amendments 2, 6, 8, 9, 16, 20).
// No jobs table, single writer, worker-thread pure work, unified scheduler, quiet idle, frozen surface.

import { createHash } from 'node:crypto';
import { createHelperSupervisor, type HelperTable } from '../connectors/helpers.ts';
export type { HelperTable };
import { createSpendGuard } from '../connectors/spend.ts';
import { validateSourceLocalDescriptors } from '../connectors/validate.ts';
import type { Connector } from '../contracts/connector.ts';
import type { Extractor } from '../contracts/extractor.ts';
import { isModelCallError, type ModelRouter } from '../contracts/model-provider.ts';
import type {
  CreateQueue,
  JudgePriorityTarget,
  PrioritizeJudgeResult,
  Queue,
  QueueDeps,
  QueueStageCounts,
  QueueState,
  QueueThroughput,
} from '../contracts/queue.ts';
import type { ReconcileIngestionResult } from '../contracts/store.ts';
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
  runWithPendingConnector,
  type SyncRunnerDeps,
} from './freshness.ts';
import { createPacingController } from './pacing.ts';
export {
  createPacingController,
  isOvernightHour,
  probeHostPacing,
  resolveIndexingPacing,
  type PacingDecision,
} from './pacing.ts';
import { runPrepareStage, sweepExtractWorkDir } from './prepare.ts';
import { createWorkerSupervisor } from './spawn.ts';
import { runEmbedStage, runJudgeStage, runScreenStage, type StageContext } from './stages.ts';

const STAGES: readonly WorkStage[] = ['extract', 'screen', 'judge', 'embed'];
const THROUGHPUT_WINDOW_MS = 10 * 60 * 1000; // number-ok: 10-minute rolling throughput window
const THROUGHPUT_MAX_SAMPLES = 256; // number-ok: bounded ring buffer of completion samples per stage
const MS_PER_MINUTE = 60_000; // number-ok: milliseconds in one minute
const MIN_THROUGHPUT_SPAN_MS = 1_000; // number-ok: floor divisor to avoid noisy sub-second spikes
const STATUS_CACHE_TTL_MS = 15_000; // number-ok: 15s stale-while-revalidate cache for heavy SQL count scans
const STATUS_SLOW_SQL_MS = 50; // number-ok: only cache counts when SQL scan exceeds 50ms (large DBs)

interface ThroughputSample {
  readonly ts: number;
  readonly count: number;
  readonly durationMs: number;
}

export interface QueueRuntimeDeps extends Omit<QueueDeps, 'dataDir' | 'installBinDir'> {
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly installBinDir?: string;
}

function computeExtractorVersion(extractors: readonly Extractor[]): string {
  const descriptors = extractors
    .map((e) => ({
      name: e.name,
      v: e.capabilityVersion ?? '1',
      mimes: [...new Set(e.supportedMimeTypes.map((m) => m.trim().toLowerCase()))].sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const digest = createHash('sha256')
    .update(JSON.stringify(descriptors))
    .digest('hex')
    .slice(0, 12); // number-ok: 12-hex capability fingerprint
  return `extract-v2:${digest}`;
}

function probeCapabilities(extractors: readonly Extractor[], models: ModelRouter) {
  let sawSandboxProbe = false;
  let anySandboxOk = false;
  for (const ext of extractors) {
    const doc = ext.doctor?.();
    if (doc?.sandbox) {
      sawSandboxProbe = true;
      if (doc.sandbox.ok) anySandboxOk = true;
    }
  }
  const sandboxAvailable = sawSandboxProbe ? anySandboxOk : true;
  const transcribeAvailable = models.getActiveModel('transcribe') !== null;
  const seeAvailable = models.getActiveModel('see') !== null;
  const supports =
    extractors.length > 0
      ? (mimeType: string, filename?: string) =>
          extractors.some((e) => e.supports(mimeType, filename))
      : undefined;
  return {
    extractorVersion: computeExtractorVersion(extractors),
    sandboxAvailable,
    transcribeAvailable,
    seeAvailable,
    supports,
  };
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
  const helpers = deps.helpers;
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
  const pacing = createPacingController({
    limits,
    nowMs,
    probe: deps.probeHostPacing,
  });
  let currentBatchLimit = Math.max(1, limits.JUDGE_BATCH_SIZE);
  let currentPacingMode: 'full' | 'trickle' = 'full';

  let state: QueueState = 'idle';
  let accepting = true;
  const stopAbort = new AbortController();
  let activeSyncs = 0;
  let preemptedCount = 0;
  let journalClearOwedSince: number | null = null;
  let settlePending = false;
  const stageInFlight: Record<WorkStage, number> = { extract: 0, screen: 0, judge: 0, embed: 0 };
  const stageSamples: Record<WorkStage, ThroughputSample[]> = {
    extract: [],
    screen: [],
    judge: [],
    embed: [],
  };

  function pruneSamples(stage: WorkStage, now: number): ThroughputSample[] {
    const list = stageSamples[stage];
    const cutoff = now - THROUGHPUT_WINDOW_MS;
    while (list.length > 0 && list[0]!.ts < cutoff) list.shift();
    return list;
  }

  function recordCompleted(stage: WorkStage, count: number, durationMs: number): void {
    if (count <= 0) return;
    const now = nowMs();
    const list = pruneSamples(stage, now);
    list.push({ ts: now, count, durationMs: Math.max(1, durationMs) });
    if (list.length > THROUGHPUT_MAX_SAMPLES) list.shift();
  }

  function stageRatePerMin(stage: WorkStage, now: number): number | null {
    const list = pruneSamples(stage, now);
    if (list.length === 0) return null;
    let totalCount = 0;
    for (const s of list) totalCount += s.count;
    const first = list[0]!;
    const windowStart = first.ts - first.durationMs;
    const spanMs = Math.max(MIN_THROUGHPUT_SPAN_MS, now - windowStart);
    return (totalCount / spanMs) * MS_PER_MINUTE;
  }

  function computeThroughput(
    stages: Readonly<Record<WorkStage, QueueStageCounts>>,
    now: number,
  ): QueueThroughput {
    const extractRate = stageRatePerMin('extract', now);
    const judgeRate = stageRatePerMin('judge', now);
    const embedRate = stageRatePerMin('embed', now);
    const activeRates: number[] = [];
    const remainingCandidates: number[] = [];
    const consider = (stage: WorkStage, rate: number | null) => {
      if (rate !== null && rate > 0) {
        activeRates.push(rate);
        const rem = stages[stage].pending + stages[stage].in_flight + stages[stage].retrying;
        if (rem > 0) {
          remainingCandidates.push(Math.round((rem / rate) * MS_PER_MINUTE));
        }
      }
    };
    consider('extract', extractRate);
    consider('judge', judgeRate);
    consider('embed', embedRate);
    const round1 = (v: number | null): number | null =>
      v === null ? null : Math.round(v * 10) / 10; // number-ok: 1 decimal place rate formatting
    const totalRate = activeRates.length > 0 ? activeRates.reduce((a, b) => a + b, 0) : null;
    const estimatedRemainingMs =
      remainingCandidates.length > 0 ? Math.max(...remainingCandidates) : null;
    return {
      extract_per_min: round1(extractRate),
      judge_per_min: round1(judgeRate),
      embed_per_min: round1(embedRate),
      total_per_min: round1(totalRate),
      estimated_remaining_ms: estimatedRemainingMs,
    };
  }

  let localWakeResolve: (() => void) | null = null;
  let localWakeQueued = false;
  let judgeWakeResolve: (() => void) | null = null;
  let judgeWakeQueued = false;
  let judgeIdle = false;
  let mediaWakeResolve: (() => void) | null = null;
  let mediaWakeQueued = false;
  let mediaExtractIdle = false;
  let extractFastInFlight = 0;
  let extractMediaInFlight = 0;
  const RESIDENT_LOOPS = 3; // number-ok: 3 resident loops (local, judge, media extract)
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeTimerRetryAt: number | null = null;
  let rearmSeq = 0;
  let pendingWakeIfRetryDue = false;
  let extractWorkDir: OwnedDir | undefined;
  let startTask: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  const inFlight = new Set<Promise<unknown>>();
  const knownAccounts = new Map<string, Account>();
  const deferredWakeMs = new Map<string, number>();
  const inFlightSyncAccounts = new Set<string>();
  const accountHolds = new Map<string, Promise<void>>();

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

  const wakeLocal = (): void => {
    if (localWakeResolve) {
      const fn = localWakeResolve;
      localWakeResolve = null;
      fn();
    } else {
      localWakeQueued = true;
    }
  };

  const wakeJudge = (): void => {
    judgeShortEmptyUntil.clear();
    judgeLongEmptyUntil.clear();
    judgeSourcesCache = null;
    if (judgeWakeResolve) {
      const fn = judgeWakeResolve;
      judgeWakeResolve = null;
      fn();
    } else {
      judgeWakeQueued = true;
    }
  };

  const wakeMediaExtract = (): void => {
    if (mediaWakeResolve) {
      const fn = mediaWakeResolve;
      mediaWakeResolve = null;
      fn();
    } else {
      mediaWakeQueued = true;
    }
  };

  const wake = (): void => {
    wakeLocal();
    wakeJudge();
    wakeMediaExtract();
  };

  const wakeStage = (stage: WorkStage): void => {
    if (stage === 'judge') {
      wakeJudge();
    } else if (stage === 'extract') {
      wakeLocal();
      wakeMediaExtract();
    } else {
      wakeLocal();
    }
  };

  function admit<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    notifySettle = true,
  ): Promise<T> | null {
    if (!accepting) return null;
    let task: Promise<T>;
    try {
      task = fn(stopAbort.signal);
    } catch (err) {
      return Promise.reject(err);
    }
    inFlight.add(task);
    const cleanup = (): void => {
      inFlight.delete(task);
      if (
        notifySettle &&
        settlePending &&
        inFlight.size <= RESIDENT_LOOPS &&
        judgeIdle &&
        mediaExtractIdle
      ) {
        wakeLocal();
      }
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  const syncDeps = (): SyncRunnerDeps => ({
    ...deps,
    limits,
    connectorsBySource,
    spendGuard,
    admit,
    withAccountHold,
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
      if (state === 'running') void rearmWakeTimer(true).catch(() => undefined);
    },
    dataDir: deps.dataDir,
    helpers,
    helperSupervisor,
  });

  function startDueSyncs(accounts: readonly Account[]): void {
    const sDeps = syncDeps();
    for (const acct of accounts) {
      if (!accepting || state !== 'running') break;
      const d = deps.connectorRegistry.find(acct.source);
      const part = d?.parts.find((p) => p.partId === acct.part) ?? d?.parts[0];
      const conn = connectorsBySource.get(acct.source);
      if (!d || !part || !conn) continue;
      void runAccountSync(sDeps, acct, d, part, conn).catch(() => undefined);
    }
  }

  async function rearmWakeTimer(wakeIfRetryDue: boolean): Promise<void> {
    const cancelledDueRetry =
      wakeTimer !== undefined && wakeTimerRetryAt !== null && wakeTimerRetryAt <= nowMs();
    if (wakeIfRetryDue || cancelledDueRetry) pendingWakeIfRetryDue = true;
    const admitted = admit(async (signal) => {
      rearmSeq += 1;
      const seq = rearmSeq;
      if (wakeTimer !== undefined) {
        clearTimeout(wakeTimer);
        wakeTimer = undefined;
        wakeTimerRetryAt = null;
      }
      if (signal.aborted || state !== 'running') return;
      const retries = await deps.store.listWorkFailures({
        parked: false,
        limit: deps.limits.LIST_MAX_LIMIT,
      });
      if (signal.aborted || seq !== rearmSeq || state !== 'running') return;
      const allowDueRetryWake = pendingWakeIfRetryDue;
      pendingWakeIfRetryDue = false;
      const now = nowMs();
      const dueRetryStages = new Set<WorkStage>();
      let earliestRetryAt: number | null = null;
      let earliest: number | null = null;
      for (const retry of retries) {
        if (retry.next_attempt_at <= now) {
          if (allowDueRetryWake) dueRetryStages.add(retry.stage);
        } else if (earliestRetryAt === null || retry.next_attempt_at < earliestRetryAt) {
          earliestRetryAt = retry.next_attempt_at;
        }
      }
      if (earliestRetryAt !== null) earliest = earliestRetryAt;
      const latestAccounts = await deps.store.listAccounts();
      if (signal.aborted || seq !== rearmSeq || state !== 'running') return;
      const liveIds = new Set<string>();
      for (const acct of latestAccounts) {
        liveIds.add(acct.id);
        knownAccounts.set(acct.id, acct);
      }
      for (const id of [...knownAccounts.keys()]) {
        if (!liveIds.has(id)) {
          knownAccounts.delete(id);
          deferredWakeMs.delete(id);
        }
      }
      const dueAccounts: Account[] = [];
      for (const acct of knownAccounts.values()) {
        if (inFlightSyncAccounts.has(acct.id)) continue;
        const descriptor = deps.connectorRegistry.find(acct.source);
        const hasLocalHelper = Boolean(descriptor?.local && helpers?.[descriptor.local.helper]);
        const scheduled = accountNextScheduledMs(acct, descriptor, deps.limits, hasLocalHelper);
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
      for (const stage of dueRetryStages) wakeStage(stage);
      if (dueAccounts.length > 0) startDueSyncs(dueAccounts);
      if (earliest !== null && !signal.aborted && seq === rearmSeq && state === 'running') {
        wakeTimerRetryAt = earliestRetryAt;
        wakeTimer = setTimeout(
          () => {
            wakeTimer = undefined;
            wakeTimerRetryAt = null;
            void rearmWakeTimer(true).catch(() => undefined);
          },
          Math.max(0, earliest - now),
        );
      }
    }, false);
    if (admitted) await admitted;
  }

  async function recordFailure(itemId: string, stage: WorkStage, err: unknown): Promise<void> {
    await deps.store.recordWorkFailure({
      item_id: itemId,
      stage,
      error: toWorkFailureCode(err),
      now_ms: nowMs(),
    });
    await rearmWakeTimer(true);
  }

  const localStageList = [runScreenStage, runPrepareStage, runEmbedStage] as const;

  // Fair cross-source + short/long lane scheduling for background judge, plus on-demand priority
  // targets (e.g. a specific conversation) so giant multi-window docs never starve chat messages.
  const JUDGE_SOURCES_TTL_MS = 60_000; // number-ok: 60s refresh for active judge source list
  const JUDGE_EMPTY_COOLDOWN_MS = 60_000; // number-ok: 60s skip cooldown for sources empty in a lane
  const JUDGE_SHORT_TO_LONG_RATIO = 4; // number-ok: 4 fast short-item turns per 1 long-item turn
  const JUDGE_SHORT_BATCH_MULTIPLIER = 4; // number-ok: fetch 4x JUDGE_BATCH_SIZE short items in full mode
  const JUDGE_SHORT_BATCH_MIN = 32; // number-ok: pack at least 32 tiny messages per call in full mode
  const JUDGE_SHORT_BATCH_MAX = 40; // number-ok: cap short-item judge batch size
  const JUDGE_PRIORITY_MAX_TARGETS = 10; // number-ok: bounded active priority judge queue
  let judgeSourcesCache: { readonly at: number; readonly sources: readonly string[] } | null = null;
  let judgeShortRrCursor = 0;
  let judgeLongRrCursor = 0;
  let judgeShortStreak = 0;
  let priorityShortStreak = 0;
  const judgeShortEmptyUntil = new Map<string, number>();
  const judgeLongEmptyUntil = new Map<string, number>();
  const judgePriorityTargets: JudgePriorityTarget[] = [];

  const shortJudgeBatchLimit = (): number =>
    currentPacingMode === 'trickle'
      ? Math.max(1, currentBatchLimit)
      : Math.min(
          JUDGE_SHORT_BATCH_MAX,
          Math.max(JUDGE_SHORT_BATCH_MIN, currentBatchLimit * JUDGE_SHORT_BATCH_MULTIPLIER),
        );

  const priorityTargetKey = (t: Omit<JudgePriorityTarget, 'requested_at'>): string =>
    `${t.conversation_id ?? ''}\0${t.account_id ?? ''}\0${t.source ?? ''}`;

  async function pickJudgeFromPriority(
    now: number,
  ): Promise<readonly { readonly item_id: string }[] | null> {
    if (judgePriorityTargets.length === 0) return null;
    const shortLimit = shortJudgeBatchLimit();
    for (let i = 0; i < judgePriorityTargets.length; ) {
      const target = judgePriorityTargets[i]!;
      const scopeOpts = {
        ...(target.conversation_id ? { conversation_id: target.conversation_id } : {}),
        ...(target.account_id ? { account_id: target.account_id } : {}),
        ...(target.source ? { source: target.source } : {}),
      };
      const preferLong = priorityShortStreak >= JUDGE_SHORT_TO_LONG_RATIO;
      const firstLane = preferLong ? 'long' : 'short';
      const secondLane = preferLong ? 'short' : 'long';
      const firstLimit = firstLane === 'short' ? shortLimit : 1;
      const secondLimit = secondLane === 'short' ? shortLimit : 1;

      const firstRows = await deps.store.nextPendingWork('judge', {
        ...scopeOpts,
        lane: firstLane,
        limit: firstLimit,
        now_ms: now,
      });
      if (firstRows.length > 0) {
        priorityShortStreak = firstLane === 'short' ? priorityShortStreak + 1 : 0;
        return firstRows;
      }
      const secondRows = await deps.store.nextPendingWork('judge', {
        ...scopeOpts,
        lane: secondLane,
        limit: secondLimit,
        now_ms: now,
      });
      if (secondRows.length > 0) {
        priorityShortStreak = secondLane === 'short' ? priorityShortStreak + 1 : 0;
        return secondRows;
      }
      // Target has no ready items right now: drop it if fully drained, otherwise skip past it
      // for this tick while waiting on retry backoff.
      const remaining = deps.store.countPendingJudge
        ? await deps.store.countPendingJudge(scopeOpts)
        : 0;
      if (remaining === 0) {
        judgePriorityTargets.splice(i, 1);
        priorityShortStreak = 0;
      } else {
        i += 1;
      }
    }
    return null;
  }

  async function pickJudgeLaneRoundRobin(
    sources: readonly string[],
    lane: 'short' | 'long',
    limit: number,
    now: number,
  ): Promise<readonly { readonly item_id: string }[]> {
    const emptyUntil = lane === 'short' ? judgeShortEmptyUntil : judgeLongEmptyUntil;
    const startCursor = lane === 'short' ? judgeShortRrCursor : judgeLongRrCursor;
    for (let i = 0; i < sources.length; i += 1) {
      const idx = (startCursor + i) % sources.length;
      const src = sources[idx]!;
      const coolUntil = emptyUntil.get(src) ?? 0;
      if (coolUntil > now) continue;
      const rows = await deps.store.nextPendingWork('judge', {
        limit,
        now_ms: now,
        source: src,
        lane,
      });
      const nextCursor = (idx + 1) % sources.length;
      if (lane === 'short') judgeShortRrCursor = nextCursor;
      else judgeLongRrCursor = nextCursor;
      if (rows.length > 0) return rows;
      emptyUntil.set(src, now + JUDGE_EMPTY_COOLDOWN_MS);
    }
    return [];
  }

  async function pickNextJudgePending(): Promise<readonly { readonly item_id: string }[]> {
    const now = nowMs();
    const priorityRows = await pickJudgeFromPriority(now);
    if (priorityRows && priorityRows.length > 0) return priorityRows;

    if (!judgeSourcesCache || now - judgeSourcesCache.at >= JUDGE_SOURCES_TTL_MS) {
      const accounts = await deps.store.listAccounts();
      const sources = [...new Set(accounts.map((a) => a.source))].sort();
      judgeSourcesCache = { at: now, sources };
    }
    const sources = judgeSourcesCache.sources;
    if (sources.length > 0) {
      const shortLimit = shortJudgeBatchLimit();
      const preferLong = judgeShortStreak >= JUDGE_SHORT_TO_LONG_RATIO;
      if (preferLong) {
        const longRows = await pickJudgeLaneRoundRobin(sources, 'long', 1, now);
        if (longRows.length > 0) {
          judgeShortStreak = 0;
          return longRows;
        }
        const shortRows = await pickJudgeLaneRoundRobin(sources, 'short', shortLimit, now);
        if (shortRows.length > 0) {
          judgeShortStreak += 1;
          return shortRows;
        }
      } else {
        const shortRows = await pickJudgeLaneRoundRobin(sources, 'short', shortLimit, now);
        if (shortRows.length > 0) {
          judgeShortStreak += 1;
          return shortRows;
        }
        const longRows = await pickJudgeLaneRoundRobin(sources, 'long', 1, now);
        if (longRows.length > 0) {
          judgeShortStreak = 0;
          return longRows;
        }
      }
      return [];
    }
    return deps.store.nextPendingWork('judge', {
      limit: Math.max(1, currentBatchLimit),
      now_ms: now,
    });
  }

  // Fair cross-source round-robin for background embed so smaller/older sources (e.g. bookmarks,
  // highlights) embed alongside large chat/email backfills instead of starving behind sort_ts DESC.
  const EMBED_SOURCES_TTL_MS = 60_000; // number-ok: 60s refresh for active embed source list
  const EMBED_EMPTY_COOLDOWN_MS = 60_000; // number-ok: 60s skip cooldown for sources with 0 pending embeds
  let embedSourcesCache: { readonly at: number; readonly sources: readonly string[] } | null = null;
  let embedRrCursor = 0;
  const embedEmptyUntil = new Map<string, number>();

  async function pickNextEmbedPending(
    limit: number,
  ): Promise<readonly { readonly item_id: string }[]> {
    const now = nowMs();
    if (!embedSourcesCache || now - embedSourcesCache.at >= EMBED_SOURCES_TTL_MS) {
      const accounts = await deps.store.listAccounts();
      const sources = [...new Set(accounts.map((a) => a.source))].sort();
      embedSourcesCache = { at: now, sources };
    }
    const sources = embedSourcesCache.sources;
    if (sources.length > 1) {
      const startCursor = embedRrCursor;
      for (let i = 0; i < sources.length; i += 1) {
        const idx = (startCursor + i) % sources.length;
        const src = sources[idx]!;
        const coolUntil = embedEmptyUntil.get(src) ?? 0;
        if (coolUntil > now) continue;
        const rows = await deps.store.nextPendingWork('embed', {
          limit,
          now_ms: now,
          source: src,
        });
        embedRrCursor = (idx + 1) % sources.length;
        if (rows.length > 0) return rows;
        embedEmptyUntil.set(src, now + EMBED_EMPTY_COOLDOWN_MS);
      }
    }
    return deps.store.nextPendingWork('embed', { limit, now_ms: now });
  }

  const makeStageContext = (signal: AbortSignal): StageContext => ({
    ...deps,
    connectorsBySource,
    helpers,
    spendGuard,
    limits,
    extractWorkDir,
    nowMs,
    supervisor,
    signal,
    setStageInFlight: (stage, count) => {
      stageInFlight[stage] = count;
    },
    setExtractLaneInFlight: (lane, count) => {
      if (lane === 'fast') extractFastInFlight = count;
      else extractMediaInFlight = count;
      stageInFlight.extract = extractFastInFlight + extractMediaInFlight;
    },
    recordCompleted,
    recordFailure,
    onPreempted: () => {
      preemptedCount += 1;
    },
    batchLimit: () => currentBatchLimit,
    pickNextJudgePending,
    pickNextEmbedPending,
  });

  const sleepPaced = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });

  // Yield a macrotask turn so continuous synchronous SQLite work or rapid re-wakes
  // can never starve HTTP/MCP I/O, timers, or sibling loops on the event loop.
  const yieldEventLoop = (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        clearImmediate(handle);
        resolve();
      };
      const handle = setImmediate(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  // Independent remote/GPU judge loop so slow CPU extract/embed items never starve sorting.
  async function runJudgeLoop(signal: AbortSignal): Promise<void> {
    const ctx = makeStageContext(signal);
    while (!signal.aborted && state === 'running') {
      judgeIdle = false;
      judgeWakeQueued = false;
      try {
        const pace = await pacing.current();
        currentBatchLimit = pace.batchLimit;
        currentPacingMode = pace.status.mode;
        const worked = await runJudgeStage(ctx);
        if (signal.aborted || state !== 'running') break;
        if (worked) {
          wakeLocal();
          if (pace.pauseMs > 0 && !judgeWakeQueued) {
            await sleepPaced(pace.pauseMs, signal);
          } else {
            await yieldEventLoop(signal);
          }
          continue;
        }
        if (judgeWakeQueued) {
          await yieldEventLoop(signal);
          continue;
        }
        judgeIdle = true;
        if (settlePending) wakeLocal();
        await new Promise<void>((resolve) => {
          judgeWakeResolve = resolve;
        });
      } catch (err) {
        if (signal.aborted || state !== 'running') break;
        console.error(
          '[olympus-queue] judge loop error:',
          err instanceof Error ? err.message : String(err),
        );
        await sleepPaced(limits.LOCAL_MODEL_START_POLL_MS, signal);
      }
    }
    judgeIdle = true;
  }

  // Independent model-backed media extract loop (image/audio) so slow or memory-gated VLM/ASR
  // calls never starve fast local CPU document extraction (PDF/OOXML/text), screen, or embed.
  async function runMediaExtractLoop(signal: AbortSignal): Promise<void> {
    const ctx = makeStageContext(signal);
    while (!signal.aborted && state === 'running') {
      mediaExtractIdle = false;
      mediaWakeQueued = false;
      try {
        const pace = await pacing.current();
        currentBatchLimit = pace.batchLimit;
        currentPacingMode = pace.status.mode;
        const worked = await runPrepareStage(ctx, 'media');
        if (signal.aborted || state !== 'running') break;
        if (worked) {
          wakeLocal();
          wakeJudge();
          if (pace.pauseMs > 0 && !mediaWakeQueued) {
            await sleepPaced(pace.pauseMs, signal);
          } else {
            await yieldEventLoop(signal);
          }
          continue;
        }
        if (mediaWakeQueued) {
          await yieldEventLoop(signal);
          continue;
        }
        mediaExtractIdle = true;
        if (settlePending) wakeLocal();
        await new Promise<void>((resolve) => {
          mediaWakeResolve = resolve;
        });
      } catch (err) {
        if (signal.aborted || state !== 'running') break;
        console.error(
          '[olympus-queue] media extract loop error:',
          err instanceof Error ? err.message : String(err),
        );
        await sleepPaced(limits.LOCAL_MODEL_START_POLL_MS, signal);
      }
    }
    mediaExtractIdle = true;
  }

  async function runLocalLoop(signal: AbortSignal): Promise<void> {
    const ctx = makeStageContext(signal);
    while (!signal.aborted && state === 'running') {
      localWakeQueued = false;
      try {
        const pace = await pacing.current();
        currentBatchLimit = pace.batchLimit;
        let worked = false;
        for (const stageFn of localStageList) {
          if (signal.aborted || state !== 'running') break;
          const workedStage =
            stageFn === runPrepareStage ? await runPrepareStage(ctx, 'fast') : await stageFn(ctx);
          if (workedStage) {
            worked = true;
            if (stageFn === runScreenStage || stageFn === runPrepareStage) wakeJudge();
          }
        }
        if (signal.aborted || state !== 'running') break;
        if (worked && pace.pauseMs > 0 && !localWakeQueued) {
          await sleepPaced(pace.pauseMs, signal);
          continue;
        }
        if (worked || localWakeQueued) {
          await yieldEventLoop(signal);
          continue;
        }

        const busy =
          inFlight.size > RESIDENT_LOOPS ||
          !judgeIdle ||
          !mediaExtractIdle ||
          STAGES.some((s) => stageInFlight[s] > 0);
        if (!busy) {
          settlePending = false;
          journalClearOwedSince = (await deps.store.settleJournal()).clear_owed_since;
        } else {
          settlePending = true;
        }
        if (signal.aborted || state !== 'running') break;
        if (localWakeQueued) {
          await yieldEventLoop(signal);
          continue;
        }
        await rearmWakeTimer(false);
        if (signal.aborted || state !== 'running') break;
        if (localWakeQueued) {
          await yieldEventLoop(signal);
          continue;
        }
        await new Promise<void>((resolve) => {
          localWakeResolve = resolve;
        });
      } catch (err) {
        if (signal.aborted || state !== 'running') break;
        console.error(
          '[olympus-queue] local loop error:',
          err instanceof Error ? err.message : String(err),
        );
        await sleepPaced(limits.LOCAL_MODEL_START_POLL_MS, signal);
      }
    }
  }

  type StatusCountsSnapshot = {
    readonly cov: Awaited<ReturnType<typeof deps.store.getCoverageStats>>;
    readonly failures: Awaited<ReturnType<typeof deps.store.listWorkFailures>>;
    readonly screenCount: number;
    readonly embedCount: number;
    readonly fetchedAt: number;
    readonly durationMs: number;
  };
  let statusSnapshot: StatusCountsSnapshot | null = null;
  let statusRefreshInFlight: Promise<StatusCountsSnapshot> | null = null;

  const refreshStatusSnapshot = (): Promise<StatusCountsSnapshot> => {
    if (statusRefreshInFlight) return statusRefreshInFlight;
    const started = nowMs();
    const run = (async (): Promise<StatusCountsSnapshot> => {
      const now = nowMs();
      const [cov, failures, screenCount, embedCount] = await Promise.all([
        deps.store.getCoverageStats(deps.elevatedScope),
        deps.store.listWorkFailures({ limit: deps.limits.LIST_MAX_LIMIT }),
        deps.store.countPendingWork
          ? deps.store.countPendingWork('screen')
          : deps.store
              .nextPendingWork('screen', { limit: deps.limits.STORE_PAGE_ROWS, now_ms: now })
              .then((r) => r.length),
        deps.store.countPendingWork
          ? deps.store.countPendingWork('embed')
          : deps.store
              .nextPendingWork('embed', { limit: deps.limits.STORE_PAGE_ROWS, now_ms: now })
              .then((r) => r.length),
      ]);
      const doneAt = nowMs();
      const snap: StatusCountsSnapshot = {
        cov,
        failures,
        screenCount,
        embedCount,
        fetchedAt: doneAt,
        durationMs: Math.max(0, doneAt - started),
      };
      statusSnapshot = snap;
      return snap;
    })();
    statusRefreshInFlight = run;
    void run
      .finally(() => {
        if (statusRefreshInFlight === run) statusRefreshInFlight = null;
      })
      .catch(() => undefined);
    return run;
  };

  const scheduleStatusRefresh = () => {
    if (statusRefreshInFlight) return;
    const t = setTimeout(() => {
      if (state !== 'running') return;
      void refreshStatusSnapshot().catch(() => undefined);
    }, 0);
    if (typeof t === 'object' && t && 'unref' in t) t.unref();
  };

  const getStatusSnapshot = async (now: number): Promise<StatusCountsSnapshot> => {
    if (statusSnapshot && statusSnapshot.durationMs >= STATUS_SLOW_SQL_MS) {
      if (now - statusSnapshot.fetchedAt >= STATUS_CACHE_TTL_MS) {
        scheduleStatusRefresh();
      }
      return statusSnapshot;
    }
    return refreshStatusSnapshot();
  };

  const runReconcileIngestion = async (options?: {
    readonly force?: boolean;
  }): Promise<ReconcileIngestionResult> => {
    const caps = probeCapabilities(deps.extractors, deps.models);
    if (!deps.store.reconcileIngestion) {
      return {
        extractor_version: caps.extractorVersion,
        previous_extractor_version: null,
        reconciler_version: 1,
        version_changed: false,
        reconciled_at: nowMs(),
        silent_skips_labeled_names_only: 0,
        silent_skips_requeued: 0,
        silent_skips_labeled_typed: 0,
        promoted_names_only_requeued: 0,
        mismapped_skips_requeued: 0,
        sandbox_failures_requeued: 0,
        parked_unparked: 0,
        parked_skipped_unsupported: 0,
        version_upgrade_requeued: 0,
        work_owed_repaired: 0,
        total_requeued: 0,
      };
    }
    const result = await deps.store.reconcileIngestion({
      extractor_version: caps.extractorVersion,
      now_ms: nowMs(),
      sandbox_available: caps.sandboxAvailable,
      transcribe_available: caps.transcribeAvailable,
      see_available: caps.seeAvailable,
      supports: caps.supports,
      can_fetch_original_source: (source) => Boolean(connectorsBySource.get(source)?.fetchOriginal),
      force: options?.force,
    });
    if (result.total_requeued > 0 && state === 'running') {
      wake();
    }
    return result;
  };

  const queue: Queue = {
    async start() {
      if (state === 'running') {
        await startTask;
        return;
      }
      if (!accepting) return;
      state = 'running';
      const prelude = admit(async (signal) => {
        knownAccounts.clear();
        deferredWakeMs.clear();
        settlePending = false;
        extractWorkDir = deps.dataDir ? sweepExtractWorkDir(deps.dataDir) : undefined;
        if (deps.activeIndexVersion !== undefined && deps.activeIndexVersion.trim() !== '') {
          const current = await deps.store.getActiveIndexVersion();
          if (signal.aborted) return;
          if (current !== deps.activeIndexVersion) {
            await deps.store.setActiveIndexVersion(deps.activeIndexVersion);
            if (signal.aborted) return;
          }
        }
        await runReconcileIngestion();
        if (signal.aborted) return;
        const accounts = await deps.store.listAccounts();
        if (signal.aborted) return;
        for (const acct of accounts) knownAccounts.set(acct.id, acct);
        await helperSupervisor.reconcileAll(
          [...knownAccounts.values()],
          (sourceId) => deps.connectorRegistry.find(sourceId),
          signal,
        );
        if (signal.aborted) return;
        await rearmWakeTimer(true);
      });
      if (!prelude) {
        if (state === 'running') state = 'idle';
        return;
      }
      startTask = prelude;
      try {
        await prelude;
      } catch (err) {
        if (state === 'running') state = 'idle';
        throw err;
      } finally {
        if (startTask === prelude) startTask = null;
      }
      if (accepting && state === 'running') {
        void admit((signal) => runLocalLoop(signal), false);
        void admit((signal) => runJudgeLoop(signal), false);
        void admit((signal) => runMediaExtractLoop(signal), false);
        scheduleStatusRefresh();
      }
    },

    async stop() {
      if (state === 'stopped') return;
      if (stopPromise) return stopPromise;
      accepting = false;
      state = 'stopping';
      rearmSeq += 1;
      pendingWakeIfRetryDue = false;
      if (wakeTimer !== undefined) {
        clearTimeout(wakeTimer);
        wakeTimer = undefined;
        wakeTimerRetryAt = null;
      }
      stopAbort.abort();
      wake();
      stopPromise = (async () => {
        try {
          while (inFlight.size > 0) {
            await Promise.allSettled([...inFlight]);
          }
        } finally {
          await helperSupervisor.stopAll();
          await supervisor.stop();
          extractWorkDir = undefined;
          state = 'stopped';
        }
      })();
      return stopPromise;
    },

    requestFreshness: (filter, options) => runFreshnessRequest(syncDeps(), filter, options),

    reconcileIngestion: (options) => runReconcileIngestion(options),

    async refreshSchedule(): Promise<void> {
      if (state === 'running') {
        await rearmWakeTimer(true);
      }
    },

    async prioritizeJudge(
      target: Omit<JudgePriorityTarget, 'requested_at'>,
    ): Promise<PrioritizeJudgeResult> {
      const normalized: JudgePriorityTarget = {
        ...(target.conversation_id?.trim()
          ? { conversation_id: target.conversation_id.trim() }
          : {}),
        ...(target.account_id?.trim() ? { account_id: target.account_id.trim() } : {}),
        ...(target.source?.trim() ? { source: target.source.trim() } : {}),
        ...(target.label?.trim() ? { label: target.label.trim() } : {}),
        requested_at: nowMs(),
      };
      if (!normalized.conversation_id && !normalized.account_id && !normalized.source) {
        throw new Error('prioritizeJudge requires conversation_id, account_id, or source');
      }
      const key = priorityTargetKey(normalized);
      const existingIdx = judgePriorityTargets.findIndex((t) => priorityTargetKey(t) === key);
      if (existingIdx >= 0) judgePriorityTargets.splice(existingIdx, 1);
      judgePriorityTargets.unshift(normalized);
      if (judgePriorityTargets.length > JUDGE_PRIORITY_MAX_TARGETS) {
        judgePriorityTargets.length = JUDGE_PRIORITY_MAX_TARGETS;
      }
      priorityShortStreak = 0;
      const pendingInScope = deps.store.countPendingJudge
        ? await deps.store.countPendingJudge(normalized)
        : 0;
      wakeJudge();
      return {
        targets: [...judgePriorityTargets],
        pending_in_scope: pendingInScope,
      };
    },

    clearJudgePriority(): readonly JudgePriorityTarget[] {
      const previous = [...judgePriorityTargets];
      judgePriorityTargets.length = 0;
      priorityShortStreak = 0;
      wakeJudge();
      return previous;
    },

    withConnector: (accountId, fn) => runWithConnector(syncDeps(), accountId, fn),

    withPendingConnector: (source, part, pendingAccountId, fn) =>
      runWithPendingConnector(syncDeps(), source, part, pendingAccountId, fn),

    async status() {
      const now = nowMs();
      const snap = await getStatusSnapshot(now);
      const { cov, failures, screenCount, embedCount } = snap;
      const pendingByStage: Record<WorkStage, number> = {
        extract: cov.pending_extract_count,
        screen: screenCount,
        judge: cov.pending_judge_count,
        embed: embedCount,
      };
      const stages = {} as Record<WorkStage, QueueStageCounts>;
      let totalPending = 0;
      for (const stage of STAGES) {
        const pending = pendingByStage[stage];
        const retrying = failures.filter((f) => f.stage === stage && !f.parked).length;
        const parked = failures.filter((f) => f.stage === stage && f.parked).length;
        stages[stage] = { pending, in_flight: stageInFlight[stage], retrying, parked };
        totalPending += pending;
      }
      const idleLoops =
        (localWakeResolve !== null ? 1 : 0) +
        (judgeWakeResolve !== null ? 1 : 0) +
        (mediaWakeResolve !== null ? 1 : 0);
      return {
        state,
        stages,
        in_flight_writes: Math.max(0, inFlight.size - idleLoops),
        active_syncs: activeSyncs,
        total_pending: totalPending,
        total_parked: cov.parked_failure_count,
        preempted_count: preemptedCount,
        journal_clear_owed_since: journalClearOwedSince,
        pacing: (await pacing.current()).status,
        throughput: computeThroughput(stages, now),
        ...(judgePriorityTargets.length > 0 ? { judge_priority: [...judgePriorityTargets] } : {}),
      };
    },
  };
  return Object.freeze(queue);
}

const _assertCreateQueue: CreateQueue = createQueue;
void _assertCreateQueue;
