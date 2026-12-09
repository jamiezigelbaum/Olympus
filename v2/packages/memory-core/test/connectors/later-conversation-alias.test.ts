import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import { observeStore } from '../queue/class-store.ts';
import {
  addAccount,
  item,
  limits,
  part,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

test('a later batch resolves a joined conversation alias through the store', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const envelope = { account_id: account.id, source, part };
    const calls: { method: string; args: readonly unknown[] }[] = [];
    const recorded = observeStore(store, (method, args, run) => {
      if (method === 'findConversation' || method === 'listConversations') {
        calls.push({ method, args });
      }
      return run();
    });
    const { ingest } = createIngestHandler({ store: recorded, limits });
    const first = await ingest(
      envelope,
      {
        conversations: [
          {
            external_id: 'trail',
            alias_external_ids: ['trail-alias'],
            kind: 'group',
            title: 'Trail Chat',
          },
        ],
        items: [{ ...item('first'), conversation_external_id: 'trail' }],
      },
      token,
    );
    expect(first.accepted).toBe(1);
    calls.length = 0;
    const second = await ingest(
      envelope,
      { items: [{ ...item('second'), conversation_external_id: 'trail-alias' }] },
      token,
    );
    expect(second.accepted).toBe(1);
    const rows = new Map((await storedItems(store)).map((row) => [row.external_id, row]));
    const canonical = rows.get('first')?.conversation_id;
    expect(canonical).toBeTruthy();
    expect({
      conversation: rows.get('second')?.conversation_id,
      reads: calls.map(({ method, args }) =>
        method === 'findConversation' ? { method, args } : { method },
      ),
    }).toEqual({
      conversation: canonical,
      reads: [{ method: 'findConversation', args: [account.id, 'trail-alias'] }],
    });
  });
});
