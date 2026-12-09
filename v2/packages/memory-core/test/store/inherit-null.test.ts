// Fix 2: explicit null sender and date inherit from the parent, just like missing fields.
import { strict as assert } from 'node:assert';
import { account, high, message, storeTest } from './stepback-fixtures.ts';

storeTest('a child inherits sender and authored date for explicit nulls', async (store) => {
  const owner = await account(store);
  const person = await store.upsertPerson({ display_name: 'Synthetic Sender' });
  const sender = await store.upsertIdentity({
    person_id: person.id,
    kind: 'email',
    value_norm: 'sender@example.test',
    link_reason: 'explicit_link',
    source: 'synthetic',
  });
  const parent = await message(store, owner.id, 'parent', {
    sender_identity_id: sender.id,
    authored_at: 4_000,
  });
  const omitted = await message(store, owner.id, 'omitted', { parent_item_id: parent.item_id });
  const nulled = await message(store, owner.id, 'nulled', {
    parent_item_id: parent.item_id,
    sender_identity_id: null,
    authored_at: null,
  });
  const read = async (id: string) => {
    const item = await store.getItem(high, id);
    assert.ok(item);
    return { sender: item.sender_identity_id, date: item.authored_at };
  };
  assert.deepEqual(await read(omitted.item_id), { sender: sender.id, date: 4_000 });
  assert.deepEqual(await read(nulled.item_id), await read(omitted.item_id));
});
