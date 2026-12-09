// Wall 1 and wall 2: mixed stretches use the highest member level on every read.
import { strict as assert } from 'node:assert';
import {
  account,
  assertVisible,
  assertWithheld,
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

storeTest('a mixed chunk is withheld at Private and visible at Secure', async (store) => {
  const { first, members } = await stretch(store);
  const data = chunk('mixed', members.map(({ input }) => input.body_text).join('\n'), members);
  assert.equal((await replace(store, first, data)).applied, true);
  assert.deepEqual(await store.getChunksForItem(low, first.item_id, { limit: 20 }), []);

  const canaries = ['opening', 'midstretchcanary', 'closing', data.heading];
  for (const query of ['midstretchcanary', data.heading]) {
    const fts = await store.searchFts(low, { query, limit: 10 });
    assertWithheld(fts, data.id, ...canaries);
  }
  await store.setActiveIndexVersion(indexVersion);
  const vectors = await store.searchVectors(low, {
    vector,
    limit: 10,
  });
  assertWithheld(vectors, data.id, ...canaries);
  await assertVisible(store, high, first, data, 'midstretchcanary');
});

storeTest('a pure Private chunk has content at Private and Secure', async (store) => {
  const owner = await account(store);
  const item = await message(store, owner.id, 'privatecanary');
  const data = chunk('pure-private', item.input.body_text!);
  assert.equal((await replace(store, item, data)).applied, true);
  for (const scope of [low, high]) {
    await assertVisible(store, scope, item, data, 'privatecanary');
  }
});
