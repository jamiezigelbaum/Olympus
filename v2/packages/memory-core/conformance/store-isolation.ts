// Isolation, no-side-doors, mixed-chunk, and Secret-purge conformance cases for Store (L0 Amendment 6).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertChunkInput } from '../src/contracts/store.ts';
import type { VectorSearchHit } from '../src/contracts/vector-index.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type ItemFilter,
  type ReadScope,
} from '../src/types.ts';
import { STORE_CONTRACT_METHODS, assertNoSideDoors } from './no-side-doors.ts';
import {
  SCRIPTED_SECRET_CANARY,
  createScriptedSecretScreen,
  type StoreFactory,
  type StoreFactoryOptions,
} from './store.ts';

export type ScopedVectorSearch = (
  scope: ReadScope,
  queryVector: Float32Array,
  limit: number,
  filter?: ItemFilter,
) => Promise<readonly VectorSearchHit[]>;

export interface StoreConformanceOptions {
  /**
   * Optional paired vector-search opener for Store implementations that maintain a separate
   * in-memory VectorIndex cache alongside SQLite without exposing it on the Store object.
   * When omitted, the suite derives scoped vector search from `listMatchingItemIds` and
   * `getChunksForItem`.
   */
  readonly openWithVectors?: (
    dataDir: string,
    options: StoreFactoryOptions,
  ) => Promise<{
    readonly store: Store;
    readonly searchVectors: ScopedVectorSearch;
  }>;
}

export interface StoreIsolationHelpers {
  readonly label: string;
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly conformanceOptions?: StoreConformanceOptions;
}

interface StoreHandle {
  readonly store: Store;
  readonly searchVectors: ScopedVectorSearch;
}

const VEC_SURVIVOR = new Float32Array([1, 0, 0, 0]);
const VEC_OWN = new Float32Array([0, 1, 0, 0]);
const VEC_STRETCH = new Float32Array([0, 0, 1, 0]);

function toFloat32Bytes(values: readonly number[]): Uint8Array {
  const f32 = new Float32Array(values);
  return new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function queryStoreVectorsFallback(
  store: Store,
  scope: ReadScope,
  queryVector: Float32Array,
  limit: number,
  filter?: ItemFilter,
): Promise<readonly VectorSearchHit[]> {
  if (limit <= 0) return [];
  const itemIds = await store.listMatchingItemIds(scope, filter);
  const seenChunks = new Set<string>();
  const scored: VectorSearchHit[] = [];
  for (const itemId of itemIds) {
    const chunks = await store.getChunksForItem(scope, itemId);
    for (const chunk of chunks) {
      if (seenChunks.has(chunk.id)) continue;
      if (!chunk.embedding || chunk.embedding.byteLength < Float32Array.BYTES_PER_ELEMENT) continue;
      seenChunks.add(chunk.id);
      const aligned = chunk.embedding.buffer.slice(
        chunk.embedding.byteOffset,
        chunk.embedding.byteOffset + chunk.embedding.byteLength,
      );
      scored.push({
        chunk_id: chunk.id,
        item_id: chunk.item_id,
        score: cosineSimilarity(queryVector, new Float32Array(aligned)),
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.chunk_id.localeCompare(b.chunk_id));
  return scored.slice(0, limit);
}

async function openHandle(
  helpers: StoreIsolationHelpers,
  dir: string,
  options: StoreFactoryOptions,
): Promise<StoreHandle> {
  if (helpers.conformanceOptions?.openWithVectors) {
    return helpers.conformanceOptions.openWithVectors(dir, options);
  }
  const store = await helpers.makeStore(dir, options);
  return {
    store,
    searchVectors: (scope, queryVector, limit, filter) =>
      queryStoreVectorsFallback(store, scope, queryVector, limit, filter),
  };
}

function makeEmbeddedChunk(params: {
  readonly id: string;
  readonly chunk_index: number;
  readonly text: string;
  readonly text_hash: string;
  readonly heading?: string | null;
  readonly last_item_id?: string | null;
  readonly vector: readonly number[];
}): UpsertChunkInput {
  return {
    id: params.id,
    last_item_id: params.last_item_id ?? null,
    chunk_index: params.chunk_index,
    start_char: 0,
    end_char: params.text.length,
    heading: params.heading ?? null,
    text: params.text,
    text_hash: params.text_hash,
    embedding: toFloat32Bytes(params.vector),
    embedding_model: 'synthetic-embed',
    embedding_dim: params.vector.length,
    index_version: 'v1',
  };
}

interface SecretGoneFixture {
  readonly accountId: string;
  readonly convId: string;
  readonly anchorId: string;
  readonly targetId: string;
  readonly survivorId: string;
  readonly ownChunkId: string;
  readonly stretchChunkId: string;
  readonly survivorChunkId: string;
}

async function seedSecretGoneFixture(
  handle: StoreHandle,
  helpers: StoreIsolationHelpers,
  prefix: string,
  uniqueToken: string,
  survivorToken: string,
  baseTs: number,
): Promise<SecretGoneFixture> {
  const { store, searchVectors } = handle;
  const accountId = await helpers.seedAccount(store);
  const conv = await store.upsertConversation({
    account_id: accountId,
    external_id: `conv-${prefix}`,
    kind: 'group',
    title: `Secret Gone ${prefix}`,
  });

  const survivorChunkId = `ch-${prefix}-survivor`;
  const ownChunkId = `ch-${prefix}-own`;
  const stretchChunkId = `ch-${prefix}-stretch`;

  const survivor = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: `ext-${prefix}-survivor`,
    media_kind: 'text',
    body_text: survivorToken,
    body_hash: `hash-${prefix}-survivor`,
    saved_at: baseTs,
    extract_status: 'ready',
    chunks: [
      makeEmbeddedChunk({
        id: survivorChunkId,
        chunk_index: 0,
        text: survivorToken,
        text_hash: `ch-hash-${prefix}-survivor`,
        vector: [1, 0, 0, 0],
      }),
    ],
  });
  await helpers.settlePrivateViaJudge(store, survivor.item_id, `hash-${prefix}-survivor`);

  const anchor = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: `ext-${prefix}-anchor`,
    conversation_id: conv.id,
    media_kind: 'text',
    body_text: `Anchor message ${prefix}`,
    body_hash: `hash-${prefix}-anchor`,
    authored_at: baseTs + 1000,
    saved_at: baseTs + 1000,
    extract_status: 'ready',
  });
  await helpers.settlePrivateViaJudge(store, anchor.item_id, `hash-${prefix}-anchor`);

  const target = await store.upsertItem({
    account_id: accountId,
    source: 'synthetic-source',
    external_id: `ext-${prefix}-target`,
    conversation_id: conv.id,
    media_kind: 'text',
    title: `Note ${uniqueToken}`,
    body_text: `Stored credential ${uniqueToken}`,
    body_hash: `hash-${prefix}-target-v1`,
    authored_at: baseTs + 2000,
    saved_at: baseTs + 2000,
    extract_status: 'ready',
    chunks: [
      makeEmbeddedChunk({
        id: ownChunkId,
        chunk_index: 0,
        text: `Stored credential ${uniqueToken}`,
        text_hash: `ch-hash-${prefix}-own`,
        vector: [0, 1, 0, 0],
      }),
    ],
  });
  await helpers.settlePrivateViaJudge(store, target.item_id, `hash-${prefix}-target-v1`);

  const stretchRes = await store.replaceChunks({
    item_id: anchor.item_id,
    expected_body_hash: `hash-${prefix}-anchor`,
    chunks: [
      makeEmbeddedChunk({
        id: stretchChunkId,
        last_item_id: target.item_id,
        chunk_index: 0,
        text: `Anchor message ${prefix}\nStored credential ${uniqueToken}`,
        text_hash: `ch-hash-${prefix}-stretch`,
        vector: [0, 0, 1, 0],
      }),
    ],
  });
  expect(stretchRes.applied).toBe(true);

  const privateScope = createPrivateReadScope(`conformance-${prefix}-pre`);
  expect(await store.getChunksForItem(privateScope, target.item_id)).toHaveLength(1);
  expect(await store.getChunksForItem(privateScope, anchor.item_id)).toHaveLength(1);
  expect(
    (await store.searchFts(privateScope, { query: uniqueToken, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT }))
      .hits.length,
  ).toBeGreaterThanOrEqual(1);
  expect((await searchVectors(privateScope, VEC_OWN, 10)).some((h) => h.chunk_id === ownChunkId)).toBe(true);
  expect((await searchVectors(privateScope, VEC_STRETCH, 10)).some((h) => h.chunk_id === stretchChunkId)).toBe(
    true,
  );

  return {
    accountId,
    convId: conv.id,
    anchorId: anchor.item_id,
    targetId: target.item_id,
    survivorId: survivor.item_id,
    ownChunkId,
    stretchChunkId,
    survivorChunkId,
  };
}

async function assertSecretPurged(
  handle: StoreHandle,
  fx: SecretGoneFixture,
  scopes: readonly ReadScope[],
  forbiddenTokens: readonly string[],
  forbiddenChunkIds: readonly string[],
): Promise<void> {
  const { store, searchVectors } = handle;
  const bannedChunkSet = new Set([fx.ownChunkId, fx.stretchChunkId, ...forbiddenChunkIds]);

  for (const scope of scopes) {
    expect(await store.getItem(scope, fx.targetId)).toBeNull();
    expect(await store.getChunksForItem(scope, fx.targetId)).toHaveLength(0);

    const anchorChunks = await store.getChunksForItem(scope, fx.anchorId);
    expect(
      anchorChunks.some(
        (c) =>
          bannedChunkSet.has(c.id) ||
          c.last_item_id === fx.targetId ||
          forbiddenTokens.some((tok) => c.text.includes(tok)),
      ),
    ).toBe(false);

    for (const tok of forbiddenTokens) {
      expect(
        (await store.searchFts(scope, { query: tok, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT })).hits,
      ).toHaveLength(0);
    }

    for (const qv of [VEC_OWN, VEC_STRETCH]) {
      const vecHits = await searchVectors(scope, qv, 10);
      expect(vecHits.some((h) => h.item_id === fx.targetId || bannedChunkSet.has(h.chunk_id))).toBe(false);
    }

    expect(await store.getChunksForItem(scope, fx.survivorId)).toHaveLength(1);
    expect((await searchVectors(scope, VEC_SURVIVOR, 10)).some((h) => h.chunk_id === fx.survivorChunkId)).toBe(
      true,
    );
  }
}

export function registerStoreIsolationConformance(helpers: StoreIsolationHelpers): void {
  const { label, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test('A6: no side doors — exposes only frozen Store methods and no db, vector index, or extra function handles', async () => {
    await withTempDir('olympus-store-no-side-doors-', async (dir) => {
      const store = await helpers.makeStore(dir, makeOptions());
      try {
        assertNoSideDoors(store, STORE_CONTRACT_METHODS, label);
        const accounts = await store.listAccounts();
        expect(Array.isArray(accounts)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('A6: caches change only after commit — a failed replaceChunks leaves FTS and vector results equal to before', async () => {
    await withTempDir('olympus-store-commit-guard-', async (dir) => {
      const { store, searchVectors } = await openHandle(helpers, dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-commit-guard');
        const origToken = 'COMMIT_GUARD_ORIGINAL_TOKEN';
        const abortedToken = 'COMMIT_GUARD_ABORTED_TOKEN';

        const item = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-commit-guard',
          media_kind: 'text',
          title: 'Commit Guard Note',
          body_text: `${origToken} stable baseline`,
          body_hash: 'hash-commit-guard',
          saved_at: Date.UTC(2026, 3, 1),
          extract_status: 'ready',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-commit-orig',
              chunk_index: 0,
              heading: 'Original Heading',
              text: `${origToken} stable baseline`,
              text_hash: 'ch-hash-commit-orig',
              vector: [1, 0, 0, 0],
            }),
          ],
        });
        await settlePrivateViaJudge(store, item.item_id, 'hash-commit-guard');

        const beforeChunks = await store.getChunksForItem(privateScope, item.item_id);
        expect(beforeChunks).toHaveLength(1);
        const beforeFtsOrig = await store.searchFts(privateScope, {
          query: origToken,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(beforeFtsOrig.hits.some((h) => h.item_id === item.item_id)).toBe(true);
        expect(
          (await store.searchFts(privateScope, { query: abortedToken, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT }))
            .hits,
        ).toHaveLength(0);
        const beforeVecOrig = await searchVectors(privateScope, VEC_SURVIVOR, 10);
        expect(beforeVecOrig.some((h) => h.item_id === item.item_id)).toBe(true);
        const beforeVecAborted = await searchVectors(privateScope, VEC_OWN, 10);

        // Two chunks sharing (item_id, '', chunk_index=0) violate idx_chunks_identity mid-transaction.
        await expect(
          store.replaceChunks({
            item_id: item.item_id,
            expected_body_hash: 'hash-commit-guard',
            chunks: [
              makeEmbeddedChunk({
                id: 'ch-commit-aborted-1',
                chunk_index: 0,
                heading: 'Aborted Heading',
                text: `${abortedToken} first row`,
                text_hash: 'ch-hash-aborted-1',
                vector: [0, 1, 0, 0],
              }),
              makeEmbeddedChunk({
                id: 'ch-commit-aborted-2',
                chunk_index: 0,
                heading: 'Duplicate Index Collision',
                text: `${abortedToken} colliding row`,
                text_hash: 'ch-hash-aborted-2',
                vector: [0, 1, 0, 0],
              }),
            ],
          }),
        ).rejects.toThrow();

        const afterChunks = await store.getChunksForItem(privateScope, item.item_id);
        expect(afterChunks).toHaveLength(1);
        expect(afterChunks[0]?.id).toBe(beforeChunks[0]?.id);
        expect(afterChunks[0]?.text).toBe(beforeChunks[0]?.text);
        expect(afterChunks[0]?.heading).toBe(beforeChunks[0]?.heading);

        const afterFtsOrig = await store.searchFts(privateScope, {
          query: origToken,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(afterFtsOrig.hits.map((h) => ({ item_id: h.item_id, chunk_id: h.chunk_id }))).toEqual(
          beforeFtsOrig.hits.map((h) => ({ item_id: h.item_id, chunk_id: h.chunk_id })),
        );
        expect(
          (await store.searchFts(privateScope, { query: abortedToken, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT }))
            .hits,
        ).toHaveLength(0);

        expect(await searchVectors(privateScope, VEC_SURVIVOR, 10)).toEqual(beforeVecOrig);
        const afterVecAborted = await searchVectors(privateScope, VEC_OWN, 10);
        expect(afterVecAborted).toEqual(beforeVecAborted);
        expect(
          afterVecAborted.some(
            (h) => h.chunk_id === 'ch-commit-aborted-1' || h.chunk_id === 'ch-commit-aborted-2',
          ),
        ).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test('A6: mixed chunk (Private + Secure) never comes back under level-0 in chunk reads, FTS (snippet and heading), or vector hits; under level-10 it does', async () => {
    await withTempDir('olympus-store-mixed-chunk-', async (dir) => {
      const { store, searchVectors } = await openHandle(helpers, dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-mixed-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-mixed-sec',
          reason: 'verify mixed chunk is readable at level 10',
        });

        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-mixed-stretch',
          kind: 'group',
          title: 'Mixed Stretch Chat',
        });

        const purePrivToken = 'MIXED_BASELINE_PURE_PRIV_TOKEN';
        const privPartToken = 'MIXED_STRETCH_PRIV_HALF_TOKEN';
        const secPartToken = 'MIXED_STRETCH_SEC_HALF_TOKEN';
        const mixedHeading = 'MIXED_STRETCH_CONFIDENTIAL_HEADING';

        const purePriv = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-pure-priv',
          media_kind: 'text',
          title: 'Pure Private Note',
          body_text: purePrivToken,
          body_hash: 'hash-pure-priv',
          authored_at: Date.UTC(2026, 3, 2, 9, 0),
          saved_at: Date.UTC(2026, 3, 2, 9, 0),
          extract_status: 'ready',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-pure-priv',
              chunk_index: 0,
              heading: 'Public Heading',
              text: purePrivToken,
              text_hash: 'ch-hash-pure-priv',
              vector: [1, 0, 0, 0],
            }),
          ],
        });
        await settlePrivateViaJudge(store, purePriv.item_id, 'hash-pure-priv');

        const privItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-mixed-priv',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: `${privPartToken} opening line`,
          body_hash: 'hash-mixed-priv',
          authored_at: Date.UTC(2026, 3, 2, 10, 0),
          saved_at: Date.UTC(2026, 3, 2, 10, 0),
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, privItem.item_id, 'hash-mixed-priv');

        const secItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-mixed-sec',
          conversation_id: conv.id,
          media_kind: 'text',
          body_text: `${secPartToken} restricted detail`,
          body_hash: 'hash-mixed-sec',
          authored_at: Date.UTC(2026, 3, 2, 10, 1),
          saved_at: Date.UTC(2026, 3, 2, 10, 1),
          extract_status: 'ready',
        });
        const secVerdict = await store.recordJudgeVerdict({
          item_id: secItem.item_id,
          judged_hash: 'hash-mixed-sec',
          level: LEVEL_SECURE,
          judge_version: 'conformance-v1',
          model: 'synthetic-judge',
        });
        expect(secVerdict.applied).toBe(true);
        expect(secVerdict.tier).toBe(LEVEL_SECURE);

        const mixedChunkId = 'ch-mixed-stretch-0';
        const replaced = await store.replaceChunks({
          item_id: privItem.item_id,
          expected_body_hash: 'hash-mixed-priv',
          chunks: [
            makeEmbeddedChunk({
              id: mixedChunkId,
              last_item_id: secItem.item_id,
              chunk_index: 0,
              heading: mixedHeading,
              text: `${privPartToken} opening line\n${secPartToken} restricted detail`,
              text_hash: 'ch-hash-mixed-0',
              vector: [0, 1, 0, 0],
            }),
          ],
        });
        expect(replaced.applied).toBe(true);

        // Level-0 scope: mixed chunk never returns in chunk reads, FTS (snippet and heading), or vector hits.
        expect(await store.getChunksForItem(privateScope, privItem.item_id)).toHaveLength(0);
        expect(await store.getChunksForItem(privateScope, secItem.item_id)).toHaveLength(0);
        expect(await store.getChunksForItem(privateScope, purePriv.item_id)).toHaveLength(1);

        for (const query of [privPartToken, secPartToken, mixedHeading]) {
          const ftsPriv = await store.searchFts(privateScope, {
            query,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(JSON.stringify(ftsPriv)).not.toContain(secPartToken);
          expect(JSON.stringify(ftsPriv)).not.toContain(mixedHeading);
          for (const hit of ftsPriv.hits) {
            if (
              hit.chunk_id === mixedChunkId ||
              hit.item_id === privItem.item_id ||
              hit.item_id === secItem.item_id
            ) {
              expect(hit.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
              expect(hit.snippet).toBeNull();
              expect(hit.heading).toBeNull();
            }
          }
        }

        const privVecHits = await searchVectors(privateScope, VEC_OWN, 10);
        expect(
          privVecHits.some(
            (h) =>
              h.chunk_id === mixedChunkId ||
              h.item_id === privItem.item_id ||
              h.item_id === secItem.item_id,
          ),
        ).toBe(false);
        expect((await searchVectors(privateScope, VEC_SURVIVOR, 10)).some((h) => h.chunk_id === 'ch-pure-priv')).toBe(
          true,
        );

        // Level-10 scope: mixed chunk returns in chunk reads, FTS (with snippet and heading), and vector hits.
        const secChunks = await store.getChunksForItem(elevatedScope, privItem.item_id);
        expect(secChunks).toHaveLength(1);
        expect(secChunks[0]?.id).toBe(mixedChunkId);
        expect(secChunks[0]?.heading).toBe(mixedHeading);
        expect(secChunks[0]?.text).toContain(secPartToken);

        const ftsSec = await store.searchFts(elevatedScope, {
          query: secPartToken,
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        const secHit = ftsSec.hits.find(
          (h) => h.chunk_id === mixedChunkId || h.item_id === privItem.item_id,
        );
        expect(secHit).toBeDefined();
        expect(secHit?.snippet).not.toBeNull();
        expect(secHit?.heading).toBe(mixedHeading);

        const secVecHits = await searchVectors(elevatedScope, VEC_OWN, 10);
        expect(secVecHits.some((h) => h.chunk_id === mixedChunkId && h.score > 0.9)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('A6: Secret is gone (content write) — no chunk holding the item text exists and no FTS or vector query finds its unique token', async () => {
    await withTempDir('olympus-store-secret-gone-write-', async (dir) => {
      const handle = await openHandle(helpers, dir, makeOptions());
      try {
        const uniqueToken = 'SECRET_GONE_WRITE_TOKEN_7391';
        const fx = await seedSecretGoneFixture(
          handle,
          helpers,
          'sg-write',
          uniqueToken,
          'SECRET_GONE_WRITE_SURVIVOR_1042',
          Date.UTC(2026, 3, 3, 9, 0),
        );

        const secretWrite = await handle.store.upsertItem({
          account_id: fx.accountId,
          source: 'synthetic-source',
          external_id: 'ext-sg-write-target',
          conversation_id: fx.convId,
          media_kind: 'text',
          title: `Key ${SCRIPTED_SECRET_CANARY}`,
          body_text: `${uniqueToken} ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'hash-sg-write-secret',
          authored_at: Date.UTC(2026, 3, 3, 9, 0) + 2000,
          saved_at: Date.UTC(2026, 3, 3, 9, 0) + 2000,
          extract_status: 'ready',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-sg-write-secret-attempt',
              chunk_index: 0,
              text: `${uniqueToken} ${SCRIPTED_SECRET_CANARY}`,
              text_hash: 'ch-hash-sg-write-secret',
              vector: [0, 1, 0, 0],
            }),
          ],
        });
        expect(secretWrite.tier).toBe(LEVEL_SECRET);
        expect(secretWrite.secret_detected).toBe(true);
        expect(secretWrite.purged_derived).toBe(true);

        const scopes = [
          createPrivateReadScope('conformance-sg-write-priv'),
          createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-sg-write-sec',
            reason: 'verify Secret chunks and vectors are physically gone after content write',
          }),
        ];
        await assertSecretPurged(
          handle,
          fx,
          scopes,
          [uniqueToken, SCRIPTED_SECRET_CANARY],
          ['ch-sg-write-secret-attempt'],
        );
      } finally {
        await handle.store.close();
      }
    });
  });

  test('A6: Secret is gone (rescreenItem) — no chunk holding the item text exists and no FTS or vector query finds its unique token', async () => {
    await withTempDir('olympus-store-secret-gone-rescreen-', async (dir) => {
      const uniqueToken = 'SECRET_GONE_RESCREEN_TOKEN_8429';
      let fx!: SecretGoneFixture;

      const handleV1 = await openHandle(helpers, dir, {
        secretScreen: createScriptedSecretScreen('SECRET_GONE_RESCREEN_V1_ONLY', 'scripted-v1'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        fx = await seedSecretGoneFixture(
          handleV1,
          helpers,
          'sg-rescreen',
          uniqueToken,
          'SECRET_GONE_RESCREEN_SURVIVOR_2055',
          Date.UTC(2026, 3, 4, 9, 0),
        );
      } finally {
        await handleV1.store.close();
      }

      const handleV2 = await openHandle(helpers, dir, {
        secretScreen: createScriptedSecretScreen(uniqueToken, 'scripted-v2'),
        limits: Object.freeze({ ...DEFAULT_LIMITS }),
      });
      try {
        const res = await handleV2.store.rescreenItem(fx.targetId);
        expect(res.applied).toBe(true);
        expect(res.tier).toBe(LEVEL_SECRET);
        expect(res.tier_source).toBe('secret_screen');
        expect(res.secret_detected).toBe(true);
        expect(res.purged_derived).toBe(true);

        const scopes = [
          createPrivateReadScope('conformance-sg-rescreen-priv'),
          createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-sg-rescreen-sec',
            reason: 'verify Secret chunks and vectors are physically gone after rescreenItem',
          }),
        ];
        await assertSecretPurged(handleV2, fx, scopes, [uniqueToken], []);
      } finally {
        await handleV2.store.close();
      }
    });
  });
}
