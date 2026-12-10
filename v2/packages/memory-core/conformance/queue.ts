// Queue contract conformance suite (Plan 3.2, 9, R9, P12, P14, L0 Amendment 2).
// Runs through v2/testkit.ts on both Bun and Node against a real Store in a temp directory.

import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { createConnectorRegistry } from '../src/connectors/registry.ts';
import type { Connector, ConnectorContext, SourceDescriptor } from '../src/contracts/connector.ts';
import type { CredentialStore } from '../src/contracts/credential-store.ts';
import {
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
} from '../src/contracts/model-provider.ts';
import type { CreateQueue, QueueDeps, SourceFreshnessErrorCode } from '../src/contracts/queue.ts';
import type { SortStage } from '../src/contracts/sort-stage.ts';
import type {
  RecordJudgeVerdictInput,
  RecordWorkFailureInput,
  Store,
} from '../src/contracts/store.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  type ReadScope,
} from '../src/types.ts';
import { QUEUE_CONTRACT_METHODS, assertNoSideDoors } from './no-side-doors.ts';
import { registerQueuePendingConnectorConformance } from './queue-pending-connector.ts';
import { registerQueueSpendConformance } from './queue-spend.ts';
import { registerQueueStageConformance } from './queue-stages.ts';
import { registerQueueWithConnectorConformance } from './queue-with-connector.ts';

export interface QueueConformanceHarness {
  readonly store: Store;
  readonly createQueue: CreateQueue;
  readonly credentialStore: CredentialStore;
  /** Built-in helper name registered in the queue's helper table (defaults to `'whatsapp-bridge'`). */
  readonly localHelper?: string;
  readonly cleanup?: () => void | Promise<void>;
}

export type QueueConformanceFactory = (
  dataDir: string,
) => QueueConformanceHarness | Promise<QueueConformanceHarness>;

const WAIT_TIMEOUT_MS = 5_000;
const WAIT_POLL_MS = 5;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleepMs(WAIT_POLL_MS);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function makeFastLimits(): Limits {
  return Object.freeze({
    ...DEFAULT_LIMITS,
    WORK_RETRY_BASE_MS: 5,
    WORK_RETRY_MAX_MS: 20,
    ON_ASK_FRESHNESS_WAIT_MS: 2_000,
  });
}

function makeNoopModelRouter(): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J, _input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      throw new ModelCallError(`No scripted model for job "${job}"`, {
        kind: 'unavailable',
        provider: 'synthetic-provider',
        model_short_name: 'synthetic-model',
        retryable: true,
      });
    },
    getActiveModel() {
      return null;
    },
    listJobAssignments() {
      return [];
    },
  };
}

function makeElevatedScope(callerId: string): ReadScope {
  return createElevatedReadScope({
    maxLevel: LEVEL_SECURE,
    callerId,
    reason: 'queue derived background work',
  });
}

function makeOnAskDescriptor(sourceId: string): SourceDescriptor {
  return {
    sourceId,
    displayName: `Synthetic ${sourceId}`,
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: false,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['source'],
    parts: [
      {
        partId: 'default',
        displayName: 'Default',
        recordKind: 'bookmark',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };
}

function buildDeps(
  harness: QueueConformanceHarness,
  dataDir: string,
  overrides: Partial<QueueDeps> & {
    readonly sortStage: SortStage;
    readonly elevatedScope: ReadScope;
  },
): QueueDeps {
  const connectors = overrides.connectors ?? [];
  return {
    store: overrides.store ?? harness.store,
    models: overrides.models ?? makeNoopModelRouter(),
    extractors: overrides.extractors ?? [],
    sortStage: overrides.sortStage,
    connectorRegistry:
      overrides.connectorRegistry ?? createConnectorRegistry(connectors.map((c) => c.descriptor)),
    credentialStore: overrides.credentialStore ?? harness.credentialStore,
    limits: overrides.limits ?? makeFastLimits(),
    elevatedScope: overrides.elevatedScope,
    dataDir: overrides.dataDir ?? dataDir,
    installBinDir: overrides.installBinDir ?? join(dataDir, 'bin'),
    connectors,
    ...(overrides.activeIndexVersion !== undefined
      ? { activeIndexVersion: overrides.activeIndexVersion }
      : {}),
    ...(overrides.nowMs !== undefined ? { nowMs: overrides.nowMs } : {}),
  };
}

async function seedPendingItem(
  store: Store,
  externalId: string,
  title: string,
  bodyText: string,
  bodyHash: string,
): Promise<{ readonly accountId: string; readonly itemId: string }> {
  const account = await store.upsertAccount({
    source: 'synthetic-source',
    part: 'default',
    external_account_id: 'acct-queue',
    display_name: 'Queue Synthetic Account',
  });
  const res = await store.upsertItem({
    account_id: account.id,
    source: 'synthetic-source',
    external_id: externalId,
    media_kind: 'text',
    title,
    body_text: bodyText,
    body_hash: bodyHash,
    saved_at: Date.UTC(2026, 0, 10),
    extract_status: 'ready',
  });
  return { accountId: account.id, itemId: res.item_id };
}

export function runQueueConformance(makeQueue: QueueConformanceFactory, label = 'Queue'): void {
  describe(`${label} conformance`, () => {
    test('D/A2: refuses an unminted elevatedScope and status() returns content-free counts', async () => {
      await withTempDir('olympus-queue-status-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const canaryBody = 'QUEUE_STATUS_NEVER_LEAK_BODY_CANARY';
          const canaryTitle = 'QUEUE_STATUS_NEVER_LEAK_TITLE_CANARY';
          await seedPendingItem(harness.store, 'ext-st-1', canaryTitle, canaryBody, 'hash-st-1');

          const noopSort: SortStage = {
            async sort() {
              return { verdicts: [], undecided: [] };
            },
          };

          // Unminted forged scope must be rejected either at creation or at start.
          const forged = { maxLevel: LEVEL_SECURE, callerId: 'forger' } as unknown as ReadScope;
          await expect(
            (async () => {
              const badQueue = harness.createQueue(
                buildDeps(harness, dir, { sortStage: noopSort, elevatedScope: forged }),
              );
              await badQueue.start();
              await badQueue.stop();
            })(),
          ).rejects.toThrow(/ReadScope|unminted/i);

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              sortStage: noopSort,
              elevatedScope: makeElevatedScope('conformance-queue-status'),
            }),
          );
          const status = await queue.status();
          const serialized = JSON.stringify(status);
          expect(serialized).not.toContain(canaryBody);
          expect(serialized).not.toContain(canaryTitle);
          expect(['idle', 'running', 'stopping', 'stopped']).toContain(status.state);
          expect(typeof status.total_pending).toBe('number');
          expect(typeof status.total_parked).toBe('number');
          expect(typeof status.in_flight_writes).toBe('number');
          expect(typeof status.active_syncs).toBe('number');
          expect(typeof status.preempted_count).toBe('number');
          expect(
            status.journal_clear_owed_since === null ||
              typeof status.journal_clear_owed_since === 'number',
          ).toBe(true);
          for (const stage of ['extract', 'screen', 'judge', 'embed'] as const) {
            expect(typeof status.stages[stage].pending).toBe('number');
            expect(typeof status.stages[stage].in_flight).toBe('number');
            expect(typeof status.stages[stage].retrying).toBe('number');
            expect(typeof status.stages[stage].parked).toBe('number');
          }
          expect(status.stages.judge.pending).toBeGreaterThanOrEqual(1);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('P12/A2: a cancelled sort is re-queued, never recorded in work_failures, and not parked', async () => {
      await withTempDir('olympus-queue-cancel-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const { itemId } = await seedPendingItem(
            harness.store,
            'ext-cancel',
            'Cancellable item',
            'Public text preempted once',
            'hash-cancel-1',
          );
          const elevatedScope = makeElevatedScope('conformance-queue-cancel');

          let sortCalls = 0;
          const sortStage: SortStage = {
            async sort(items) {
              sortCalls += 1;
              if (sortCalls === 1) {
                throw new ModelCallError('preempted by interactive ask', {
                  kind: 'cancelled',
                  provider: 'synthetic-provider',
                  model_short_name: 'synthetic-sort',
                  retryable: true,
                });
              }
              return {
                verdicts: items.map((item) => ({
                  item_id: item.item_id,
                  judged_hash: item.body_hash,
                  level: LEVEL_PRIVATE,
                  judge_version: 'conformance-v1',
                  model: 'synthetic-sort',
                  reason: 'benign after re-queue',
                })),
                undecided: [],
              };
            },
          };

          const queue = harness.createQueue(buildDeps(harness, dir, { sortStage, elevatedScope }));
          await queue.start();
          try {
            await waitUntil(async () => {
              const current = await harness.store.getItem(elevatedScope, itemId);
              return current?.tier === LEVEL_PRIVATE && current.tier_source === 'judge';
            }, 'cancelled item re-queued and settled Private');
          } finally {
            await queue.stop();
          }

          expect(sortCalls).toBeGreaterThanOrEqual(2);
          const failures = await harness.store.listWorkFailures({ stage: 'judge' });
          expect(failures.some((f) => f.item_id === itemId)).toBe(false);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('A.2/A2: a verdict for an item changed since it was read is not applied', async () => {
      await withTempDir('olympus-queue-stale-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const { accountId, itemId } = await seedPendingItem(
            harness.store,
            'ext-race',
            'Mutable item',
            'Version 1 public text',
            'hash-v1',
          );
          const elevatedScope = makeElevatedScope('conformance-queue-stale');

          let staleSortRan = false;
          let staleVerdictAttempted = false;
          let staleVerdictApplied = false;
          let freshSortRan = false;

          const observedStore: Store = new Proxy(
            { ...harness.store },
            {
              get(target, prop, receiver) {
                if (prop === 'recordJudgeVerdict') {
                  return async (input: RecordJudgeVerdictInput) => {
                    const res = await target.recordJudgeVerdict(input);
                    if (input.item_id === itemId && input.judged_hash === 'hash-v1') {
                      staleVerdictAttempted = true;
                      staleVerdictApplied = res.applied;
                    }
                    return res;
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            },
          );

          const sortStage: SortStage = {
            async sort(items) {
              const out = [];
              for (const item of items) {
                if (item.item_id === itemId && item.body_hash === 'hash-v1') {
                  // Mutate the item after the queue read hash-v1 and before returning a Private verdict for hash-v1.
                  await harness.store.upsertItem({
                    account_id: accountId,
                    source: 'synthetic-source',
                    external_id: 'ext-race',
                    media_kind: 'text',
                    title: 'Mutable item',
                    body_text: 'Version 2 sensitive edit',
                    body_hash: 'hash-v2',
                    saved_at: Date.UTC(2026, 0, 10),
                    extract_status: 'ready',
                  });
                  staleSortRan = true;
                  out.push({
                    item_id: item.item_id,
                    judged_hash: 'hash-v1',
                    level: LEVEL_PRIVATE,
                    judge_version: 'conformance-v1',
                    model: 'synthetic-sort',
                    reason: 'stale verdict for v1',
                  });
                } else {
                  if (item.item_id === itemId && item.body_hash === 'hash-v2') {
                    freshSortRan = true;
                  }
                  out.push({
                    item_id: item.item_id,
                    judged_hash: item.body_hash,
                    level: LEVEL_SECURE,
                    judge_version: 'conformance-v1',
                    model: 'synthetic-sort',
                    reason: 'v2 stays Secure',
                  });
                }
              }
              return { verdicts: out, undecided: [] };
            },
          };

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              store: observedStore,
              sortStage,
              elevatedScope,
            }),
          );
          await queue.start();
          try {
            await waitUntil(
              () => staleSortRan && (staleVerdictAttempted || freshSortRan),
              'stale verdict rejected or bypassed after concurrent edit',
            );
          } finally {
            await queue.stop();
          }

          expect(staleSortRan).toBe(true);
          expect(staleVerdictApplied).toBe(false);
          const after = await harness.store.getItem(elevatedScope, itemId);
          expect(after?.body_hash).toBe('hash-v2');
          expect(after?.tier).toBe(LEVEL_SECURE);
          expect(after?.judged_hash).not.toBe('hash-v1');
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('R9/A2: an item that keeps failing parks in work_failures at WORK_MAX_ATTEMPTS', async () => {
      await withTempDir('olympus-queue-park-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const { itemId } = await seedPendingItem(
            harness.store,
            'ext-fail',
            'Always failing item',
            'Triggers persistent sort failure',
            'hash-fail-1',
          );
          const elevatedScope = makeElevatedScope('conformance-queue-park');
          let clockMs = Date.UTC(2026, 0, 10);

          // Advance virtual clock past backoff right after each failure so all attempts run promptly on a real Store.
          const clockedStore: Store = new Proxy(
            { ...harness.store },
            {
              get(target, prop, receiver) {
                if (prop === 'recordWorkFailure') {
                  return async (input: RecordWorkFailureInput) => {
                    const res = await target.recordWorkFailure(input);
                    if (!res.parked && res.next_attempt_at >= clockMs) {
                      clockMs = res.next_attempt_at + 1;
                    }
                    return res;
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            },
          );

          let sortAttempts = 0;
          const sortStage: SortStage = {
            async sort() {
              sortAttempts += 1;
              throw new ModelCallError('persistent provider failure', {
                kind: 'provider_error',
                provider: 'synthetic-provider',
                model_short_name: 'synthetic-sort',
                retryable: true,
              });
            },
          };

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              store: clockedStore,
              sortStage,
              elevatedScope,
              nowMs: () => clockMs,
            }),
          );
          await queue.start();
          try {
            await waitUntil(async () => {
              const parked = await harness.store.listWorkFailures({ stage: 'judge', parked: true });
              return parked.some((f) => f.item_id === itemId);
            }, `item parked at WORK_MAX_ATTEMPTS (${DEFAULT_LIMITS.WORK_MAX_ATTEMPTS})`);

            // Give the loop an extra beat to prove the parked item is never retried forever.
            await sleepMs(40);
          } finally {
            await queue.stop();
          }

          const parkedRows = await harness.store.listWorkFailures({ stage: 'judge', parked: true });
          const parkedRow = parkedRows.find((f) => f.item_id === itemId);
          expect(parkedRow).toBeDefined();
          expect(parkedRow?.parked).toBe(true);
          expect(parkedRow?.attempts).toBe(DEFAULT_LIMITS.WORK_MAX_ATTEMPTS);
          expect(sortAttempts).toBe(DEFAULT_LIMITS.WORK_MAX_ATTEMPTS);

          const status = await queue.status();
          expect(status.total_parked).toBeGreaterThanOrEqual(1);
          expect(status.stages.judge.parked).toBeGreaterThanOrEqual(1);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('P21/A2: stop() resolves only after an in-flight write has settled', async () => {
      await withTempDir('olympus-queue-stop-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const { itemId } = await seedPendingItem(
            harness.store,
            'ext-stop',
            'In-flight write item',
            'Must settle before stop resolves',
            'hash-stop-1',
          );
          const elevatedScope = makeElevatedScope('conformance-queue-stop');

          let markWriteEntered!: () => void;
          const writeEntered = new Promise<void>((resolve) => {
            markWriteEntered = resolve;
          });
          let releaseWrite!: () => void;
          const writeGate = new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
          let writeSettled = false;

          const gatedStore: Store = new Proxy(
            { ...harness.store },
            {
              get(target, prop, receiver) {
                if (prop === 'recordJudgeVerdict') {
                  return async (input: RecordJudgeVerdictInput) => {
                    if (input.item_id === itemId) {
                      markWriteEntered();
                      await writeGate;
                    }
                    const res = await target.recordJudgeVerdict(input);
                    if (input.item_id === itemId) {
                      writeSettled = true;
                    }
                    return res;
                  };
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            },
          );

          const sortStage: SortStage = {
            async sort(items) {
              return {
                verdicts: items.map((item) => ({
                  item_id: item.item_id,
                  judged_hash: item.body_hash,
                  level: LEVEL_PRIVATE,
                  judge_version: 'conformance-v1',
                  model: 'synthetic-sort',
                  reason: 'benign',
                })),
                undecided: [],
              };
            },
          };

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              store: gatedStore,
              sortStage,
              elevatedScope,
            }),
          );
          await queue.start();

          let stopPromise: Promise<void> | null = null;
          let stopResolved = false;
          try {
            await Promise.race([
              writeEntered,
              sleepMs(WAIT_TIMEOUT_MS).then(() => {
                throw new Error('Timed out waiting for queue to enter recordJudgeVerdict');
              }),
            ]);

            stopPromise = queue.stop().then(() => {
              stopResolved = true;
            });

            await sleepMs(30);
            expect(writeSettled).toBe(false);
            expect(stopResolved).toBe(false);
          } finally {
            releaseWrite();
          }

          await stopPromise;
          expect(writeSettled).toBe(true);
          expect(stopResolved).toBe(true);

          const after = await harness.store.getItem(elevatedScope, itemId);
          expect(after?.tier).toBe(LEVEL_PRIVATE);
          expect(after?.tier_source).toBe('judge');
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('P14/A2-fix: requestFreshness reports closed error codes, never leaks provider text, and never throws for one source failure', async () => {
      await withTempDir('olympus-queue-fresh-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const okSourceId = 'synthetic-fresh-ok';
          const failSourceId = 'synthetic-fresh-fail';
          const authSourceId = 'synthetic-fresh-auth';
          const noConnSourceId = 'synthetic-fresh-missing';
          const rawErrCanary = 'PROVIDER_RAW_ERROR_CANARY_NEVER_LEAK';
          const rawAuthCanary = 'PROVIDER_AUTH_DETAIL_CANARY_NEVER_LEAK';
          const validErrorCodes: readonly SourceFreshnessErrorCode[] = [
            'auth_expired',
            'rate_limited',
            'transient',
            'item_bad',
            'no_connector',
          ];

          const okConnector: Connector = {
            descriptor: makeOnAskDescriptor(okSourceId),
            async sync(ctx: ConnectorContext) {
              const emitted = await ctx.emit({
                items: [
                  {
                    part: 'default',
                    external_id: 'fresh-ext-1',
                    media_kind: 'bookmark',
                    title: 'Fresh bookmark',
                    body_text: 'Synced during requestFreshness',
                    saved_at: ctx.nowMs(),
                  },
                ],
                cursor: { page: 1 },
                done: true,
              });
              return { outcome: 'ok', items_emitted: emitted.accepted };
            },
          };

          const failConnector: Connector = {
            descriptor: makeOnAskDescriptor(failSourceId),
            async sync() {
              throw new Error(`${rawErrCanary} simulated upstream failure`);
            },
          };

          const authConnector: Connector = {
            descriptor: makeOnAskDescriptor(authSourceId),
            async sync() {
              return {
                outcome: 'auth_expired',
                items_emitted: 0,
                message: `${rawAuthCanary} oauth token revoked`,
              };
            },
          };

          await harness.store.upsertAccount({
            source: okSourceId,
            part: 'default',
            external_account_id: 'acct-ok',
            display_name: 'Healthy Source',
          });
          await harness.store.upsertAccount({
            source: failSourceId,
            part: 'default',
            external_account_id: 'acct-fail',
            display_name: 'Failing Source',
          });
          await harness.store.upsertAccount({
            source: authSourceId,
            part: 'default',
            external_account_id: 'acct-auth',
            display_name: 'Expired Auth Source',
          });
          await harness.store.upsertAccount({
            source: noConnSourceId,
            part: 'default',
            external_account_id: 'acct-missing',
            display_name: 'Unwired Source',
          });

          const noopSort: SortStage = {
            async sort() {
              return { verdicts: [], undecided: [] };
            },
          };

          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              sortStage: noopSort,
              elevatedScope: makeElevatedScope('conformance-queue-fresh'),
              connectors: [okConnector, failConnector, authConnector],
              connectorRegistry: createConnectorRegistry([
                okConnector.descriptor,
                failConnector.descriptor,
                authConnector.descriptor,
                makeOnAskDescriptor(noConnSourceId),
              ]),
            }),
          );

          const report = await queue.requestFreshness(undefined, { force: true });
          const serialized = JSON.stringify(report);
          expect(serialized).not.toContain(rawErrCanary);
          expect(serialized).not.toContain(rawAuthCanary);
          expect(report.all_fresh).toBe(false);

          const okEntry = report.sources.find((s) => s.source === okSourceId);
          expect(okEntry).toBeDefined();
          expect(okEntry?.outcome).toBe('synced');
          expect(okEntry?.items_emitted).toBeGreaterThanOrEqual(1);

          const failEntry = report.sources.find((s) => s.source === failSourceId);
          expect(failEntry).toBeDefined();
          expect(failEntry?.outcome).toBe('failed');
          expect(failEntry?.error).toBeDefined();
          expect(validErrorCodes).toContain(failEntry!.error!);

          const authEntry = report.sources.find((s) => s.source === authSourceId);
          expect(authEntry).toBeDefined();
          expect(authEntry?.outcome).toBe('failed');
          expect(authEntry?.error).toBe('auth_expired');

          const noConnEntry = report.sources.find((s) => s.source === noConnSourceId);
          expect(noConnEntry).toBeDefined();
          expect(noConnEntry?.outcome).toBe('failed');
          expect(noConnEntry?.error).toBe('no_connector');
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    test('A6: no side doors — exposes only frozen Queue methods and no db, vector index, or extra function handles', async () => {
      await withTempDir('olympus-queue-no-side-doors-', async (dir) => {
        const harness = await makeQueue(dir);
        try {
          const noopSort: SortStage = {
            async sort() {
              return { verdicts: [], undecided: [] };
            },
          };
          const queue = harness.createQueue(
            buildDeps(harness, dir, {
              sortStage: noopSort,
              elevatedScope: makeElevatedScope('conformance-queue-no-side-doors'),
            }),
          );
          assertNoSideDoors(queue, QUEUE_CONTRACT_METHODS, label);
          const status = await queue.status();
          expect(['idle', 'running', 'stopping', 'stopped']).toContain(status.state);
        } finally {
          await harness.cleanup?.();
        }
      });
    });

    registerQueueStageConformance({
      makeQueue,
      buildDeps,
      makeElevatedScope,
      seedPendingItem,
      waitUntil,
      sleepMs,
    });
    registerQueueSpendConformance({ makeQueue, buildDeps, makeElevatedScope, makeOnAskDescriptor });
    registerQueuePendingConnectorConformance({
      makeQueue,
      buildDeps,
      makeElevatedScope,
      makeOnAskDescriptor,
    });
    registerQueueWithConnectorConformance({ makeQueue, buildDeps, makeElevatedScope, sleepMs });
  });
}
