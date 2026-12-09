// VectorIndex contract conformance suite (Plan 3.4, M0 test 2).

import { describe, expect, test } from '../../../testkit.ts';
import type { VectorIndex } from '../src/contracts/vector-index.ts';

export type VectorIndexFactory = () => VectorIndex | Promise<VectorIndex>;

export function runVectorIndexConformance(
  makeIndex: VectorIndexFactory,
  label = 'VectorIndex',
): void {
  describe(`${label} conformance`, () => {
    test('upserts vectors and returns top-k hits ordered by descending similarity', async () => {
      const index = await makeIndex();
      await index.upsert([
        {
          chunk_id: 'c1',
          item_id: 'i1',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c2',
          item_id: 'i2',
          vector: new Float32Array([0.7, 0.7, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c3',
          item_id: 'i3',
          vector: new Float32Array([0, 1, 0, 0]),
          index_version: 'v1',
        },
      ]);

      const hits = await index.search(new Float32Array([1, 0, 0, 0]), 2);
      expect(hits).toHaveLength(2);
      expect(hits[0]?.chunk_id).toBe('c1');
      expect(hits[1]?.chunk_id).toBe('c2');
      expect((hits[0]?.score ?? 0) >= (hits[1]?.score ?? 0)).toBe(true);
    });

    test('respects allowed_item_ids narrow filter with exact recall', async () => {
      const index = await makeIndex();
      await index.upsert([
        {
          chunk_id: 'c1',
          item_id: 'i1',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c2',
          item_id: 'i2',
          vector: new Float32Array([0.9, 0.1, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c3',
          item_id: 'i3',
          vector: new Float32Array([0, 1, 0, 0]),
          index_version: 'v1',
        },
      ]);

      const hits = await index.search(new Float32Array([1, 0, 0, 0]), 5, {
        allowed_item_ids: new Set(['i2', 'i3']),
      });
      expect(hits.map((h) => h.item_id)).toEqual(['i2', 'i3']);
    });

    test('respects index_version filter', async () => {
      const index = await makeIndex();
      await index.upsert([
        {
          chunk_id: 'c-old',
          item_id: 'i1',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c-new',
          item_id: 'i2',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v2',
        },
      ]);

      const hits = await index.search(new Float32Array([1, 0, 0, 0]), 5, {
        index_version: 'v2',
      });
      expect(hits.map((h) => h.chunk_id)).toEqual(['c-new']);
    });

    test('deleteByItemIds and deleteByChunkIds remove entries and update stats', async () => {
      const index = await makeIndex();
      await index.upsert([
        {
          chunk_id: 'c1',
          item_id: 'i1',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c2',
          item_id: 'i1',
          vector: new Float32Array([0, 1, 0, 0]),
          index_version: 'v1',
        },
        {
          chunk_id: 'c3',
          item_id: 'i2',
          vector: new Float32Array([0, 0, 1, 0]),
          index_version: 'v1',
        },
      ]);

      const removedItems = await index.deleteByItemIds(['i1']);
      expect(removedItems).toBe(2);
      const removedChunks = await index.deleteByChunkIds(['c3']);
      expect(removedChunks).toBe(1);

      const st = await index.stats();
      expect(st.count).toBe(0);
    });

    test('clear empties the index', async () => {
      const index = await makeIndex();
      await index.upsert([
        {
          chunk_id: 'c1',
          item_id: 'i1',
          vector: new Float32Array([1, 0, 0, 0]),
          index_version: 'v1',
        },
      ]);
      await index.clear();
      const st = await index.stats();
      expect(st.count).toBe(0);
    });
  });
}
