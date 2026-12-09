import { expect, test } from '../../../../testkit.ts';
import type { NormalizedItem } from '../../src/contracts/connector.ts';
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

test('emit refuses an orphan and can accept it after the parent arrives', async () => {
  await withStore(async (store) => {
    await addAccount(store);
    const parent = item('parent');
    const child = { ...item('child'), parent_external_id: parent.external_id };
    let next: NormalizedItem = child;
    const connector = scriptedConnector(async (ctx) => {
      const { accepted } = await ctx.emit({ items: [next] });
      return { outcome: 'ok', items_emitted: accepted };
    });
    const queue = createQueue(queueDeps(store, [connector]));
    try {
      const orphan = await queue.requestFreshness({ source }, { force: true });
      expect(orphan.sources).toHaveLength(1);
      expect(orphan.sources[0]?.items_emitted).toBe(0);
      expect(await storedItems(store)).toEqual([]);

      next = parent;
      await queue.requestFreshness({ source }, { force: true });
      next = child;
      const retried = await queue.requestFreshness({ source }, { force: true });
      expect(retried.sources[0]?.items_emitted).toBe(1);
      const rows = await storedItems(store);
      expect(rows).toHaveLength(2);
      const storedParent = rows.find((row) => row.external_id === parent.external_id);
      const storedChild = rows.find((row) => row.external_id === child.external_id);
      expect(storedParent).toBeDefined();
      expect(storedChild?.parent_item_id).toBe(storedParent?.id);
    } finally {
      await queue.stop();
    }
  });
});
