// Wall 1: the named members determine a stretch's write eligibility, level and purge.
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
// @ts-ignore Bun built-in, with no @types/bun in this package.
import { Database } from 'bun:sqlite';
import { SCRIPTED_SECRET_CANARY } from '../../conformance/store.ts';
import type { ChunkWriteRefusal, Store } from '../../src/contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '../../src/types.ts';
import {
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
  type Message,
} from './stepback-fixtures.ts';

const canary = 'midstretchcanary';

async function bytesContain(dir: string, token: string) {
  const path = join(dir, 'olympus.db');
  const db = new Database(path);
  try {
    assert.deepEqual(db.query('PRAGMA wal_checkpoint(TRUNCATE)').get(), {
      busy: 0,
      log: 0,
      checkpointed: 0,
    });
  } finally {
    db.close();
  }
  const found: string[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if ((await readFile(path + suffix)).includes(Buffer.from(token))) {
        found.push('olympus.db' + suffix);
      }
    } catch (error) {
      if (!suffix || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return found;
}

async function promoteToSecret(store: Store, middle: Message) {
  const result = await store.upsertItem({
    ...middle.input,
    body_text: `${middle.input.body_text} ${SCRIPTED_SECRET_CANARY}`,
    body_hash: 'secret-edit-hash',
  });
  assert.equal(result.item_id, middle.item_id);
  assert.equal(result.tier, LEVEL_SECRET);
}

async function assertAbsent(store: Store, anchors: readonly Message[]) {
  for (const anchor of anchors) {
    assert.deepEqual(await store.getChunksForItem(high, anchor.item_id, { limit: 20 }), []);
  }
  assert.deepEqual((await store.searchFts(high, { query: canary, limit: 10 })).hits, []);
  const vectors = await store.searchVectors(high, { vector, limit: 10 });
  assert.deepEqual(vectors.hits, []);
}

storeTest('a stretch read before a middle member turned Secret is stale', async (store, dir) => {
  const { first, middle, members } = await stretch(store);
  const old = chunk('stale-stretch', canary, members);
  assert.ok((await bytesContain(dir, canary)).includes('olympus.db'));
  await promoteToSecret(store, middle);
  const bytesAfterPurge = await bytesContain(dir, canary);
  const result = await replace(store, first, old);
  assert.deepEqual(
    {
      applied: result.applied,
      reason: result.reason,
      bytesAfterPurge,
      bytesAfterReplay: await bytesContain(dir, canary),
    },
    { applied: false, reason: 'member_not_eligible', bytesAfterPurge: [], bytesAfterReplay: [] },
  );
  await assertAbsent(store, [first, middle]);
});

storeTest('Secret purge removes every naming chunk and requeues peers', async (store, dir) => {
  await store.setActiveIndexVersion(indexVersion);
  const { first, middle, last, members } = await stretch(store, LEVEL_PRIVATE);
  const one = chunk('wide-stretch', canary, members);
  const two = chunk('short-stretch', canary, [middle, last]);
  assert.equal((await replace(store, first, one)).applied, true);
  assert.equal((await replace(store, middle, two)).applied, true);
  const opts = { limit: 10, now_ms: 10_000 };
  const before = await store.nextPendingWork('embed', opts);
  assert.ok((await bytesContain(dir, canary)).includes('olympus.db'));

  await promoteToSecret(store, middle);
  const pending = await store.nextPendingWork('embed', opts);
  assert.deepEqual(
    {
      before: before.map((item) => item.item_id),
      after: new Set(pending.map((item) => item.item_id)),
      filesWithCanary: await bytesContain(dir, canary),
    },
    {
      before: [],
      after: new Set([first.item_id, last.item_id]),
      filesWithCanary: [],
    },
  );
  await assertAbsent(store, [first, middle, last]);
});

storeTest('a member still governs its chunk after its date and chat move', async (store, dir) => {
  const { owner, first, middle, members } = await stretch(store);
  const data = chunk('moving-member', canary, members);
  assert.equal((await replace(store, first, data)).applied, true);
  assert.ok((await bytesContain(dir, canary)).includes('olympus.db'));
  const other = await chat(store, owner.id, 'other');
  const moved = { ...middle.input, authored_at: 4_000 };
  for (const input of [moved, { ...moved, conversation_id: other.id }]) {
    const receipt = await store.upsertItem(input);
    assert.equal(receipt.tier, LEVEL_SECURE);
    const saved = await store.getItem(high, middle.item_id);
    assert.equal(saved?.authored_at, input.authored_at);
    assert.equal(saved?.conversation_id, input.conversation_id);
    assert.deepEqual(await store.getChunksForItem(low, first.item_id, { limit: 20 }), []);
    const fts = await store.searchFts(low, { query: canary, limit: 10 });
    assertWithheld(fts, data.id, canary, data.heading);
    await assertVisible(store, high, first, data, canary);
  }
  await promoteToSecret(store, {
    ...middle,
    input: { ...moved, conversation_id: other.id },
  });
  assert.deepEqual(await bytesContain(dir, canary), []);
  await assertAbsent(store, [first, middle]);
});

storeTest('an unlisted Secure message inside the date range changes nothing', async (store) => {
  const { owner, room, first, members } = await stretch(store, LEVEL_PRIVATE);
  const data = chunk('unlisted-message', canary, members);
  assert.equal((await replace(store, first, data)).applied, true);
  await message(
    store,
    owner.id,
    'unlisted',
    {
      authored_at: 1_500,
      conversation_id: room.id,
    },
    LEVEL_SECURE,
  );
  const result = await store.searchFts(low, { query: canary, limit: 10 });
  assert.equal(result.hits[0]?.tier, LEVEL_PRIVATE);
  await assertVisible(store, low, first, data, canary);
});

const refusals: readonly [string, ChunkWriteRefusal][] = [
  ['Secret', 'member_not_eligible'],
  ['foreign conversation', 'member_outside_conversation'],
  ['unknown', 'member_not_eligible'],
];

for (const [kind, reason] of refusals) {
  storeTest(`a stretch refuses an invalid member (${kind})`, async (store, dir) => {
    const { owner, first, last } = await stretch(store);
    const other = await chat(store, owner.id, 'outside');
    const outsider = await message(store, owner.id, 'outsider', {
      conversation_id: other.id,
      authored_at: 1_500,
    });
    const data = chunk('refused-members', 'refusedchunkcanary', [first, last]);
    const secret = await store.upsertItem({
      ...first.input,
      external_id: 'secret',
      body_hash: 'known-secret-hash',
      body_text: SCRIPTED_SECRET_CANARY,
    });
    assert.equal(secret.tier, LEVEL_SECRET);
    const bad =
      kind === 'Secret'
        ? { item_id: secret.item_id, body_hash: 'known-secret-hash' }
        : kind === 'foreign conversation'
          ? { item_id: outsider.item_id, body_hash: outsider.body_hash }
          : { item_id: 'unknown-id', body_hash: 'unknown-hash' };
    const good = chunk('valid-first', 'firstcanary');
    const result = await replace(store, first, good, {
      ...data,
      chunk_index: 1,
      members: [...data.members!, bad],
    });
    assert.equal(result.applied, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(await bytesContain(dir, 'refusedchunkcanary'), []);
    assert.deepEqual(await bytesContain(dir, 'firstcanary'), []);
    assert.deepEqual(await store.getChunksForItem(high, first.item_id, { limit: 20 }), []);
  });
}
