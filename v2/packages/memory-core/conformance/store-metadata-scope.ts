// Metadata-only ReadScope and ScopedItem.body_chars conformance suite for Store
// (L0 Amendment 30, parts A & B).
// Generated from `contracts/store.ts`'s own list of methods taking a `ReadScope`, so any new
// scoped read method added later is covered or the suite fails.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  isMintedReadScope,
  secureUnitKey,
  type ReadScope,
} from '../src/types.ts';
import {
  SHARED_META_SEARCH_TOKEN,
  assertNoContentMarkers,
  blankScopedItem,
  seedMetadataScopeArchive,
  type MetadataScopeArchive,
} from './store-metadata-scope-fixture.ts';
import { expectByteIdentical, QUERY_VEC } from './store-scope-units-fixture.ts';
import { extractScopedStoreMethods } from './store-scope-units.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';

type ScopedStoreMethodName = {
  [K in keyof Store]: Parameters<Store[K]> extends [ReadScope, ...unknown[]] ? K : never;
}[keyof Store];

interface MetadataMethodContext {
  readonly store: Store;
  readonly fx: MetadataScopeArchive;
  readonly meta: ReadScope;
  readonly priv: ReadScope;
}

interface MetadataMethodSpec {
  readonly verify: (ctx: MetadataMethodContext) => Promise<void>;
  readonly callWithForged: (
    store: Store,
    forged: ReadScope,
    fx: MetadataScopeArchive,
  ) => Promise<unknown>;
}

const METADATA_METHOD_SPECS: Record<ScopedStoreMethodName, MetadataMethodSpec> = {
  getItem: {
    async verify({ store, fx, meta, priv }) {
      for (const id of fx.allItemIds) {
        const [rMeta, rPriv] = await Promise.all([
          store.getItem(meta, id),
          store.getItem(priv, id),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `getItem(${id})`);
        expect(rMeta).not.toBeNull();
        expect(rMeta?.content_withheld).toBe(true);
        expect(rMeta?.body_text).toBeNull();
        expectByteIdentical(rMeta, rPriv ? blankScopedItem(rPriv) : null);
      }
    },
    callWithForged: (store, forged, fx) => store.getItem(forged, fx.privDocId),
  },

  explainItemLevel: {
    async verify({ store, fx, meta, priv }) {
      for (const id of fx.allItemIds) {
        const [rMeta, rPriv, gMeta] = await Promise.all([
          store.explainItemLevel(meta, id),
          store.explainItemLevel(priv, id),
          store.getItem(meta, id),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `explainItemLevel(${id})`);
        expect(rMeta === null).toBe(gMeta === null);
        expectByteIdentical(rMeta, rPriv);
      }
    },
    callWithForged: (store, forged, fx) => store.explainItemLevel(forged, fx.privDocId),
  },

  getItems: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.getItems(meta, fx.allItemIds),
        store.getItems(priv, fx.allItemIds),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'getItems');
      expect(rMeta.every((row) => row.content_withheld && row.body_text === null)).toBe(true);
      expectByteIdentical(rMeta, rPriv.map(blankScopedItem));
    },
    callWithForged: (store, forged, fx) => store.getItems(forged, [fx.privDocId]),
  },

  listItems: {
    async verify({ store, fx, meta, priv }) {
      const fullQuery = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      const [rMetaFull, rPrivFull] = await Promise.all([
        store.listItems(meta, fullQuery),
        store.listItems(priv, fullQuery),
      ]);
      assertNoContentMarkers(rMetaFull, fx.allContentMarkers, 'listItems(full)');
      expect(rMetaFull.omitted_secure_count).toBe(rPrivFull.omitted_secure_count);
      expect(rMetaFull.total_matching).toBe(rPrivFull.total_matching);
      expect(rMetaFull.items.every((row) => row.content_withheld && row.body_text === null)).toBe(
        true,
      );
      expectByteIdentical(rMetaFull, {
        ...rPrivFull,
        items: rPrivFull.items.map(blankScopedItem),
      });

      let cursor: string | undefined;
      let pages = 0;
      while (pages < 10) {
        const pageQuery = { limit: 2, ...(cursor !== undefined ? { cursor } : {}) };
        const [rMetaPage, rPrivPage] = await Promise.all([
          store.listItems(meta, pageQuery),
          store.listItems(priv, pageQuery),
        ]);
        assertNoContentMarkers(rMetaPage, fx.allContentMarkers, `listItems(page ${pages})`);
        expectByteIdentical(rMetaPage, {
          ...rPrivPage,
          items: rPrivPage.items.map(blankScopedItem),
        });
        pages += 1;
        if (rPrivPage.next_cursor === null) break;
        cursor = rPrivPage.next_cursor;
      }
      expect(pages).toBeGreaterThanOrEqual(3);
    },
    callWithForged: (store, forged) => store.listItems(forged, { limit: 10 }),
  },

  listConversations: {
    async verify({ store, fx, meta, priv }) {
      for (const limit of [DEFAULT_LIMITS.LIST_DEFAULT_LIMIT, 1]) {
        const [rMeta, rPriv] = await Promise.all([
          store.listConversations(meta, { limit }),
          store.listConversations(priv, { limit }),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `listConversations(limit=${limit})`);
        expectByteIdentical(rMeta, rPriv);
      }
    },
    callWithForged: (store, forged) => store.listConversations(forged, { limit: 10 }),
  },

  listFolders: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.listFolders(meta, { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT }),
        store.listFolders(priv, { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT }),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'listFolders');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged) => store.listFolders(forged, { limit: 10 }),
  },

  countItems: {
    async verify({ store, fx, meta, priv }) {
      for (const groupBy of [undefined, 'source', 'chat', 'folder'] as const) {
        const [rMeta, rPriv] = await Promise.all([
          store.countItems(meta, {}, groupBy),
          store.countItems(priv, {}, groupBy),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `countItems(${String(groupBy)})`);
        expectByteIdentical(rMeta, rPriv);
      }
    },
    callWithForged: (store, forged) => store.countItems(forged, {}),
  },

  getConversationWindow: {
    async verify({ store, fx, meta, priv }) {
      for (const convId of [fx.convMixedId, fx.convPrivId]) {
        const [rMeta, rPriv] = await Promise.all([
          store.getConversationWindow(meta, convId, 20),
          store.getConversationWindow(priv, convId, 20),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `getConversationWindow(${convId})`);
        expect(rMeta.every((row) => row.content_withheld && row.body_text === null)).toBe(true);
        expectByteIdentical(rMeta, rPriv.map(blankScopedItem));
      }
    },
    callWithForged: (store, forged, fx) => store.getConversationWindow(forged, fx.convPrivId, 10),
  },

  getChunksForItem: {
    async verify({ store, fx, meta, priv }) {
      const chunkWindow = { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT };
      let sawPrivateChunks = false;
      for (const itemId of fx.chunkedItemIds) {
        const [rMeta, rPriv] = await Promise.all([
          store.getChunksForItem(meta, itemId, chunkWindow),
          store.getChunksForItem(priv, itemId, chunkWindow),
        ]);
        assertNoContentMarkers(rMeta, fx.allContentMarkers, `getChunksForItem(${itemId})`);
        expect(rMeta).toEqual([]);
        if (rPriv.length > 0) sawPrivateChunks = true;
      }
      expect(sawPrivateChunks).toBe(true);
    },
    callWithForged: (store, forged, fx) =>
      store.getChunksForItem(forged, fx.privDocId, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
  },

  searchFts: {
    async verify({ store, fx, meta, priv }) {
      const fullQuery = {
        query: SHARED_META_SEARCH_TOKEN,
        limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
      };
      const [rMeta, rPriv] = await Promise.all([
        store.searchFts(meta, fullQuery),
        store.searchFts(priv, fullQuery),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'searchFts(full)');
      expect(rPriv.hits.some((h) => !h.content_withheld && h.snippet !== null)).toBe(true);
      expect(
        rMeta.hits.every((h) => h.content_withheld && h.snippet === null && h.heading === null),
      ).toBe(true);
      expectByteIdentical(rMeta, {
        ...rPriv,
        hits: rPriv.hits.map((h) => ({
          ...h,
          heading: null,
          snippet: null,
          content_withheld: true,
        })),
      });

      let cursor: string | undefined;
      let pages = 0;
      while (pages < 10) {
        const pageQuery = {
          query: SHARED_META_SEARCH_TOKEN,
          limit: 2,
          ...(cursor !== undefined ? { cursor } : {}),
        };
        const [rMetaPage, rPrivPage] = await Promise.all([
          store.searchFts(meta, pageQuery),
          store.searchFts(priv, pageQuery),
        ]);
        assertNoContentMarkers(rMetaPage, fx.allContentMarkers, `searchFts(page ${pages})`);
        expectByteIdentical(rMetaPage, {
          ...rPrivPage,
          hits: rPrivPage.hits.map((h) => ({
            ...h,
            heading: null,
            snippet: null,
            content_withheld: true,
          })),
        });
        pages += 1;
        if (rPrivPage.next_cursor === undefined) break;
        cursor = rPrivPage.next_cursor;
      }
    },
    callWithForged: (store, forged) =>
      store.searchFts(forged, { query: SHARED_META_SEARCH_TOKEN, limit: 10 }),
  },

  searchVectors: {
    async verify({ store, fx, meta, priv }) {
      const query = { vector: QUERY_VEC, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT };
      const [rMeta, rPriv] = await Promise.all([
        store.searchVectors(meta, query),
        store.searchVectors(priv, query),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'searchVectors');
      expect(rPriv.hits.some((h) => !h.content_withheld && h.snippet !== null)).toBe(true);
      expect(
        rMeta.hits.every((h) => h.content_withheld && h.snippet === null && h.heading === null),
      ).toBe(true);
      expectByteIdentical(rMeta, {
        ...rPriv,
        hits: rPriv.hits.map((h) => ({
          ...h,
          heading: null,
          snippet: null,
          content_withheld: true,
        })),
      });
    },
    callWithForged: (store, forged) =>
      store.searchVectors(forged, { vector: QUERY_VEC, limit: 10 }),
  },

  searchTitles: {
    async verify({ store, fx, meta, priv }) {
      const query = { query: 'A30_META_TITLE', limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT };
      const [rMeta, rPriv] = await Promise.all([
        store.searchTitles(meta, query),
        store.searchTitles(priv, query),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'searchTitles');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged) =>
      store.searchTitles(forged, { query: 'A30_META_TITLE', limit: 10 }),
  },

  countSearchMatches: {
    async verify({ store, fx, meta, priv }) {
      const query = { query: SHARED_META_SEARCH_TOKEN };
      const [rMeta, rPriv] = await Promise.all([
        store.countSearchMatches(meta, query),
        store.countSearchMatches(priv, query),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'countSearchMatches');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged) =>
      store.countSearchMatches(forged, { query: SHARED_META_SEARCH_TOKEN }),
  },

  searchNames: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.searchNames(meta, 'A30_META', 20),
        store.searchNames(priv, 'A30_META', 20),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'searchNames');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged) => store.searchNames(forged, 'A30_META'),
  },

  getReplyEdges: {
    async verify({ store, fx, meta, priv }) {
      const edgeIds = [fx.convMixedPrivId, fx.convPrivReplyId];
      const perItem = DEFAULT_LIMITS.READ_MAX_ITEMS;
      const [rMeta, rPriv] = await Promise.all([
        store.getReplyEdges(meta, edgeIds, perItem),
        store.getReplyEdges(priv, edgeIds, perItem),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'getReplyEdges');
      expect(rPriv.some((e) => !e.content_withheld)).toBe(true);
      expect(rMeta.every((e) => e.content_withheld)).toBe(true);
      expectByteIdentical(
        rMeta,
        rPriv.map((e) => ({ ...e, content_withheld: true })),
      );
    },
    callWithForged: (store, forged, fx) =>
      store.getReplyEdges(forged, [fx.convPrivReplyId], DEFAULT_LIMITS.READ_MAX_ITEMS),
  },

  getItemAttachments: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.getItemAttachments(meta, fx.allItemIds),
        store.getItemAttachments(priv, fx.allItemIds),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'getItemAttachments');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged, fx) => store.getItemAttachments(forged, [fx.privDocId]),
  },

  getCoverageStats: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.getCoverageStats(meta),
        store.getCoverageStats(priv),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'getCoverageStats');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged) => store.getCoverageStats(forged),
  },

  getCoverageStatsForItems: {
    async verify({ store, fx, meta, priv }) {
      const [rMeta, rPriv] = await Promise.all([
        store.getCoverageStatsForItems(meta, fx.allItemIds),
        store.getCoverageStatsForItems(priv, fx.allItemIds),
      ]);
      assertNoContentMarkers(rMeta, fx.allContentMarkers, 'getCoverageStatsForItems');
      expectByteIdentical(rMeta, rPriv);
    },
    callWithForged: (store, forged, fx) => store.getCoverageStatsForItems(forged, [fx.privDocId]),
  },
};

export function registerStoreMetadataScopeConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;
  const contractScopedMethods = extractScopedStoreMethods();

  test('A30/AB: metadata-scope conformance covers every Store method taking ReadScope', () => {
    expect(contractScopedMethods.length).toBeGreaterThan(0);
    expect([...Object.keys(METADATA_METHOD_SPECS)].sort()).toEqual(
      [...contractScopedMethods].sort(),
    );
  });

  for (const methodName of contractScopedMethods) {
    test(`A30/B: Store.${methodName} under metadata scope leaks no content and matches Private with content blanked`, async () => {
      const spec = METADATA_METHOD_SPECS[methodName as ScopedStoreMethodName];
      if (!spec) {
        throw new Error(`Missing metadata-scope conformance case for Store.${methodName}`);
      }
      await withTempDir(`olympus-store-a30-meta-${methodName}-`, async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const fx = await seedMetadataScopeArchive(store, helpers);
          const meta = createMetadataReadScope(`a30-meta-${methodName}`);
          const priv = createPrivateReadScope(`a30-priv-${methodName}`);
          await spec.verify({ store, fx, meta, priv });
        } finally {
          await store.close();
        }
      });
    });
  }

  test('A30/A: ScopedItem.body_chars equals stored JS string length across all scopes, astral chars, updates, and purges', async () => {
    await withTempDir('olympus-store-a30-body-chars-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const baseTs = Date.UTC(2026, 11, 9, 8, 30);

        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a30-body-chars',
          kind: 'dm',
          title: 'Body Chars Chat',
        });

        // Non-BMP characters (surrogate pairs): JS .length > code points and < UTF-8 bytes.
        const astralPriv = 'Lead 🌍🚀 clef 𝄞 deseret 𐐷 café tail';
        const astralSecIn = 'Restricted 🔐🧪 treble 𝄞 alpha';
        const astralSecOut = 'Withheld 🛡️🔭 violin 𝄞 omega 🪐';
        const astralChatSec = 'Chat secure 📡🛰️ note 𝄞';

        expect(astralPriv.length).toBeGreaterThan([...astralPriv].length);
        expect(astralPriv.length).toBeLessThan(Buffer.byteLength(astralPriv, 'utf8'));

        const privItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-priv',
          media_kind: 'document',
          title: 'Astral Private',
          body_text: astralPriv,
          body_hash: 'h-bc-priv-1',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, privItem.item_id, 'h-bc-priv-1');

        const secInItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-sec-in',
          media_kind: 'document',
          title: 'Astral Secure In',
          body_text: astralSecIn,
          body_hash: 'h-bc-sec-in',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({
          item_id: secInItem.item_id,
          judged_hash: 'h-bc-sec-in',
          level: LEVEL_SECURE,
          judge_version: 'conformance-a30',
          model: 'synthetic-judge',
        });

        const secOutItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-sec-out',
          media_kind: 'document',
          title: 'Astral Secure Out',
          body_text: astralSecOut,
          body_hash: 'h-bc-sec-out',
          authored_at: baseTs + 3000,
          saved_at: baseTs + 3000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({
          item_id: secOutItem.item_id,
          judged_hash: 'h-bc-sec-out',
          level: LEVEL_SECURE,
          judge_version: 'conformance-a30',
          model: 'synthetic-judge',
        });

        const chatSecItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-chat-sec',
          conversation_id: conv.id,
          media_kind: 'text',
          title: 'Astral Chat Secure',
          body_text: astralChatSec,
          body_hash: 'h-bc-chat-sec',
          authored_at: baseTs + 4000,
          saved_at: baseTs + 4000,
          extract_status: 'ready',
        });
        await store.recordJudgeVerdict({
          item_id: chatSecItem.item_id,
          judged_hash: 'h-bc-chat-sec',
          level: LEVEL_SECURE,
          judge_version: 'conformance-a30',
          model: 'synthetic-judge',
        });

        const noTextItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-empty',
          media_kind: 'document',
          title: 'No Text Yet',
          body_text: null,
          body_hash: null,
          authored_at: baseTs + 5000,
          saved_at: baseTs + 5000,
          extract_status: 'pending',
        });

        const metaScope = createMetadataReadScope('a30-bc-meta');
        const privScope = createPrivateReadScope('a30-bc-priv');
        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a30-bc-sec',
          reason: 'verify body_chars at Secure scope',
        });
        const unitScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a30-bc-units',
          reason: 'verify body_chars at unit-scoped Secure scope',
          secureUnits: new Set([secureUnitKey({ id: secInItem.item_id, conversation_id: null })]),
        });
        const allScopes = [metaScope, privScope, secScope, unitScope];

        const expectedLengths = new Map<string, number>([
          [privItem.item_id, astralPriv.length],
          [secInItem.item_id, astralSecIn.length],
          [secOutItem.item_id, astralSecOut.length],
          [chatSecItem.item_id, astralChatSec.length],
          [noTextItem.item_id, 0],
        ]);
        const allIds = [...expectedLengths.keys()];

        for (const scope of allScopes) {
          for (const [id, expectedLen] of expectedLengths) {
            const single = await store.getItem(scope, id);
            expect(single?.body_chars).toBe(expectedLen);
          }
          const batched = await store.getItems(scope, allIds);
          for (const row of batched) {
            expect(row.body_chars).toBe(expectedLengths.get(row.id)!);
          }
          const listed = await store.listItems(scope, { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT });
          for (const row of listed.items) {
            expect(row.body_chars).toBe(expectedLengths.get(row.id)!);
          }
          const win = await store.getConversationWindow(scope, conv.id, 10);
          expect(win).toHaveLength(1);
          expect(win[0]?.body_chars).toBe(astralChatSec.length);
        }

        // Write that changes text (upsertItem) updates body_chars in the same write.
        const updatedBody = 'Updated 🚀🔥 text 𝄞';
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-priv',
          media_kind: 'document',
          title: 'Astral Private',
          body_text: updatedBody,
          body_hash: 'h-bc-priv-2',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        for (const scope of allScopes) {
          expect((await store.getItem(scope, privItem.item_id))?.body_chars).toBe(
            updatedBody.length,
          );
        }

        // Edit write (`message_kind: 'edit'`) updates body_chars.
        const editedBody = 'Edited 🪐';
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-priv',
          media_kind: 'document',
          message_kind: 'edit',
          body_text: editedBody,
          body_hash: 'h-bc-priv-3',
          saved_at: baseTs + 6000,
        });
        for (const scope of allScopes) {
          expect((await store.getItem(scope, privItem.item_id))?.body_chars).toBe(
            editedBody.length,
          );
        }

        // Extract write updates body_chars from 0 to extracted length.
        const extractedBody = 'Extracted PDF 🎼 text';
        await store.recordExtractResult({
          item_id: noTextItem.item_id,
          extract_status: 'ready',
          body_text: extractedBody,
          body_hash: 'h-bc-extracted',
        });
        for (const scope of allScopes) {
          expect((await store.getItem(scope, noTextItem.item_id))?.body_chars).toBe(
            extractedBody.length,
          );
        }

        // Clearing text sets body_chars back to 0.
        await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-priv',
          media_kind: 'document',
          message_kind: 'edit',
          body_text: null,
          body_hash: null,
          saved_at: baseTs + 7000,
        });
        for (const scope of allScopes) {
          expect((await store.getItem(scope, privItem.item_id))?.body_chars).toBe(0);
        }

        // Secret purge clears text and removes the item from every scoped read (including metadata).
        const purged = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-bc-sec-in',
          media_kind: 'document',
          title: 'Astral Secure In',
          body_text: `leaked ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-bc-sec-purged',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        expect(purged.tier).toBe(LEVEL_SECRET);
        expect(purged.purged_derived).toBe(true);
        for (const scope of allScopes) {
          expect(await store.getItem(scope, secInItem.item_id)).toBeNull();
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A30/B-4: metadataOnly scope cannot be made above Private or with secureUnits, and forged metadata scopes are refused', async () => {
    const meta = createMetadataReadScope('a30-meta-ok');
    expect(meta.maxLevel).toBe(LEVEL_PRIVATE);
    expect(meta.metadataOnly).toBe(true);
    expect('secureUnits' in meta).toBe(false);
    expect(Object.isFrozen(meta)).toBe(true);
    expect(isMintedReadScope(meta)).toBe(true);

    const priv = createPrivateReadScope('a30-priv-ok');
    expect('metadataOnly' in priv).toBe(false);
    expect(priv.metadataOnly).toBeUndefined();

    const sec = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a30-sec-ok',
      reason: 'baseline elevated scope',
    });
    expect('metadataOnly' in sec).toBe(false);
    expect(sec.metadataOnly).toBeUndefined();

    expect(() => createMetadataReadScope('   ')).toThrow(/callerId/i);

    for (const level of [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_RESERVED_LOCAL] as const) {
      expect(() =>
        createElevatedReadScope({
          maxLevel: level,
          callerId: 'a30-bad-meta',
          reason: 'invalid metadataOnly on elevated scope',
          metadataOnly: true,
        } as never),
      ).toThrow();
    }
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'a30-bad-meta-units',
        reason: 'invalid metadataOnly with units',
        secureUnits: new Set(['item:x']),
        metadataOnly: true,
      } as never),
    ).toThrow();

    const forgedScopes: readonly ReadScope[] = [
      {
        maxLevel: LEVEL_PRIVATE,
        callerId: 'forged-meta-plain',
        metadataOnly: true,
      } as unknown as ReadScope,
      {
        maxLevel: LEVEL_SECURE,
        callerId: 'forged-meta-sec',
        reason: 'forged',
        metadataOnly: true,
      } as unknown as ReadScope,
      {
        maxLevel: LEVEL_PRIVATE,
        callerId: 'forged-meta-units',
        metadataOnly: true,
        secureUnits: new Set(['item:x']),
      } as unknown as ReadScope,
      { ...meta } as ReadScope,
      { ...priv, metadataOnly: true } as ReadScope,
      { ...sec, metadataOnly: true } as ReadScope,
    ];
    for (const forged of forgedScopes) {
      expect(isMintedReadScope(forged)).toBe(false);
    }

    await withTempDir('olympus-store-a30-forged-meta-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const fx = await seedMetadataScopeArchive(store, helpers);
        for (const methodName of contractScopedMethods) {
          const spec = METADATA_METHOD_SPECS[methodName as ScopedStoreMethodName];
          for (const forged of forgedScopes) {
            await expect(spec.callWithForged(store, forged, fx)).rejects.toThrow();
          }
        }
      } finally {
        await store.close();
      }
    });
  });
}
