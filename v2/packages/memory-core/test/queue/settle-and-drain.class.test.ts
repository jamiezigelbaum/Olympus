import { setImmediate, setTimeout } from 'node:timers/promises';
import { expect, test } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import { observeStore } from './class-store.ts';
import {
  addAccount,
  item,
  queueDeps,
  scriptedConnector,
  signal,
  source,
  until,
  withStore,
} from './fixture.ts';

test('(b) the idle queue calls the real Store.settleJournal and publishes its result', async () => {
  await withStore(async (store) => {
    const results: Awaited<ReturnType<typeof store.settleJournal>>[] = [];
    const idleScan = signal();
    const recorded = observeStore(store, async (method, args, run) => {
      const result = await run();
      if (method === 'nextPendingWork' && args[0] === 'embed') {
        idleScan.resolve();
      }
      if (method === 'settleJournal') {
        results.push(result as Awaited<ReturnType<typeof store.settleJournal>>);
      }
      return result;
    });
    const queue = createQueue(queueDeps(recorded));
    await queue.start();
    try {
      await idleScan.promise;
      if (typeof store.settleJournal === 'function') {
        await until(() => results.length > 0, 'the queue to finish a real journal settle');
      }
      expect(results.length).toBeGreaterThan(0);
      expect((await queue.status()).journal_clear_owed_since).toBe(
        results.at(-1)!.clear_owed_since,
      );
    } finally {
      await queue.stop();
    }
  });
});

test('(d) stop drains an emit and a stage result before any further store writes', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    let inEmit = false;
    let inSort = false;
    const releaseEmit = signal();
    const releaseSort = signal();
    const writesAfterStop: string[] = [];
    let stopped = false;
    const recorded = observeStore(store, async (method, args, run) => {
      const write = /^(upsert|update|record|clear|replace|rescreen|settle)/.test(method);
      if (write) {
        if (
          method === 'upsertItem' &&
          (args[0] as { external_id: string }).external_id === 'sync-item'
        ) {
          inEmit = true;
          await releaseEmit.promise;
        }
      }
      const beganAfterStop = stopped;
      const result = await run();
      if (write && (beganAfterStop || stopped)) {
        writesAfterStop.push(method);
      }
      return result;
    });
    await store.upsertItem({
      ...item('stage-item'),
      account_id: account.id,
      source,
      extract_status: 'ready',
    });
    const connector = scriptedConnector(async (ctx) => {
      const result = await ctx.emit({ items: [item('sync-item')], cursor: { page: 1 } });
      return { outcome: 'ok', items_emitted: result.accepted };
    });
    const deps = queueDeps(recorded, [connector]);
    const queue = createQueue({
      ...deps,
      sortStage: {
        async sort(items, options) {
          inSort = true;
          await releaseSort.promise;
          return deps.sortStage.sort(items, options);
        },
      },
    });
    await queue.start();
    const sync = queue.requestFreshness({ source }, { force: true });
    let stopping: Promise<void> | undefined;
    try {
      await until(() => inEmit && inSort, 'emit and sort to enter');
      stopping = queue.stop().then(() => {
        stopped = true;
      });
      releaseSort.resolve();
      // Let a premature stop finish before unblocking the emit. The timer only releases
      // the barrier when stop is correctly waiting for the emit.
      await Promise.race([stopping, setTimeout(50)]);
      releaseEmit.resolve();
      await sync;
      await stopping;
      expect(writesAfterStop).toEqual([]);
    } finally {
      releaseEmit.resolve();
      releaseSort.resolve();
      await sync;
      await (stopping ?? queue.stop());
    }
  });
});
