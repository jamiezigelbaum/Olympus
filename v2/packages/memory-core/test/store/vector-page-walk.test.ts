import { strict as assert } from 'node:assert';
import { describe, test, withTempDir } from '../../../../testkit.ts';
import { LEVEL_PRIVATE } from '../../src/types.ts';
import { openRecordedStore } from './sqlite-recorder.ts';
import { account, chat, chunk, deps, indexVersion, low, vector } from './stepback-fixtures.ts';

describe('Wall 3 vector index walk', () => {
  const pageSize = 128;
  const vectorCount = 10_000;
  // Keep the pre-Amendment 31 scanner runnable so the test exposes its paging behavior.
  const scanDeps = {
    ...deps,
    limits: { ...deps.limits, STORE_PAGE_ROWS: pageSize, VECTOR_SCAN_PAGE_ROWS: pageSize },
  };

  test('searchVectors walks the same pages for all matches, one in 10,000, and none', async () => {
    await withTempDir('l1-vector-index-walk-', async (dir) => {
      const { store, reads } = await openRecordedStore(dir, scanDeps);
      try {
        const owner = await account(store);
        const common = await chat(store, owner.id, 'common');
        const rare = await chat(store, owner.id, 'rare');
        const empty = await chat(store, owner.id, 'empty');
        const body = 'Synthetic vector batch';
        const batchSize = 20;
        let sampleId = '';
        // Put the lone rare row last. A short filtered page must not end the walk.
        for (let first = 0; first < vectorCount; ) {
          const size = first === vectorCount - 1 ? 1 : Math.min(batchSize, vectorCount - 1 - first);
          const key = `walk-${first}`;
          const chunks = Array.from({ length: size }, (_, chunk_index) => ({
            ...chunk(`walk-vector-${first + chunk_index}`, body),
            chunk_index,
          }));
          const item = await store.importSettledItem({
            source: 'synthetic',
            account_id: owner.id,
            external_id: key,
            conversation_id: first === vectorCount - 1 ? rare.id : common.id,
            media_kind: 'text',
            body_text: body,
            body_hash: key,
            screened_hash: key,
            extract_status: 'ready',
            settled_tier: LEVEL_PRIVATE,
            settled_tier_source: 'judge',
            chunks,
          });
          assert.equal(item.chunks_replaced, true);
          if (first === 0) sampleId = item.item_id;
          first += size;
        }
        await store.setActiveIndexVersion(indexVersion);

        const observations = [];
        for (const [label, filter, hitCount] of [
          ['all', { account_id: owner.id }, 3],
          ['one', { conversation_id: rare.id }, 1],
          ['none', { conversation_id: empty.id }, 0],
        ] as const) {
          reads.length = 0;
          const order: string[] = [];
          // Exercise a separate request turn. A promise-only yield would not let it run.
          const read = new Promise<void>((ready) => setImmediate(ready)).then(async () => {
            assert.equal((await store.getItem(low, sampleId))?.id, sampleId);
            order.push('getItem');
          });
          const search = store.searchVectors(low, { vector, limit: 3, filter }).then(({ hits }) => {
            assert.equal(hits.length, hitCount, label);
            if (label === 'one') assert.equal(hits[0]?.chunk_id, `walk-vector-${vectorCount - 1}`);
            order.push('searchVectors');
          });
          await Promise.all([read, search]);
          const pages = reads.filter(
            ({ sql }) => /\bchunks\b/i.test(sql) && /\browid\b/i.test(sql),
          ).length;
          observations.push({ label, pages, first: order[0] });
        }

        const pages = observations[0]!.pages;
        assert.ok(pages >= Math.ceil(vectorCount / pageSize), 'the full index spans many pages');
        assert.deepEqual(observations, [
          { label: 'all', pages, first: 'getItem' },
          { label: 'one', pages, first: 'getItem' },
          { label: 'none', pages, first: 'getItem' },
        ]);
      } finally {
        await store.close();
      }
    });
  });
});
