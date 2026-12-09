import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedBatch } from '../../src/contracts/connector.ts';
import {
  addAccount,
  descriptor,
  elevatedScope,
  item,
  part,
  queueDeps,
  scriptedConnector,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

test('pushed batch reports the bad external ID and field before writing any rows', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store, { page: 7 });
    const envelope = { account_id: account.id, source, part };
    const handler = createIngestHandler(
      queueDeps(store, [
        scriptedConnector(async () => {
          throw new Error('Push ingestion must not sync');
        }, descriptor),
      ]),
    );
    const valid = {
      ...item('valid-first'),
      conversation_external_id: 'trail',
      folder_external_ids: ['notes'],
    };
    const validBatch: NormalizedBatch = {
      conversations: [{ external_id: 'trail', kind: 'group', title: 'Trail' }],
      folders: [{ external_id: 'notes', grouping_kind: 'folder', name: 'Notes' }],
      items: [valid, item('bad-second')],
      cursor: { page: 8 },
    };
    const invalid = { ...item('bad-second'), saved_at: 'yesterday' };
    const reply = await handler.ingest(envelope, { ...validBatch, items: [valid, invalid] }, token);

    expect(reply.accepted).toBe(0);
    expect(reply.created).toBe(0);
    expect(reply.updated).toBe(0);
    expect(reply.rejected).toBeGreaterThan(0);
    expect(
      reply.errors?.find((error) => error.external_id === invalid.external_id)?.message,
    ).toMatch(/\bsaved_at\b/);
    expect(await storedItems(store)).toEqual([]);
    // Amendment 30: list doors return paged envelopes.
    const options = { filter: { source }, limit: 10 };
    expect((await store.listConversations(elevatedScope, options)).conversations).toEqual([]);
    expect((await store.listFolders(elevatedScope, options)).folders).toEqual([]);
    expect(JSON.parse((await store.getAccount(account.id))!.cursor_json)).toEqual({ page: 7 });

    const corrected = await handler.ingest(envelope, validBatch, token);
    expect(corrected.accepted).toBe(2);
    expect((await storedItems(store)).map(({ external_id }) => external_id).sort()).toEqual([
      'bad-second',
      'valid-first',
    ]);
  });
});
