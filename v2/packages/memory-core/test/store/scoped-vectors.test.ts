// Wall 2: vector search and FTS apply the same scope and item filters.
import { strict as assert } from 'node:assert';
import { SCRIPTED_SECRET_CANARY } from '../../conformance/store.ts';
import { LEVEL_SECRET, type ItemFilter } from '../../src/types.ts';
import {
  account,
  assertVisible,
  assertWithheld,
  chat,
  chunk,
  high,
  indexVersion,
  low,
  message,
  replace,
  storeTest,
  stretch,
  vector,
} from './stepback-fixtures.ts';

storeTest('both searches withhold mixed hits and release pure Private content', async (store) => {
  await store.setActiveIndexVersion(indexVersion);
  const { owner, first, members } = await stretch(store);
  const mixed = chunk('mixed-vector', 'mixedvectorcanary', members);
  assert.equal((await replace(store, first, mixed)).applied, true);
  const filter = { conversation_id: first.input.conversation_id! };
  const fullText = await store.searchFts(low, { query: mixed.text, filter, limit: 1 });
  assertWithheld(fullText, mixed.id, mixed.text, mixed.heading);
  const vectors = await store.searchVectors(low, { vector, filter, limit: 1 });
  assertWithheld(vectors, mixed.id, mixed.text, mixed.heading);

  assert.equal((await replace(store, first)).applied, true);
  const item = await message(store, owner.id, 'privatevectorcanary');
  const pure = chunk('pure-vector', item.input.body_text!);
  assert.equal((await replace(store, item, pure)).applied, true);
  await assertVisible(store, low, item, pure, 'privatevectorcanary');
});

storeTest('Secret promotion makes the item disappear from both searches', async (store) => {
  await store.setActiveIndexVersion(indexVersion);
  const owner = await account(store);
  const item = await message(store, owner.id, 'secretvectorcanary');
  const data = chunk('secret-vector', item.input.body_text!);
  assert.equal((await replace(store, item, data)).applied, true);
  const receipt = await store.upsertItem({
    ...item.input,
    body_text: `${data.text} ${SCRIPTED_SECRET_CANARY}`,
    body_hash: 'secret-edit',
  });
  assert.equal(receipt.tier, LEVEL_SECRET);
  for (const scope of [low, high]) {
    const fts = await store.searchFts(scope, { query: 'secretvectorcanary', limit: 10 });
    assert.deepEqual(fts.hits, []);
    assert.deepEqual((await store.searchVectors(scope, { vector, limit: 10 })).hits, []);
  }
});

storeTest('a late embedding for a deleted chunk cannot resurrect its ID', async (store) => {
  await store.setActiveIndexVersion(indexVersion);
  const owner = await account(store);
  const item = await message(store, owner.id, 'deletedvectorcanary');
  const data = chunk('deleted-vector', item.input.body_text!);
  assert.equal((await replace(store, item, data)).applied, true);
  const chunks = await store.getChunksForItem(high, item.item_id, { limit: 20 });
  assert.deepEqual(
    chunks.map(({ id }) => id),
    [data.id],
  );
  await store.upsertItem({ ...item.input, status: 'deleted', deleted_at: 2_000 });
  assert.deepEqual(await store.getChunksForItem(high, item.item_id, { limit: 20 }), []);
  assert.equal((await replace(store, item, data)).applied, false);
  assert.deepEqual((await store.searchVectors(high, { vector, limit: 10 })).hits, []);
});

storeTest('both searches filter before applying the same limit', async (store) => {
  await store.setActiveIndexVersion(indexVersion);
  const owner = await account(store);
  const room = await chat(store, owner.id, 'included');
  const outside = await chat(store, owner.id, 'excluded');
  const expected: string[] = [];
  const term = 'filterparitycanary';
  const bodies = [`${term} ${term} ${term}`, term, term, `${term} extra words here`];
  const embeddings = [
    vector,
    new Float32Array([0.8, 0.6]),
    new Float32Array([0.6, 0.8]),
    new Float32Array([0, 1]),
  ];
  for (const [n, conversation] of [outside, room, room, room].entries()) {
    const item = await message(store, owner.id, `parity-${n}`, {
      conversation_id: conversation.id,
      body_text: bodies[n],
    });
    const data = chunk(`parity-chunk-${n}`, item.input.body_text!);
    // The excluded hit ranks first. The third eligible hit ranks last in both searches.
    const write = await replace(store, item, {
      ...data,
      embedding: new Uint8Array(embeddings[n]!.buffer),
    });
    assert.equal(write.applied, true);
    if (n === 1 || n === 2) {
      expected.push(item.item_id);
    }
  }
  const filter: ItemFilter = { account_id: owner.id, conversation_id: room.id };
  const limit = 2;
  const fts = await store.searchFts(low, { query: term, filter, limit });
  const ids = (result: { hits: readonly { item_id: string }[] }) =>
    result.hits.map((hit) => hit.item_id).sort();
  assert.deepEqual(ids(fts), expected.sort());
  const vectors = await store.searchVectors(low, { vector, filter, limit });
  assert.deepEqual(ids(vectors), ids(fts));
});
