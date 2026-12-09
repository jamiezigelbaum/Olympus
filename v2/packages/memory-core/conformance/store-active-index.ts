// Active index version conformance cases for Store (L0 Amendment 25, part A).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { UpsertChunkInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { createPrivateReadScope } from '../src/types.ts';
import { toFloat32Bytes } from './store-isolation.ts';
import type { StoreCoreHelpers } from './store.ts';

function makeVersionedChunk(params: {
  readonly id: string;
  readonly text: string;
  readonly textHash: string;
  readonly vector: readonly number[];
  readonly version: string;
}): UpsertChunkInput {
  return {
    id: params.id,
    chunk_index: 0,
    start_char: 0,
    end_char: params.text.length,
    heading: null,
    text: params.text,
    text_hash: params.textHash,
    embedding: toFloat32Bytes(params.vector),
    embedding_model: `embed-${params.version}`,
    embedding_dim: params.vector.length,
    index_version: params.version,
  };
}

export function registerStoreActiveIndexConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A25/A: active index version governs embed pending work and searchVectors across version switches,' +
      ' idempotent set, read-only handle, and second handle visibility',
    async () => {
      await withTempDir('olympus-store-a25-index-ver-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-a25-index-ver');
          const baseTs = Date.UTC(2026, 11, 9, 5, 0);

          // 1. With no active index version set: get returns null, embed owes nothing, searchVectors returns no hits.
          expect(await store.getActiveIndexVersion()).toBeNull();

          const item1 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a25-item-1',
            media_kind: 'text',
            title: 'Active Index Item 1',
            body_text: 'Body one for active index version test',
            body_hash: 'h-a25-1',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
          });
          const item2 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a25-item-2',
            media_kind: 'text',
            title: 'Active Index Item 2',
            body_text: 'Body two for active index version test',
            body_hash: 'h-a25-2',
            authored_at: baseTs + 2000,
            saved_at: baseTs + 2000,
            extract_status: 'ready',
            chunks: [
              makeVersionedChunk({
                id: 'ch-a25-item2-pre',
                text: 'Body two for active index version test',
                textHash: 'ch-h-a25-2-pre',
                vector: [0, 1, 0, 0],
                version: 'pre-v',
              }),
            ],
          });
          const itemNoText = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a25-item-notext',
            media_kind: 'document',
            title: 'Pending Extract Doc',
            body_text: null,
            body_hash: null,
            authored_at: baseTs + 3000,
            saved_at: baseTs + 3000,
            extract_status: 'pending',
          });
          await settlePrivateViaJudge(store, item1.item_id, 'h-a25-1');
          await settlePrivateViaJudge(store, item2.item_id, 'h-a25-2');

          expect(
            await store.nextPendingWork('embed', {
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
              now_ms: baseTs + 4000,
            }),
          ).toHaveLength(0);
          expect(
            (
              await store.searchVectors(scope, {
                vector: new Float32Array([0, 1, 0, 0]),
                limit: 10,
              })
            ).hits,
          ).toHaveLength(0);

          // 2. setActiveIndexVersion('a') marks items with text and no vector at 'a' as owed.
          const setA1 = await store.setActiveIndexVersion('a');
          expect(setA1.changed).toBe(true);
          expect(setA1.embed_owed).toBe(2);
          expect(await store.getActiveIndexVersion()).toBe('a');

          const pendingAtA = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: baseTs + 5000,
          });
          const pendingAtAIds = new Set(pendingAtA.map((w) => w.item_id));
          expect(pendingAtAIds.has(item1.item_id)).toBe(true);
          expect(pendingAtAIds.has(item2.item_id)).toBe(true);
          expect(pendingAtAIds.has(itemNoText.item_id)).toBe(false);

          // 3. Same version twice returns changed: false and writes/walks nothing.
          const setA2 = await store.setActiveIndexVersion('a');
          expect(setA2).toEqual({ changed: false, embed_owed: 0 });

          // 4. Writing vectors at 'a' pays the embed debt and makes them searchable via searchVectors.
          const vec1A = await store.replaceChunks({
            item_id: item1.item_id,
            expected_body_hash: 'h-a25-1',
            chunks: [
              makeVersionedChunk({
                id: 'ch-a25-1-a',
                text: 'Body one for active index version test',
                textHash: 'ch-h-a25-1-a',
                vector: [1, 0, 0, 0],
                version: 'a',
              }),
            ],
          });
          expect(vec1A.applied).toBe(true);

          const vec2A = await store.replaceChunks({
            item_id: item2.item_id,
            expected_body_hash: 'h-a25-2',
            chunks: [
              makeVersionedChunk({
                id: 'ch-a25-2-a',
                text: 'Body two for active index version test',
                textHash: 'ch-h-a25-2-a',
                vector: [0, 1, 0, 0],
                version: 'a',
              }),
            ],
          });
          expect(vec2A.applied).toBe(true);

          expect(
            await store.nextPendingWork('embed', {
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
              now_ms: baseTs + 6000,
            }),
          ).toHaveLength(0);

          const hitsAtA = await store.searchVectors(scope, {
            vector: new Float32Array([1, 0, 0, 0]),
            limit: 10,
          });
          expect(hitsAtA.hits.some((h) => h.item_id === item1.item_id)).toBe(true);

          // 5. setActiveIndexVersion('b') owes both items again; searchVectors finds no 'a' vectors.
          const setB = await store.setActiveIndexVersion('b');
          expect(setB.changed).toBe(true);
          expect(setB.embed_owed).toBe(2);
          expect(await store.getActiveIndexVersion()).toBe('b');

          const pendingAtB = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: baseTs + 7000,
          });
          const pendingAtBIds = new Set(pendingAtB.map((w) => w.item_id));
          expect(pendingAtBIds.has(item1.item_id)).toBe(true);
          expect(pendingAtBIds.has(item2.item_id)).toBe(true);
          expect(
            (
              await store.searchVectors(scope, {
                vector: new Float32Array([1, 0, 0, 0]),
                limit: 10,
              })
            ).hits,
          ).toHaveLength(0);

          // Pay only item2 at 'b' (replacing item2's chunks so item2 no longer has a vector at 'a',
          // while item1 still retains its vector at 'a').
          const vec2B = await store.replaceChunks({
            item_id: item2.item_id,
            expected_body_hash: 'h-a25-2',
            chunks: [
              makeVersionedChunk({
                id: 'ch-a25-2-b',
                text: 'Body two for active index version test',
                textHash: 'ch-h-a25-2-b',
                vector: [0, 0, 1, 0],
                version: 'b',
              }),
            ],
          });
          expect(vec2B.applied).toBe(true);

          // Also add a third item that has text and no vector at 'a' or 'b'.
          const item3 = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'a25-item-3',
            media_kind: 'text',
            title: 'Active Index Item 3',
            body_text: 'Body three added during b',
            body_hash: 'h-a25-3',
            authored_at: baseTs + 8000,
            saved_at: baseTs + 8000,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, item3.item_id, 'h-a25-3');

          // 6. setActiveIndexVersion('a') back owes only what has no vector at 'a' (item2 and item3, NOT item1).
          const setABack = await store.setActiveIndexVersion('a');
          expect(setABack.changed).toBe(true);
          expect(setABack.embed_owed).toBe(2);
          expect(await store.getActiveIndexVersion()).toBe('a');

          const pendingBackA = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: baseTs + 9000,
          });
          const pendingBackAIds = new Set(pendingBackA.map((w) => w.item_id));
          expect(pendingBackAIds.has(item1.item_id)).toBe(false);
          expect(pendingBackAIds.has(item2.item_id)).toBe(true);
          expect(pendingBackAIds.has(item3.item_id)).toBe(true);

          // 7. Read-only handle answers getActiveIndexVersion, throws on setActiveIndexVersion,
          //    and a second handle (read-only and writable) sees the writer's change on its next call.
          const roStore = await makeStore(dir, { ...makeOptions(), readonly: true });
          const secondHandle = await makeStore(dir, makeOptions());
          try {
            expect(await roStore.getActiveIndexVersion()).toBe('a');
            expect(await secondHandle.getActiveIndexVersion()).toBe('a');
            await expect(roStore.setActiveIndexVersion('c')).rejects.toThrow();
            await expect(roStore.setActiveIndexVersion('a')).rejects.toThrow();

            // Read-only nextPendingWork works without writing at every stage.
            for (const stage of ['extract', 'screen', 'judge', 'embed'] as const) {
              const rows = await roStore.nextPendingWork(stage, {
                limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
                now_ms: baseTs + 10_000,
              });
              expect(Array.isArray(rows)).toBe(true);
            }

            // Writer changes active version; both open handles see it immediately on their next call.
            const setC = await store.setActiveIndexVersion('c');
            expect(setC.changed).toBe(true);
            expect(setC.embed_owed).toBe(3);

            expect(await roStore.getActiveIndexVersion()).toBe('c');
            expect(await secondHandle.getActiveIndexVersion()).toBe('c');

            const roPendingC = await roStore.nextPendingWork('embed', {
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
              now_ms: baseTs + 11_000,
            });
            expect(new Set(roPendingC.map((w) => w.item_id))).toEqual(
              new Set([item1.item_id, item2.item_id, item3.item_id]),
            );

            const secondPendingC = await secondHandle.nextPendingWork('embed', {
              limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
              now_ms: baseTs + 11_000,
            });
            expect(new Set(secondPendingC.map((w) => w.item_id))).toEqual(
              new Set([item1.item_id, item2.item_id, item3.item_id]),
            );
          } finally {
            await roStore.close();
            await secondHandle.close();
          }
        } finally {
          await store.close();
        }
      });
    },
  );
}
