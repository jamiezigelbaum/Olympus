import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, test } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  part,
  queueDeps,
  scriptedConnector,
  signal,
  source,
  until,
  withStore,
} from './fixture.ts';

test('withConnector waits only for its own account and releases it after a callback throws', async () => {
  await withStore(async (store, dataDir) => {
    const a = await addAccount(store);
    const b = await store.upsertAccount({
      source,
      part,
      external_account_id: 'second-account',
      display_name: 'Second fixture account',
    });
    const release = signal();
    const events: string[] = [];
    const connector = scriptedConnector(async (ctx) => {
      expect(ctx.accountId).toBe(a.id);
      if (events.length === 0) {
        events.push('A sync entered');
        await release.promise;
        events.push('A sync exited');
      } else {
        events.push('A synced again');
      }
      return { outcome: 'ok', items_emitted: 0 };
    });
    const queue = createQueue({
      ...queueDeps(store, [connector]),
      dataDir,
      installBinDir: join(dataDir, 'bin'),
    });
    const syncA = () => queue.requestFreshness({ account_id: a.id }, { force: true });
    const first = syncA();
    try {
      await until(() => events.includes('A sync entered'), 'A to enter sync');
      const callbackError = new Error('fixture callback failure');
      const callbackA = queue
        .withConnector(a.id, async (_connector, ctx) => {
          expect(ctx.accountId).toBe(a.id);
          events.push('A callback');
          throw callbackError;
        })
        .catch((error: unknown) => error);
      const callbackB = queue.withConnector(b.id, async (_connector, ctx) => {
        expect(ctx.accountId).toBe(b.id);
        events.push('B callback');
        return 'B completed';
      });
      // Attach cleanup handlers before checking the ordering, even on a broken implementation.
      void callbackB.catch(() => undefined);
      await until(() => events.includes('B callback'), 'B callback while A is held');
      expect(await callbackB).toBe('B completed');
      await setImmediate();
      expect(events).toEqual(['A sync entered', 'B callback']);

      release.resolve();
      expect((await first).sources[0]?.outcome).toBe('synced');
      expect(await callbackA).toBe(callbackError);
      expect((await syncA()).sources[0]?.outcome).toBe('synced');
      expect(events).toEqual([
        'A sync entered',
        'B callback',
        'A sync exited',
        'A callback',
        'A synced again',
      ]);
    } finally {
      release.resolve();
      await first;
      await queue.stop();
    }
  });
});
