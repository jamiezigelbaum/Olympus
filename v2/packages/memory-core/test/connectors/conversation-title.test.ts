import { expect, test } from '../../../../testkit.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  elevatedScope,
  item,
  queueDeps,
  scriptedConnector,
  source,
  withStore,
} from '../queue/fixture.ts';

test('an empty connector conversation title preserves the stored title', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const chat = 'fixture-chat';
    const knownTitle = 'Orchard planning';
    const connector = scriptedConnector(async (ctx) => {
      let items_emitted = 0;
      for (const [index, title] of [knownTitle, ''].entries()) {
        const { accepted } = await ctx.emit({
          conversations: [{ external_id: chat, title, kind: 'group' }],
          items: [{ ...item(`note-${index}`), conversation_external_id: chat }],
        });
        items_emitted += accepted;
      }
      return { outcome: 'ok', items_emitted };
    });
    const queue = createQueue(queueDeps(store, [connector]));
    try {
      const report = await queue.requestFreshness({ source }, { force: true });
      expect(report.sources.map(({ outcome, items_emitted }) => [outcome, items_emitted])).toEqual([
        ['synced', 2],
      ]);
      const { conversations } = await store.listConversations(elevatedScope, {
        filter: { account_id: account.id },
        limit: 2,
      });
      expect(conversations.map(({ title }) => title)).toEqual([knownTitle]);
    } finally {
      await queue.stop();
    }
  });
});
