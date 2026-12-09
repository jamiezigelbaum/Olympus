// Isolation, no-side-doors, mixed-chunk, and Secret-purge conformance cases for Store
// (L0 Amendments 6 & 9). Split from conformance/store.ts to stay well under 800 lines.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { ChunkMemberInput, Store, UpsertChunkInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type ReadScope,
} from '../src/types.ts';
import { STORE_CONTRACT_METHODS, assertNoSideDoors } from './no-side-doors.ts';
import {
  SCRIPTED_SECRET_CANARY,
  createScriptedSecretScreen,
  type StoreFactory,
  type StoreFactoryOptions,
} from './store.ts';

export interface StoreIsolationHelpers {
  readonly label: string;
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
}

const VEC_SURVIVOR = new Float32Array([1, 0, 0, 0]);
const VEC_OWN = new Float32Array([0, 1, 0, 0]);
const VEC_STRETCH = new Float32Array([0, 0, 1, 0]);

export function toFloat32Bytes(values: readonly number[]): Uint8Array {
  const f32 = new Float32Array(values);
  return new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
}

export function makeEmbeddedChunk(params: {
  readonly id: string;
  readonly chunk_index: number;
  readonly text: string;
  readonly text_hash: string;
  readonly heading?: string | null;
  readonly last_item_id?: string | null;
  readonly vector: readonly number[];
  readonly members?: readonly ChunkMemberInput[];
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
    ...(params.members !== undefined ? { members: params.members } : {}),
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
  store: Store,
  helpers: StoreIsolationHelpers,
  prefix: string,
  uniqueToken: string,
  survivorToken: string,
  baseTs: number,
): Promise<SecretGoneFixture> {
  const accountId = await helpers.seedAccount(store);
  await store.setActiveIndexVersion('v1');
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
        members: [
          { item_id: anchor.item_id, body_hash: `hash-${prefix}-anchor` },
          { item_id: target.item_id, body_hash: `hash-${prefix}-target-v1` },
        ],
      }),
    ],
  });
  expect(stretchRes.applied).toBe(true);

  const privateScope = createPrivateReadScope(`conformance-${prefix}-pre`);
  expect(
    await store.getChunksForItem(privateScope, target.item_id, {
      limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
    }),
  ).toHaveLength(1);
  expect(
    await store.getChunksForItem(privateScope, anchor.item_id, {
      limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
    }),
  ).toHaveLength(1);
  const preFts = await store.searchFts(privateScope, {
    query: uniqueToken,
    limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
  });
  expect(preFts.hits.length).toBeGreaterThanOrEqual(1);
  const preOwnVec = await store.searchVectors(privateScope, { vector: VEC_OWN, limit: 10 });
  expect(preOwnVec.hits.some((h) => h.chunk_id === ownChunkId)).toBe(true);
  const preStretchVec = await store.searchVectors(privateScope, {
    vector: VEC_STRETCH,
    limit: 10,
  });
  expect(preStretchVec.hits.some((h) => h.chunk_id === stretchChunkId)).toBe(true);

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
  store: Store,
  fx: SecretGoneFixture,
  scopes: readonly ReadScope[],
  forbiddenTokens: readonly string[],
  forbiddenChunkIds: readonly string[],
): Promise<void> {
  const bannedChunkSet = new Set([fx.ownChunkId, fx.stretchChunkId, ...forbiddenChunkIds]);

  for (const scope of scopes) {
    expect(await store.getItem(scope, fx.targetId)).toBeNull();
    expect(
      await store.getChunksForItem(scope, fx.targetId, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
    ).toHaveLength(0);

    const anchorChunks = await store.getChunksForItem(scope, fx.anchorId, {
      limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
    });
    const leakedInAnchor = anchorChunks.some(
      (c) =>
        bannedChunkSet.has(c.id) ||
        c.last_item_id === fx.targetId ||
        forbiddenTokens.some((tok) => c.text.includes(tok)),
    );
    expect(leakedInAnchor).toBe(false);

    for (const tok of forbiddenTokens) {
      const ftsRes = await store.searchFts(scope, {
        query: tok,
        limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
      });
      expect(ftsRes.hits).toHaveLength(0);
    }

    for (const qv of [VEC_OWN, VEC_STRETCH]) {
      const vecRes = await store.searchVectors(scope, { vector: qv, limit: 10 });
      const leakedVec = vecRes.hits.some(
        (h) => h.item_id === fx.targetId || bannedChunkSet.has(h.chunk_id),
      );
      expect(leakedVec).toBe(false);
    }

    expect(
      await store.getChunksForItem(scope, fx.survivorId, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
    ).toHaveLength(1);
    const survivorVec = await store.searchVectors(scope, { vector: VEC_SURVIVOR, limit: 10 });
    expect(survivorVec.hits.some((h) => h.chunk_id === fx.survivorChunkId)).toBe(true);
  }
}

export function registerStoreIsolationConformance(helpers: StoreIsolationHelpers): void {
  const { label, makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A6: no side doors — exposes only frozen Store methods and no db, vector index, or extra' +
      ' function handles',
    async () => {
      await withTempDir('olympus-store-no-side-doors-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          assertNoSideDoors(store, STORE_CONTRACT_METHODS, label);
          const accounts = await store.listAccounts();
          expect(Array.isArray(accounts)).toBe(true);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A6: caches change only after commit — a failed replaceChunks leaves FTS and vector' +
      ' results equal to before',
    async () => {
      await withTempDir('olympus-store-commit-guard-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          await store.setActiveIndexVersion('v1');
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

          const beforeChunks = await store.getChunksForItem(privateScope, item.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(beforeChunks).toHaveLength(1);
          const beforeFtsOrig = await store.searchFts(privateScope, {
            query: origToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(beforeFtsOrig.hits.some((h) => h.item_id === item.item_id)).toBe(true);
          const beforeFtsAborted = await store.searchFts(privateScope, {
            query: abortedToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(beforeFtsAborted.hits).toHaveLength(0);
          const beforeVecOrig = await store.searchVectors(privateScope, {
            vector: VEC_SURVIVOR,
            limit: 10,
          });
          expect(beforeVecOrig.hits.some((h) => h.item_id === item.item_id)).toBe(true);
          const beforeVecAborted = await store.searchVectors(privateScope, {
            vector: VEC_OWN,
            limit: 10,
          });

          // Two chunks sharing (item_id, '', chunk_index=0) violate idx_chunks_identity.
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

          const afterChunks = await store.getChunksForItem(privateScope, item.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(afterChunks).toHaveLength(1);
          expect(afterChunks[0]?.id).toBe(beforeChunks[0]?.id);
          expect(afterChunks[0]?.text).toBe(beforeChunks[0]?.text);
          expect(afterChunks[0]?.heading).toBe(beforeChunks[0]?.heading);

          const afterFtsOrig = await store.searchFts(privateScope, {
            query: origToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(
            afterFtsOrig.hits.map((h) => ({ item_id: h.item_id, chunk_id: h.chunk_id })),
          ).toEqual(beforeFtsOrig.hits.map((h) => ({ item_id: h.item_id, chunk_id: h.chunk_id })));
          const afterFtsAborted = await store.searchFts(privateScope, {
            query: abortedToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(afterFtsAborted.hits).toHaveLength(0);

          const afterVecOrig = await store.searchVectors(privateScope, {
            vector: VEC_SURVIVOR,
            limit: 10,
          });
          expect(afterVecOrig).toEqual(beforeVecOrig);
          const afterVecAborted = await store.searchVectors(privateScope, {
            vector: VEC_OWN,
            limit: 10,
          });
          expect(afterVecAborted).toEqual(beforeVecAborted);
          const abortedHit = afterVecAborted.hits.some(
            (h) => h.chunk_id === 'ch-commit-aborted-1' || h.chunk_id === 'ch-commit-aborted-2',
          );
          expect(abortedHit).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A6/A9: mixed chunk (Private + Secure) is withheld at level-0 with no' +
      ' text/snippet/heading, readable at level-10; pure Private returns text at both',
    async () => {
      await withTempDir('olympus-store-mixed-chunk-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          await store.setActiveIndexVersion('v1');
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
                members: [
                  { item_id: privItem.item_id, body_hash: 'hash-mixed-priv' },
                  { item_id: secItem.item_id, body_hash: 'hash-mixed-sec' },
                ],
              }),
            ],
          });
          expect(replaced.applied).toBe(true);

          // Level-0 scope: getChunksForItem returns no mixed chunk; pure Private returns text.
          expect(
            await store.getChunksForItem(privateScope, privItem.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          expect(
            await store.getChunksForItem(privateScope, secItem.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const privPureChunks = await store.getChunksForItem(privateScope, purePriv.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(privPureChunks).toHaveLength(1);
          expect(privPureChunks[0]?.text).toBe(purePrivToken);

          // Level-0 searchFts returns the mixed chunk with tier >= Secure, content_withheld: true,
          // and never text, snippet, or heading anywhere in the serialized result.
          for (const query of [privPartToken, secPartToken]) {
            const ftsPriv = await store.searchFts(privateScope, {
              query,
              limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
            });
            const serialized = JSON.stringify(ftsPriv);
            expect(serialized).not.toContain(privPartToken);
            expect(serialized).not.toContain(secPartToken);
            expect(serialized).not.toContain(mixedHeading);
            const hit = ftsPriv.hits.find((h) => h.chunk_id === mixedChunkId);
            expect(hit).toBeDefined();
            expect(hit!.item_id).toBe(privItem.item_id);
            expect(hit!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
            expect(hit!.content_withheld).toBe(true);
            expect(hit!.snippet).toBeNull();
            expect(hit!.heading).toBeNull();
          }

          const ftsHeadingPriv = await store.searchFts(privateScope, {
            query: mixedHeading,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const serializedHeading = JSON.stringify(ftsHeadingPriv);
          expect(serializedHeading).not.toContain(privPartToken);
          expect(serializedHeading).not.toContain(secPartToken);
          expect(serializedHeading).not.toContain(mixedHeading);
          for (const hit of ftsHeadingPriv.hits) {
            if (hit.chunk_id === mixedChunkId) {
              expect(hit.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
              expect(hit.content_withheld).toBe(true);
              expect(hit.snippet).toBeNull();
              expect(hit.heading).toBeNull();
            }
          }

          // Pure Private chunk returns content in FTS at Private scope.
          const pureFtsPriv = await store.searchFts(privateScope, {
            query: purePrivToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const pureFtsPrivHit = pureFtsPriv.hits.find((h) => h.chunk_id === 'ch-pure-priv');
          expect(pureFtsPrivHit).toBeDefined();
          expect(pureFtsPrivHit!.tier).toBe(LEVEL_PRIVATE);
          expect(pureFtsPrivHit!.content_withheld).toBe(false);
          expect(pureFtsPrivHit!.snippet).not.toBeNull();
          expect(pureFtsPrivHit!.snippet!).toContain(purePrivToken);
          expect(pureFtsPrivHit!.heading).toBe('Public Heading');

          // Level-0 searchVectors returns the mixed chunk with tier >= Secure,
          // content_withheld: true, and never text, snippet, or heading.
          const privVecRes = await store.searchVectors(privateScope, {
            vector: VEC_OWN,
            limit: 10,
          });
          const serializedVec = JSON.stringify(privVecRes);
          expect(serializedVec).not.toContain(privPartToken);
          expect(serializedVec).not.toContain(secPartToken);
          expect(serializedVec).not.toContain(mixedHeading);
          const privVecMixed = privVecRes.hits.find((h) => h.chunk_id === mixedChunkId);
          expect(privVecMixed).toBeDefined();
          expect(privVecMixed!.item_id).toBe(privItem.item_id);
          expect(privVecMixed!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
          expect(privVecMixed!.content_withheld).toBe(true);
          expect(privVecMixed!.score).toBeGreaterThan(0.9);
          expect('text' in privVecMixed!).toBe(false);
          expect(privVecMixed!.snippet).toBeNull();
          expect(privVecMixed!.heading).toBeNull();

          const privVecPure = await store.searchVectors(privateScope, {
            vector: VEC_SURVIVOR,
            limit: 10,
          });
          const pureVecPrivHit = privVecPure.hits.find((h) => h.chunk_id === 'ch-pure-priv');
          expect(pureVecPrivHit).toBeDefined();
          expect(pureVecPrivHit!.tier).toBe(LEVEL_PRIVATE);
          expect(pureVecPrivHit!.content_withheld).toBe(false);

          // Level-10 scope: mixed chunk returns with content; pure Private also returns text.
          const secChunks = await store.getChunksForItem(elevatedScope, privItem.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(secChunks).toHaveLength(1);
          expect(secChunks[0]?.id).toBe(mixedChunkId);
          expect(secChunks[0]?.heading).toBe(mixedHeading);
          expect(secChunks[0]?.text).toContain(privPartToken);
          expect(secChunks[0]?.text).toContain(secPartToken);

          const secPureChunks = await store.getChunksForItem(elevatedScope, purePriv.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(secPureChunks).toHaveLength(1);
          expect(secPureChunks[0]?.text).toBe(purePrivToken);

          const ftsSec = await store.searchFts(elevatedScope, {
            query: secPartToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const secHit = ftsSec.hits.find((h) => h.chunk_id === mixedChunkId);
          expect(secHit).toBeDefined();
          expect(secHit!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
          expect(secHit!.content_withheld).toBe(false);
          expect(secHit!.snippet).not.toBeNull();
          expect(secHit!.heading).toBe(mixedHeading);

          const pureFtsSec = await store.searchFts(elevatedScope, {
            query: purePrivToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          const pureFtsSecHit = pureFtsSec.hits.find((h) => h.chunk_id === 'ch-pure-priv');
          expect(pureFtsSecHit).toBeDefined();
          expect(pureFtsSecHit!.tier).toBe(LEVEL_PRIVATE);
          expect(pureFtsSecHit!.content_withheld).toBe(false);
          expect(pureFtsSecHit!.snippet).not.toBeNull();
          expect(pureFtsSecHit!.snippet!).toContain(purePrivToken);

          const secVecRes = await store.searchVectors(elevatedScope, {
            vector: VEC_OWN,
            limit: 10,
          });
          const secVecHit = secVecRes.hits.find((h) => h.chunk_id === mixedChunkId);
          expect(secVecHit).toBeDefined();
          expect(secVecHit!.tier).toBeGreaterThanOrEqual(LEVEL_SECURE);
          expect(secVecHit!.content_withheld).toBe(false);
          expect(secVecHit!.score).toBeGreaterThan(0.9);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A6: Secret is gone (content write) — no chunk holding the item text exists and no FTS' +
      ' or vector query finds its unique token',
    async () => {
      await withTempDir('olympus-store-secret-gone-write-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const uniqueToken = 'SECRET_GONE_WRITE_TOKEN_7391';
          const fx = await seedSecretGoneFixture(
            store,
            helpers,
            'sg-write',
            uniqueToken,
            'SECRET_GONE_WRITE_SURVIVOR_1042',
            Date.UTC(2026, 3, 3, 9, 0),
          );

          const secretWrite = await store.upsertItem({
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
            store,
            fx,
            scopes,
            [uniqueToken, SCRIPTED_SECRET_CANARY],
            ['ch-sg-write-secret-attempt'],
          );
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A6: Secret is gone (rescreenItem) — no chunk holding the item text exists and no FTS' +
      ' or vector query finds its unique token',
    async () => {
      await withTempDir('olympus-store-secret-gone-rescreen-', async (dir) => {
        const uniqueToken = 'SECRET_GONE_RESCREEN_TOKEN_8429';
        let fx!: SecretGoneFixture;

        const storeV1 = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen('SECRET_GONE_RESCREEN_V1_ONLY', 'scripted-v1'),
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
        });
        try {
          fx = await seedSecretGoneFixture(
            storeV1,
            helpers,
            'sg-rescreen',
            uniqueToken,
            'SECRET_GONE_RESCREEN_SURVIVOR_2055',
            Date.UTC(2026, 3, 4, 9, 0),
          );
        } finally {
          await storeV1.close();
        }

        const storeV2 = await makeStore(dir, {
          secretScreen: createScriptedSecretScreen(uniqueToken, 'scripted-v2'),
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
        });
        try {
          const res = await storeV2.rescreenItem(fx.targetId);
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
          await assertSecretPurged(storeV2, fx, scopes, [uniqueToken], []);
        } finally {
          await storeV2.close();
        }
      });
    },
  );
}
