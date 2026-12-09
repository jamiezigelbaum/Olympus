import { Worker } from 'node:worker_threads';
import { expect, test } from '../../../../testkit.ts';
import type { CreateQueue, Queue } from '../../src/contracts/queue.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  elevatedScope,
  item,
  part,
  queueDeps,
  queueRoots,
  signal,
  source,
  until,
  withStore,
} from './fixture.ts';

test('a worker terminated during judge is replaced and the item is committed once', async () => {
  await withStore(async (store, dir) => {
    const account = await addAccount(store);
    const seeded = await store.upsertItem({
      ...item('interrupted-judge'),
      account_id: account.id,
      source,
      part,
    });
    const resumeFirst = signal();
    const dispatched = new Set<Worker>();
    const originalPost = Worker.prototype.postMessage;
    let firstWorker: Worker | undefined;
    let stageCalls = 0;
    const writes: string[] = [];
    const deps = queueDeps({
      ...store,
      async recordJudgeVerdict(input) {
        writes.push(input.item_id);
        return store.recordJudgeVerdict(input);
      },
    });

    Worker.prototype.postMessage = function (...args: Parameters<Worker['postMessage']>) {
      dispatched.add(this);
      return originalPost.apply(this, args);
    };
    const factory: CreateQueue = createQueue;
    let queue: Queue | undefined;
    try {
      queue = factory({
        ...deps,
        ...queueRoots(dir),
        sortStage: {
          async sort(items) {
            if (items.some(({ item_id }) => item_id === seeded.item_id)) {
              stageCalls += 1;
            }
            if (stageCalls === 1) {
              firstWorker = [...dispatched].at(-1);
              await resumeFirst.promise;
            }
            return deps.sortStage.sort(items);
          },
        },
      });
      await queue.start();
      await until(() => stageCalls === 1, 'the judge stage to hold the seeded item');
      expect(writes).toEqual([]);
      if (!firstWorker) {
        throw new Error('The active stage did not pass through a worker thread');
      }
      await firstWorker.terminate();
      await until(() => stageCalls >= 2, 'a restarted worker to retry the same item');
      resumeFirst.resolve();
      await until(async () => {
        const row = await store.getItem(elevatedScope, seeded.item_id);
        return row?.tier_source === 'judge';
      }, 'the judge verdict to commit');
      await queue.stop();
      queue = undefined;

      expect([...dispatched].some((worker) => worker !== firstWorker)).toBe(true);
      expect(stageCalls).toBe(2);
      expect(writes).toEqual([seeded.item_id]);
    } finally {
      resumeFirst.resolve();
      Worker.prototype.postMessage = originalPost;
      await queue?.stop();
    }
  });
});
