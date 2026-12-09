import { setImmediate } from 'node:timers/promises';
import { expect, test } from '../../../../testkit.ts';
import type { SourcePartDescriptor } from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  queueDeps,
  queueRoots,
  scriptedConnector,
  withStore,
} from './fixture.ts';

const modes: readonly SourcePartDescriptor['freshness'][] = [
  { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
  { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
];

for (const freshness of modes) {
  test(`A43: ${freshness.mode} queues its first scheduled sync on account creation`, async () => {
    await withStore(async (store, dir) => {
      const account = await addAccount(store);
      const synced: string[] = [];
      const connector = scriptedConnector(
        async (ctx) => {
          synced.push(ctx.accountId);
          return { outcome: 'ok', items_emitted: 0 };
        },
        { ...descriptor, parts: [{ ...descriptor.parts[0]!, freshness }] },
      );
      const queue = createQueue({
        ...queueDeps(store, [connector]),
        ...queueRoots(dir),
        nowMs: () => account.created_at,
      });
      try {
        await queue.start();
        await setImmediate();
        expect(synced).toEqual([account.id]);
      } finally {
        await queue.stop();
      }
    });
  });
}
