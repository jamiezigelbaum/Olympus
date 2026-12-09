import { strict as assert } from 'node:assert';
import type { Store } from '../../src/contracts/store.ts';
import { account, high, message, storeTest } from './stepback-fixtures.ts';

function address(store: Store, accountId: string, id: string, aliases?: string[]) {
  return store.upsertConversation({
    account_id: accountId,
    external_id: id,
    alias_external_ids: aliases,
    kind: 'group',
    title: id,
  });
}

storeTest('every provider id addresses the same conversation', async (store) => {
  const owner = await account(store);
  const primary = await address(store, owner.id, 'primary', ['alias-one', 'alias-two']);
  const rows = [];

  for (const [index, id] of ['alias-one', 'primary', 'alias-two'].entries()) {
    const resolved = await address(store, owner.id, id);
    assert.equal(resolved.id, primary.id, id);
    assert.equal(resolved.external_id, primary.external_id, id);
    rows.push(
      await message(store, owner.id, id, {
        conversation_id: resolved.id,
        authored_at: index + 1,
      }),
    );
  }
  const cards = await store.listConversations(high, { limit: 10 });
  assert.deepEqual(
    cards.conversations.map((card) => card.conversation_id),
    [primary.id],
  );
  const window = await store.getConversationWindow(high, primary.id, 10);
  assert.deepEqual(
    window.map((row) => row.id),
    rows.map((row) => row.item_id),
  );
});

storeTest('joining a live alias preserves every item and every address', async (store) => {
  const owner = await account(store);
  const first = await address(store, owner.id, 'first');
  const second = await address(store, owner.id, 'second');
  const history = [];
  for (const [index, room] of [first, second, second, first].entries()) {
    history.push(
      await message(store, owner.id, `message-${index}`, {
        conversation_id: room.id,
        authored_at: index + 1,
      }),
    );
  }
  const before = await store.listConversations(high, { limit: 10 });
  assert.deepEqual(
    new Set(before.conversations.map((card) => card.conversation_id)),
    new Set([first.id, second.id]),
  );

  // Replay the same provider statement to check that joining cannot split or duplicate the chat.
  for (const _ of [1, 2]) {
    const joined = await address(store, owner.id, 'first', ['second']);
    assert.equal(joined.id, first.id);
    const cards = await store.listConversations(high, { limit: 10 });
    assert.deepEqual(
      cards.conversations.map((card) => card.conversation_id),
      [joined.id],
    );

    for (const id of ['first', 'second']) {
      const resolved = await address(store, owner.id, id);
      assert.equal(resolved.id, joined.id, id);
      const window = await store.getConversationWindow(high, resolved.id, 10);
      assert.deepEqual(
        window.map((row) => row.id),
        history.map((row) => row.item_id),
        id,
      );
      assert.ok(
        window.every((row) => row.conversation_id === joined.id),
        id,
      );
      const filter = { account_id: owner.id, conversation_id: resolved.id };
      const matching = await store.listItems(high, { filter, limit: 10 });
      assert.deepEqual(
        new Set(matching.items.map((row) => row.id)),
        new Set(history.map((row) => row.item_id)),
        id,
      );
      assert.equal((await store.countItems(high, filter)).exact_count, history.length, id);
    }
  }
});

for (const aliasCount of [2, 3, 4, 5]) {
  storeTest(
    `joining ${aliasCount} aliases folds every participant into the surviving chat`,
    async (store) => {
      const owner = await account(store);
      const externalId = 'survivor';
      const shared = { id: 'shared', name: 'Shared participant' };
      const staying = { id: 'staying', name: 'Staying participant' };
      const input = {
        account_id: owner.id,
        external_id: externalId,
        kind: 'group',
        title: 'Survivor',
      } as const;
      const primary = await store.upsertConversation({
        ...input,
        metadata_json: JSON.stringify({ participants: [staying, shared] }),
      });
      const aliases = Array.from({ length: aliasCount }, (_, index) => ({
        id: `alias-${index}`,
        name: `Participant ${index}`,
      }));
      for (const participant of aliases) {
        await store.upsertConversation({
          ...input,
          external_id: participant.id,
          metadata_json: JSON.stringify({ participants: [participant, shared] }),
        });
      }
      const joined = await store.upsertConversation({
        ...input,
        alias_external_ids: aliases.map(({ id }) => id).reverse(),
      });
      assert.equal(joined.id, primary.id);
      // Readdress through an alias to check persisted metadata as well as the write receipt.
      const reloaded = await address(store, owner.id, aliases[0]!.id);
      assert.equal(reloaded.id, primary.id);
      const sorted = (participants: typeof aliases) =>
        [...participants].sort((a, b) => a.id.localeCompare(b.id));
      const expected = sorted([staying, shared, ...aliases]);
      assert.deepEqual(
        [joined, reloaded].map(({ metadata_json }) =>
          sorted(JSON.parse(metadata_json).participants),
        ),
        [expected, expected],
      );
    },
  );
}
