import { expect, test } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  item,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';

test('a write failure during emit leaves the committed cursor available to the next sync', async () => {
  await withStore(async (store) => {
    const checkpoint = { page: 7 };
    const account = await addAccount(store, checkpoint);
    let failWrite = true;
    let failedWrites = 0;
    const wrapped = {
      ...store,
      async upsertItem(input: Parameters<typeof store.upsertItem>[0]) {
        if (failWrite && input.external_id === 'next-record') {
          failedWrites += 1;
          throw new Error('injected item write failure');
        }
        return store.upsertItem(input);
      },
    };
    const seen: unknown[] = [];
    const connector = scriptedConnector(async (ctx) => {
      seen.push(await ctx.getCursor());
      const { accepted } = await ctx.emit({
        items: [item('next-record')],
        cursor: { page: 8 },
      });
      return { outcome: 'ok', items_emitted: accepted };
    });
    const queue = createQueue(queueDeps(wrapped, [connector]));
    try {
      await queue.requestFreshness({ source }, { force: true });
      expect(failedWrites).toBe(1);
      expect(JSON.parse((await store.getAccount(account.id))!.cursor_json)).toEqual(checkpoint);
      expect(await storedItems(store)).toEqual([]);

      failWrite = false;
      const report = await queue.requestFreshness({ source }, { force: true });
      expect(report.sources[0]?.items_emitted).toBe(1);
      expect(seen).toEqual([checkpoint, checkpoint]);
      expect(JSON.parse((await store.getAccount(account.id))!.cursor_json)).toEqual({ page: 8 });
      expect((await storedItems(store)).map((row) => row.external_id)).toEqual(['next-record']);
    } finally {
      await queue.stop();
    }
  });
});
