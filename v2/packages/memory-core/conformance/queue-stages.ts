// Additional Queue conformance cases for undecided sort items and Store.rescreenItem (L0 Amendment 2 fixes).
// Split from conformance/queue.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { QueueDeps } from '../src/contracts/queue.ts';
import type {
  SortStage,
  SortStageUndecided,
  SortStageVerdict,
} from '../src/contracts/sort-stage.ts';
import type {
  NextPendingWorkOptions,
  RecordJudgeVerdictInput,
  RecordWorkFailureInput,
  Store,
} from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE, type ReadScope, type WorkStage } from '../src/types.ts';
import type { QueueConformanceFactory, QueueConformanceHarness } from './queue.ts';

export interface QueueStageHelpers {
  readonly makeQueue: QueueConformanceFactory;
  readonly buildDeps: (
    harness: QueueConformanceHarness,
    dataDir: string,
    overrides: Partial<QueueDeps> & {
      readonly sortStage: SortStage;
      readonly elevatedScope: ReadScope;
    },
  ) => QueueDeps;
  readonly makeElevatedScope: (callerId: string) => ReadScope;
  readonly seedPendingItem: (
    store: Store,
    externalId: string,
    title: string,
    bodyText: string,
    bodyHash: string,
  ) => Promise<{ readonly accountId: string; readonly itemId: string }>;
  readonly waitUntil: (predicate: () => boolean | Promise<boolean>, label: string) => Promise<void>;
  readonly sleepMs: (ms: number) => Promise<void>;
}

export function registerQueueStageConformance(helpers: QueueStageHelpers): void {
  const { makeQueue, buildDeps, makeElevatedScope, seedPendingItem, waitUntil, sleepMs } = helpers;

  test('A2-fix: undecided sort item records failed attempt and writes no verdict; decided uncertain verdict is written', async () => {
    await withTempDir('olympus-queue-undecided-', async (dir) => {
      const harness = await makeQueue(dir);
      try {
        const { itemId: undecidedId } = await seedPendingItem(
          harness.store,
          'ext-undecided',
          'Undecided item',
          'Model returned malformed output for this item',
          'hash-undecided-1',
        );
        const { itemId: uncertainId } = await seedPendingItem(
          harness.store,
          'ext-uncertain',
          'Uncertain item',
          'Model explicitly answered cannot tell for this item',
          'hash-uncertain-1',
        );
        const elevatedScope = makeElevatedScope('conformance-queue-undecided');
        let clockMs = Date.UTC(2026, 0, 11);
        const verdictAttemptedIds: string[] = [];

        const observedStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'recordJudgeVerdict') {
                return async (input: RecordJudgeVerdictInput) => {
                  verdictAttemptedIds.push(input.item_id);
                  return target.recordJudgeVerdict(input);
                };
              }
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

        const sortStage: SortStage = {
          async sort(items) {
            const verdicts: SortStageVerdict[] = [];
            const undecided: SortStageUndecided[] = [];
            for (const item of items) {
              if (item.item_id === undecidedId) {
                undecided.push({
                  item_id: item.item_id,
                  judged_hash: item.body_hash,
                  kind: 'bad_output',
                });
              } else {
                verdicts.push({
                  item_id: item.item_id,
                  judged_hash: item.body_hash,
                  level: LEVEL_SECURE,
                  judge_version: 'conformance-v1',
                  model: 'synthetic-sort',
                  reason: 'cannot tell',
                  uncertain: true,
                });
              }
            }
            return { verdicts, undecided };
          },
        };

        const queue = harness.createQueue(
          buildDeps(harness, dir, {
            store: observedStore,
            sortStage,
            elevatedScope,
            nowMs: () => clockMs,
          }),
        );
        await queue.start();
        try {
          await waitUntil(async () => {
            const uncertainItem = await harness.store.getItem(elevatedScope, uncertainId);
            const parked = await harness.store.listWorkFailures({ stage: 'judge', parked: true });
            return (
              uncertainItem?.tier_source === 'judge' &&
              parked.some((f) => f.item_id === undecidedId)
            );
          }, 'uncertain item settled and undecided item parked');
          await sleepMs(30);
        } finally {
          await queue.stop();
        }

        // Undecided item: never written via recordJudgeVerdict, stays pending (Secure), parked at WORK_MAX_ATTEMPTS.
        expect(verdictAttemptedIds.includes(undecidedId)).toBe(false);
        const undecidedAfter = await harness.store.getItem(elevatedScope, undecidedId);
        expect(undecidedAfter?.tier).toBe(LEVEL_SECURE);
        expect(undecidedAfter?.tier_source).toBe('pending');
        expect(undecidedAfter?.judged_hash).toBeNull();

        const parkedRows = await harness.store.listWorkFailures({ stage: 'judge', parked: true });
        const parkedRow = parkedRows.find((f) => f.item_id === undecidedId);
        expect(parkedRow).toBeDefined();
        expect(parkedRow?.attempts).toBe(DEFAULT_LIMITS.WORK_MAX_ATTEMPTS);

        const status = await queue.status();
        expect(status.total_parked).toBeGreaterThanOrEqual(1);
        expect(status.stages.judge.parked).toBeGreaterThanOrEqual(1);

        // Model-decided "cannot tell" item: written via recordJudgeVerdict at Secure.
        expect(verdictAttemptedIds.includes(uncertainId)).toBe(true);
        const uncertainAfter = await harness.store.getItem(elevatedScope, uncertainId);
        expect(uncertainAfter?.tier).toBe(LEVEL_SECURE);
        expect(uncertainAfter?.tier_source).toBe('judge');
        expect(uncertainAfter?.judged_hash).toBe('hash-uncertain-1');
      } finally {
        await harness.cleanup?.();
      }
    });
  });

  test('A2-fix: screen stage delegates to Store.rescreenItem(item_id) rather than screening in Queue', async () => {
    await withTempDir('olympus-queue-rescreen-', async (dir) => {
      const harness = await makeQueue(dir);
      try {
        const { accountId, itemId } = await seedPendingItem(
          harness.store,
          'ext-screen-stage',
          'Rescreen candidate',
          'Stored text awaiting rescreen after rules update',
          'hash-screen-1',
        );
        await harness.store.recordJudgeVerdict({
          item_id: itemId,
          judged_hash: 'hash-screen-1',
          level: LEVEL_PRIVATE,
          judge_version: 'conformance-v1',
          model: 'synthetic-sort',
        });

        const elevatedScope = makeElevatedScope('conformance-queue-rescreen');
        const rescreenedIds: string[] = [];

        const observedStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'nextPendingWork') {
                return async (stage: WorkStage, options: NextPendingWorkOptions) => {
                  if (stage === 'screen' && !rescreenedIds.includes(itemId)) {
                    return [
                      {
                        item_id: itemId,
                        account_id: accountId,
                        source: 'synthetic-source',
                        media_kind: 'text' as const,
                        body_hash: 'hash-screen-1',
                        authored_at: null,
                        saved_at: Date.UTC(2026, 0, 10),
                        priority: false,
                      },
                    ];
                  }
                  return target.nextPendingWork(stage, options);
                };
              }
              if (prop === 'rescreenItem') {
                return async (targetItemId: string) => {
                  rescreenedIds.push(targetItemId);
                  return target.rescreenItem(targetItemId);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          },
        );

        const noopSort: SortStage = {
          async sort() {
            return { verdicts: [], undecided: [] };
          },
        };

        const queue = harness.createQueue(
          buildDeps(harness, dir, {
            store: observedStore,
            sortStage: noopSort,
            elevatedScope,
          }),
        );
        await queue.start();
        try {
          await waitUntil(
            () => rescreenedIds.includes(itemId),
            'queue called Store.rescreenItem for pending screen work',
          );
        } finally {
          await queue.stop();
        }

        expect(rescreenedIds).toContain(itemId);
      } finally {
        await harness.cleanup?.();
      }
    });
  });

  test('A16: idle cycle calls Store.settleJournal(), status() carries its last answer, and it is not called while work is in flight', async () => {
    await withTempDir('olympus-queue-journal-', async (dir) => {
      const harness = await makeQueue(dir);
      try {
        const elevatedScope = makeElevatedScope('conformance-queue-journal');
        const owedSince = Date.UTC(2026, 11, 9, 0, 15, 0);
        const noopSort: SortStage = {
          async sort() {
            return { verdicts: [], undecided: [] };
          },
        };

        // 1. Store answering a timestamp: status().journal_clear_owed_since carries it after one idle cycle.
        let owedCalls = 0;
        const owedStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'settleJournal') {
                return async () => {
                  owedCalls += 1;
                  return { clear_owed_since: owedSince };
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          },
        );
        const queueOwed = harness.createQueue(
          buildDeps(harness, dir, {
            store: owedStore,
            sortStage: noopSort,
            elevatedScope,
          }),
        );
        await queueOwed.start();
        try {
          await waitUntil(async () => {
            if (owedCalls < 1) return false;
            return (await queueOwed.status()).journal_clear_owed_since === owedSince;
          }, 'idle cycle called settleJournal() and updated status().journal_clear_owed_since');
        } finally {
          await queueOwed.stop();
        }
        expect((await queueOwed.status()).journal_clear_owed_since).toBe(owedSince);

        // 2. Store answering null: status().journal_clear_owed_since is null after one idle cycle.
        let nullCalls = 0;
        const nullStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'settleJournal') {
                return async () => {
                  nullCalls += 1;
                  return { clear_owed_since: null };
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          },
        );
        const queueNull = harness.createQueue(
          buildDeps(harness, dir, {
            store: nullStore,
            sortStage: noopSort,
            elevatedScope,
          }),
        );
        await queueNull.start();
        try {
          await waitUntil(
            () => nullCalls >= 1,
            'idle cycle called settleJournal() when clear_owed_since is null',
          );
          expect((await queueNull.status()).journal_clear_owed_since).toBeNull();
        } finally {
          await queueNull.stop();
        }

        // 3. settleJournal() is not called while work is in flight, and runs once idle.
        const account = await harness.store.upsertAccount({
          source: 'synthetic-source',
          part: 'default',
          external_account_id: 'acct-queue-journal',
          display_name: 'Queue Journal Account',
        });
        const itemBody = 'Item pending judge while settleJournal must wait for idle';
        const seeded = await harness.store.upsertItem({
          account_id: account.id,
          source: 'synthetic-source',
          external_id: 'ext-queue-journal-work',
          media_kind: 'text',
          title: 'Journal work item',
          body_text: itemBody,
          body_hash: 'hash-journal-work-1',
          saved_at: Date.UTC(2026, 11, 9, 0, 16),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: itemBody.length,
              text: itemBody,
              text_hash: 'ch-journal-work-1',
              embedding: new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
              embedding_model: 'synthetic-embed',
              embedding_dim: 4,
              index_version: 'v1',
            },
          ],
        });
        const workItemId = seeded.item_id;

        let workInFlight = false;
        let calledWhileInFlight = false;
        let workSettleCalls = 0;

        let markSortEntered!: () => void;
        const sortEntered = new Promise<void>((resolve) => {
          markSortEntered = resolve;
        });
        let releaseSort!: () => void;
        const sortGate = new Promise<void>((resolve) => {
          releaseSort = resolve;
        });
        let markWriteEntered!: () => void;
        const writeEntered = new Promise<void>((resolve) => {
          markWriteEntered = resolve;
        });
        let releaseWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });

        const gatedStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'settleJournal') {
                return async () => {
                  workSettleCalls += 1;
                  if (workInFlight) calledWhileInFlight = true;
                  return { clear_owed_since: null };
                };
              }
              if (prop === 'recordJudgeVerdict') {
                return async (input: RecordJudgeVerdictInput) => {
                  if (input.item_id === workItemId) {
                    markWriteEntered();
                    await writeGate;
                  }
                  try {
                    return await target.recordJudgeVerdict(input);
                  } finally {
                    if (input.item_id === workItemId) {
                      workInFlight = false;
                    }
                  }
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          },
        );

        const gatedSort: SortStage = {
          async sort(items) {
            workInFlight = true;
            markSortEntered();
            await sortGate;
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

        const queueWork = harness.createQueue(
          buildDeps(harness, dir, {
            store: gatedStore,
            sortStage: gatedSort,
            elevatedScope,
            activeIndexVersion: 'v1',
          }),
        );
        await queueWork.start();
        try {
          await waitUntil(() => workInFlight, 'queue started sort work');
          await sortEntered;
          await sleepMs(50);
          expect(workSettleCalls).toBe(0);
          expect(calledWhileInFlight).toBe(false);
          releaseSort();

          await writeEntered;
          await sleepMs(50);
          expect(workSettleCalls).toBe(0);
          expect(calledWhileInFlight).toBe(false);
          releaseWrite();

          await waitUntil(async () => {
            const item = await harness.store.getItem(elevatedScope, workItemId);
            return (
              item?.tier === LEVEL_PRIVATE && item.tier_source === 'judge' && workSettleCalls >= 1
            );
          }, 'work finished and subsequent idle cycle called settleJournal()');
        } finally {
          releaseSort();
          releaseWrite();
          await queueWork.stop();
        }

        expect(calledWhileInFlight).toBe(false);
        expect(workSettleCalls).toBeGreaterThanOrEqual(1);
        expect((await queueWork.status()).journal_clear_owed_since).toBeNull();
      } finally {
        await harness.cleanup?.();
      }
    });
  });

  test('A25/A: start() sets the store active index version when it differs and leaves it when equal', async () => {
    await withTempDir('olympus-queue-a25-index-ver-', async (dir) => {
      const harness = await makeQueue(dir);
      try {
        const elevatedScope = makeElevatedScope('conformance-queue-a25-index-ver');
        const noopSort: SortStage = {
          async sort() {
            return { verdicts: [], undecided: [] };
          },
        };

        const setCalls: string[] = [];
        let passedVersionToNextPending = false;
        const observedStore: Store = new Proxy(
          { ...harness.store },
          {
            get(target, prop, receiver) {
              if (prop === 'setActiveIndexVersion') {
                return async (version: string) => {
                  setCalls.push(version);
                  return target.setActiveIndexVersion(version);
                };
              }
              if (prop === 'nextPendingWork') {
                return async (stage: WorkStage, options: NextPendingWorkOptions) => {
                  if ('active_index_version' in options) {
                    passedVersionToNextPending = true;
                  }
                  return target.nextPendingWork(stage, options);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          },
        );

        // 1. Store starts with null: start() with 'v1' sets it to 'v1'.
        expect(await harness.store.getActiveIndexVersion()).toBeNull();
        const q1 = harness.createQueue(
          buildDeps(harness, dir, {
            store: observedStore,
            sortStage: noopSort,
            elevatedScope,
            activeIndexVersion: 'v1',
          }),
        );
        await q1.start();
        await q1.stop();
        expect(setCalls).toEqual(['v1']);
        expect(await harness.store.getActiveIndexVersion()).toBe('v1');

        // 2. Store already holds 'v1': start() with 'v1' leaves it untouched (no setActiveIndexVersion call).
        setCalls.length = 0;
        const q2 = harness.createQueue(
          buildDeps(harness, dir, {
            store: observedStore,
            sortStage: noopSort,
            elevatedScope,
            activeIndexVersion: 'v1',
          }),
        );
        await q2.start();
        await q2.stop();
        expect(setCalls).toEqual([]);
        expect(await harness.store.getActiveIndexVersion()).toBe('v1');

        // 3. Store holds 'v1', queue is given 'v2': start() updates it to 'v2'.
        setCalls.length = 0;
        const q3 = harness.createQueue(
          buildDeps(harness, dir, {
            store: observedStore,
            sortStage: noopSort,
            elevatedScope,
            activeIndexVersion: 'v2',
          }),
        );
        await q3.start();
        await q3.stop();
        expect(setCalls).toEqual(['v2']);
        expect(await harness.store.getActiveIndexVersion()).toBe('v2');
        expect(passedVersionToNextPending).toBe(false);
      } finally {
        await harness.cleanup?.();
      }
    });
  });
}
