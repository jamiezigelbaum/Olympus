// Additional Queue conformance cases for undecided sort items and Store.rescreenItem (L0 Amendment 2 fixes).
// Split from conformance/queue.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { QueueDeps } from '../src/contracts/queue.ts';
import type { SortStage, SortStageUndecided, SortStageVerdict } from '../src/contracts/sort-stage.ts';
import type {
  NextPendingWorkOptions,
  RecordJudgeVerdictInput,
  RecordWorkFailureInput,
  Store,
} from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type ReadScope,
  type WorkStage,
} from '../src/types.ts';
import type { QueueConformanceFactory, QueueConformanceHarness } from './queue.ts';

export interface QueueStageHelpers {
  readonly makeQueue: QueueConformanceFactory;
  readonly buildDeps: (
    harness: QueueConformanceHarness,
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
  readonly waitUntil: (
    predicate: () => boolean | Promise<boolean>,
    label: string,
  ) => Promise<void>;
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

        const observedStore: Store = new Proxy(harness.store, {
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
        });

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
          buildDeps(harness, {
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

        const observedStore: Store = new Proxy(harness.store, {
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
        });

        const noopSort: SortStage = {
          async sort() {
            return { verdicts: [], undecided: [] };
          },
        };

        const queue = harness.createQueue(
          buildDeps(harness, {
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
}
