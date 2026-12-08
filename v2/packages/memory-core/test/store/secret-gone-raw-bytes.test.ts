// Holds L1 fix 1 §1b.2 / P10: both Secret promotion paths erase previously persisted content and derived data.
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
// @ts-ignore Bun's built-in SQLite module has no declaration in this workspace.
import { Database } from 'bun:sqlite';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { openStoreWithVectorIndex } from '../../src/store/index.ts';
import { LEVEL_SECRET, LEVEL_SECURE, createElevatedReadScope } from '../../src/types.ts';

async function checkpoint(path: string): Promise<void> {
  const connection = new Database(path);
  try {
    const result = connection.query('PRAGMA wal_checkpoint(TRUNCATE)').get();
    assert.deepEqual(result, { busy: 0, log: 0, checkpointed: 0 });
  } finally {
    connection.close();
  }
}

async function tokenHits(path: string, token: string): Promise<Record<string, number>> {
  const needle = Buffer.from(token);
  const hits: Record<string, number> = {};
  for (const suffix of ['', '-wal', '-shm']) {
    let bytes: Buffer;
    try {
      bytes = await readFile(path + suffix);
    } catch (error) {
      if (suffix === '' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      bytes = Buffer.alloc(0);
    }
    let count = 0;
    for (let offset = bytes.indexOf(needle); offset >= 0; offset = bytes.indexOf(needle, offset + 1)) {
      count++;
    }
    hits['olympus.db' + suffix] = count;
  }
  return hits;
}

for (const promotion of ['content write', 'rescreenItem'] as const) {
  test(`P10: ${promotion} purges the canary from queries and checkpointed SQLite files`, async () => {
    await withTempDir('l1-secret-bytes-', async (dir) => {
      const path = join(dir, 'olympus.db');
      const token = 'zsecretfixture' + crypto.randomUUID().replaceAll('-', '');
      const screenV1 = createScriptedSecretScreen('syntheticpromotionmarker');
      const screenV2 = createScriptedSecretScreen(token, 'scripted-v2');
      const scope = createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId: 'p10-test', reason: 'verify synthetic purge' });
      const vector = new Float32Array([1, 0]);
      const query = { query: token, limit: 5 };
      const vectorFilter = { index_version: 'secret-fixture' };
      let session = await openStoreWithVectorIndex(dir, { secretScreen: screenV1 });
      try {
        const account = await session.store.upsertAccount({
          source: 'synthetic', external_account_id: 'p10', display_name: 'Synthetic account',
        });
        const body = `Synthetic payload ${token}`;
        const input = {
          account_id: account.id, source: 'synthetic', external_id: 'secret-item', media_kind: 'text',
          body_text: body, body_hash: 'fixture-before', extract_status: 'ready',
        } as const;
        const chunkId = 'chunk-before-secret';
        const item = await session.store.upsertItem({
          ...input,
          chunks: [{
            id: chunkId, chunk_index: 0, start_char: 0, end_char: body.length, text: body,
            text_hash: 'fixture-chunk', index_version: vectorFilter.index_version,
            embedding: new Uint8Array(vector.buffer), embedding_dim: vector.length,
          }],
        });
        await checkpoint(path);
        assert.ok((await tokenHits(path, token))['olympus.db']! > 0, 'canary must first reach the main database');
        assert.equal((await session.store.getChunksForItem(scope, item.item_id))[0]?.text, body);
        assert.equal((await session.store.searchFts(scope, query)).hits[0]?.chunk_id, chunkId);
        assert.equal((await session.vectorIndex.search(vector, 5, vectorFilter))[0]?.chunk_id, chunkId);

        if (promotion === 'rescreenItem') {
          await session.store.close();
          session = await openStoreWithVectorIndex(dir, { secretScreen: screenV2 });
          assert.equal((await session.vectorIndex.search(vector, 5, vectorFilter))[0]?.chunk_id, chunkId);
          const receipt = await session.store.rescreenItem(item.item_id);
          assert.equal(receipt.applied, true);
          assert.equal(receipt.tier, LEVEL_SECRET);
          assert.equal(receipt.purged_derived, true);
        } else {
          const receipt = await session.store.upsertItem({
            ...input, body_text: `${body} syntheticpromotionmarker`, body_hash: 'fixture-after',
          });
          assert.equal(receipt.item_id, item.item_id);
          assert.equal(receipt.tier, LEVEL_SECRET);
          assert.equal(receipt.purged_derived, true);
        }

        assert.deepEqual(await session.store.getChunksForItem(scope, item.item_id), [], 'Secret chunks remain readable');
        assert.deepEqual((await session.store.searchFts(scope, query)).hits, [], 'FTS still finds the canary');
        assert.deepEqual(await session.vectorIndex.search(vector, 5, vectorFilter), [], 'vector search still finds the purged chunk');
        await checkpoint(path);
        assert.deepEqual(await tokenHits(path, token), { 'olympus.db': 0, 'olympus.db-wal': 0, 'olympus.db-shm': 0 });
      } finally {
        await session.store.close();
      }
    });
  });
}
