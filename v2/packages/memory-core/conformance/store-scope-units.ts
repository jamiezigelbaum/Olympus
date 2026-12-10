// Scoped-read `ReadScope.secureUnits` conformance suite for Store (L0 Amendment 24, part A).
// Generated from `contracts/store.ts`'s own list of methods taking a `ReadScope`, so any new
// scoped read method added later is covered or the suite fails.

import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  secureUnitKey,
  type ReadScope,
} from '../src/types.ts';
import {
  QUERY_VEC,
  SHARED_FTS_TOKEN,
  expectByteIdentical,
  seedScopeUnitsArchive,
  type SeededScopeUnitsArchive,
} from './store-scope-units-fixture.ts';
import type { StoreCoreHelpers } from './store.ts';

/**
 * Parses `contracts/store.ts` and returns every method name on `interface Store` that accepts a
 * `ReadScope` parameter (at any position).
 */
export function extractScopedStoreMethods(): readonly string[] {
  const contractUrl = new URL('../src/contracts/store.ts', import.meta.url);
  const source = readFileSync(contractUrl, 'utf8');
  const sf = ts.createSourceFile('store.ts', source, ts.ScriptTarget.Latest, true);
  const methods: string[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt) || stmt.name.text !== 'Store') continue;
    for (const member of stmt.members) {
      if (!ts.isMethodSignature(member) || !ts.isIdentifier(member.name)) continue;
      const takesReadScope = member.parameters.some(
        (param) =>
          param.type !== undefined &&
          ts.isTypeReferenceNode(param.type) &&
          ts.isIdentifier(param.type.typeName) &&
          param.type.typeName.text === 'ReadScope',
      );
      if (takesReadScope) {
        methods.push(member.name.text);
      }
    }
  }
  return methods;
}

type ScopedStoreMethodName = {
  [K in keyof Store]: Parameters<Store[K]> extends [ReadScope, ...unknown[]] ? K : never;
}[keyof Store];

interface ScopedMethodContext {
  readonly store: Store;
  readonly fx: SeededScopeUnitsArchive;
  readonly priv: ReadScope;
  readonly sec: ReadScope;
  readonly scopeS: ReadScope;
  readonly scopeEmpty: ReadScope;
  readonly scopeFull: ReadScope;
  readonly raised: boolean;
}

interface ScopedMethodSpec {
  readonly verify: (ctx: ScopedMethodContext) => Promise<void>;
  readonly callWithForged: (
    store: Store,
    forged: ReadScope,
    fx: SeededScopeUnitsArchive,
  ) => Promise<unknown>;
}

const SCOPED_METHOD_SPECS: Record<ScopedStoreMethodName, ScopedMethodSpec> = {
  getItem: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      for (const id of fx.allItemIds) {
        const [rPriv, rSec, rS, rEmpty] = await Promise.all([
          store.getItem(priv, id),
          store.getItem(sec, id),
          store.getItem(scopeS, id),
          store.getItem(scopeEmpty, id),
        ]);
        expectByteIdentical(rEmpty, rPriv);
        if (!raised) expectByteIdentical(await store.getItem(scopeFull, id), rSec);
        const unit = fx.unitByItemId.get(id)!;
        if (rSec !== null && rSec.tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectByteIdentical(rS, rPriv);
          expect(rS?.content_withheld).toBe(true);
          expect(rS?.body_text).toBeNull();
        } else {
          expectByteIdentical(rS, rSec);
        }
      }
      if (raised) {
        for (const id of [fx.standaloneRaisedId, fx.raisedChatItemId]) {
          const rS = await store.getItem(scopeS, id);
          expect(rS?.tier).toBe(LEVEL_SECURE);
          expect(rS?.content_withheld).toBe(true);
          expect(rS?.body_text).toBeNull();
        }
      }
    },
    callWithForged: (store, forged, fx) => store.getItem(forged, fx.standaloneSecInSId),
  },

  explainItemLevel: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty }) {
      for (const id of fx.allItemIds) {
        for (const scope of [priv, sec, scopeS, scopeEmpty]) {
          const [reason, item] = await Promise.all([
            store.explainItemLevel(scope, id),
            store.getItem(scope, id),
          ]);
          expect(reason === null).toBe(item === null);
          if (reason !== null && item !== null) expect(reason.tier).toBe(item.tier);
        }
      }
    },
    callWithForged: (store, forged, fx) => store.explainItemLevel(forged, fx.standaloneSecInSId),
  },

  getItems: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.getItems(priv, fx.allItemIds),
        store.getItems(sec, fx.allItemIds),
        store.getItems(scopeS, fx.allItemIds),
        store.getItems(scopeEmpty, fx.allItemIds),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      if (!raised) expectByteIdentical(await store.getItems(scopeFull, fx.allItemIds), rSec);
      expect(rS.map((i) => i.id)).toEqual(rSec.map((i) => i.id));
      const privById = new Map(rPriv.map((i) => [i.id, i]));
      const secById = new Map(rSec.map((i) => [i.id, i]));
      for (const row of rS) {
        const unit = secureUnitKey(row);
        if (row.tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectByteIdentical(row, privById.get(row.id));
        } else {
          expectByteIdentical(row, secById.get(row.id));
        }
      }
      const serialized = JSON.stringify(rS);
      for (const canary of fx.outOfSCanaries) expect(serialized).not.toContain(canary);
      if (raised) {
        for (const canary of fx.raisedCanaries) expect(serialized).not.toContain(canary);
      }
    },
    callWithForged: (store, forged, fx) => store.getItems(forged, [fx.standaloneSecInSId]),
  },

  listItems: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.listItems(priv, query),
        store.listItems(sec, query),
        store.listItems(scopeS, query),
        store.listItems(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      if (!raised) expectByteIdentical(await store.listItems(scopeFull, query), rSec);
      expect(rS.total_matching).toBe(rPriv.total_matching);
      expect(rS.total_matching).toBe(rSec.total_matching);
      expect(rS.next_cursor).toBe(rPriv.next_cursor);
      expect(rS.items.map((i) => i.id)).toEqual(rSec.items.map((i) => i.id));

      const privById = new Map(rPriv.items.map((i) => [i.id, i]));
      const secById = new Map(rSec.items.map((i) => [i.id, i]));
      let expectedWithheld = 0;
      for (const row of rS.items) {
        const unit = secureUnitKey(row);
        if (row.tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectedWithheld += 1;
          expectByteIdentical(row, privById.get(row.id));
        } else {
          expectByteIdentical(row, secById.get(row.id));
        }
      }
      expect(rS.omitted_secure_count).toBe(expectedWithheld);
      expect(expectedWithheld).toBe(raised ? 4 : 2);
      const serialized = JSON.stringify(rS);
      for (const canary of fx.outOfSCanaries) expect(serialized).not.toContain(canary);
      if (raised) {
        for (const canary of fx.raisedCanaries) expect(serialized).not.toContain(canary);
      }
    },
    callWithForged: (store, forged) => store.listItems(forged, { limit: 10 }),
  },

  listConversations: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.listConversations(priv, query),
        store.listConversations(sec, query),
        store.listConversations(scopeS, query),
        store.listConversations(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.listConversations(scopeFull, query), rSec);
    },
    callWithForged: (store, forged) => store.listConversations(forged, { limit: 10 }),
  },

  listFolders: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.listFolders(priv, query),
        store.listFolders(sec, query),
        store.listFolders(scopeS, query),
        store.listFolders(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.listFolders(scopeFull, query), rSec);
    },
    callWithForged: (store, forged) => store.listFolders(forged, { limit: 10 }),
  },

  countItems: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      for (const groupBy of [undefined, 'source', 'chat'] as const) {
        const [rPriv, rSec, rS, rEmpty] = await Promise.all([
          store.countItems(priv, {}, groupBy),
          store.countItems(sec, {}, groupBy),
          store.countItems(scopeS, {}, groupBy),
          store.countItems(scopeEmpty, {}, groupBy),
        ]);
        expectByteIdentical(rEmpty, rPriv);
        expectByteIdentical(rS, rPriv);
        expectByteIdentical(rS, rSec);
        if (!raised) expectByteIdentical(await store.countItems(scopeFull, {}, groupBy), rSec);
      }
    },
    callWithForged: (store, forged) => store.countItems(forged, {}),
  },

  getConversationWindow: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      for (const convId of [fx.convInSId, fx.convOutSId, fx.convRaisedId]) {
        const [rPriv, rSec, rS, rEmpty] = await Promise.all([
          store.getConversationWindow(priv, convId, 20),
          store.getConversationWindow(sec, convId, 20),
          store.getConversationWindow(scopeS, convId, 20),
          store.getConversationWindow(scopeEmpty, convId, 20),
        ]);
        expectByteIdentical(rEmpty, rPriv);
        if (!raised) {
          expectByteIdentical(await store.getConversationWindow(scopeFull, convId, 20), rSec);
        }
        const unit = `conv:${convId}`;
        if (fx.allowedSetS.has(unit)) {
          expectByteIdentical(rS, rSec);
        } else {
          expectByteIdentical(rS, rPriv);
        }
      }
      if (raised) {
        const raisedWin = await store.getConversationWindow(scopeS, fx.convRaisedId, 20);
        const target = raisedWin.find((i) => i.id === fx.raisedChatItemId);
        expect(target?.tier).toBe(LEVEL_SECURE);
        expect(target?.content_withheld).toBe(true);
        expect(target?.body_text).toBeNull();
      }
    },
    callWithForged: (store, forged, fx) => store.getConversationWindow(forged, fx.convInSId, 10),
  },

  getChunksForItem: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const chunkOwners = [
        fx.standalonePrivId,
        fx.standaloneSecInSId,
        fx.standaloneSecOutSId,
        fx.standaloneRaisedId,
        fx.convInSPrivId,
        fx.convOutSPrivId,
        fx.raisedChatItemId,
      ];
      const chunkWindow = { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT };
      for (const itemId of chunkOwners) {
        const [rPriv, rSec, rS, rEmpty] = await Promise.all([
          store.getChunksForItem(priv, itemId, chunkWindow),
          store.getChunksForItem(sec, itemId, chunkWindow),
          store.getChunksForItem(scopeS, itemId, chunkWindow),
          store.getChunksForItem(scopeEmpty, itemId, chunkWindow),
        ]);
        expectByteIdentical(rEmpty, rPriv);
        if (!raised) {
          expectByteIdentical(await store.getChunksForItem(scopeFull, itemId, chunkWindow), rSec);
        }
        const unit = fx.unitByItemId.get(itemId)!;
        if (fx.allowedSetS.has(unit)) {
          expectByteIdentical(rS, rSec);
          expect(rS.length).toBeGreaterThanOrEqual(1);
        } else {
          expectByteIdentical(rS, rPriv);
        }
      }
      if (raised) {
        expect(
          await store.getChunksForItem(scopeS, fx.standaloneRaisedId, chunkWindow),
        ).toHaveLength(0);
        expect(await store.getChunksForItem(scopeS, fx.raisedChatItemId, chunkWindow)).toHaveLength(
          0,
        );
      }
    },
    callWithForged: (store, forged, fx) =>
      store.getChunksForItem(forged, fx.standaloneSecInSId, {
        limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
      }),
  },

  searchFts: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { query: SHARED_FTS_TOKEN, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.searchFts(priv, query),
        store.searchFts(sec, query),
        store.searchFts(scopeS, query),
        store.searchFts(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      if (!raised) expectByteIdentical(await store.searchFts(scopeFull, query), rSec);
      expect(rS.hits.length).toBe(rPriv.hits.length);
      expect(rS.hits.length).toBe(rSec.hits.length);
      expect(rS.hits.length).toBe(fx.unitByChunkId.size);
      const privByChunk = new Map(rPriv.hits.map((h) => [h.chunk_id, h]));
      const secByChunk = new Map(rSec.hits.map((h) => [h.chunk_id, h]));
      for (const hit of rS.hits) {
        const unit = fx.unitByChunkId.get(hit.chunk_id)!;
        if (hit.tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectByteIdentical(hit, privByChunk.get(hit.chunk_id));
          expect(hit.content_withheld).toBe(true);
          expect(hit.snippet).toBeNull();
          expect(hit.heading).toBeNull();
        } else {
          expectByteIdentical(hit, secByChunk.get(hit.chunk_id));
          expect(hit.content_withheld).toBe(false);
          expect(hit.snippet).not.toBeNull();
        }
      }
      const serialized = JSON.stringify(rS);
      for (const canary of fx.outOfSCanaries) expect(serialized).not.toContain(canary);
      if (raised) {
        for (const canary of fx.raisedCanaries) expect(serialized).not.toContain(canary);
      }
    },
    callWithForged: (store, forged) =>
      store.searchFts(forged, { query: SHARED_FTS_TOKEN, limit: 10 }),
  },

  searchVectors: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { vector: QUERY_VEC, limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.searchVectors(priv, query),
        store.searchVectors(sec, query),
        store.searchVectors(scopeS, query),
        store.searchVectors(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      if (!raised) expectByteIdentical(await store.searchVectors(scopeFull, query), rSec);
      expect(rS.hits.length).toBe(rPriv.hits.length);
      expect(rS.hits.length).toBe(rSec.hits.length);
      expect(rS.hits.length).toBe(fx.unitByChunkId.size);
      const privByChunk = new Map(rPriv.hits.map((h) => [h.chunk_id, h]));
      const secByChunk = new Map(rSec.hits.map((h) => [h.chunk_id, h]));
      for (const hit of rS.hits) {
        const unit = fx.unitByChunkId.get(hit.chunk_id)!;
        if (hit.tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectByteIdentical(hit, privByChunk.get(hit.chunk_id));
          expect(hit.content_withheld).toBe(true);
          expect(hit.snippet).toBeNull();
          expect(hit.heading).toBeNull();
        } else {
          expectByteIdentical(hit, secByChunk.get(hit.chunk_id));
          expect(hit.content_withheld).toBe(false);
          expect(hit.snippet).not.toBeNull();
        }
      }
      const serialized = JSON.stringify(rS);
      for (const canary of fx.outOfSCanaries) expect(serialized).not.toContain(canary);
      if (raised) {
        for (const canary of fx.raisedCanaries) expect(serialized).not.toContain(canary);
      }
    },
    callWithForged: (store, forged) =>
      store.searchVectors(forged, { vector: QUERY_VEC, limit: 10 }),
  },

  searchTitles: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { query: 'A24', limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.searchTitles(priv, query),
        store.searchTitles(sec, query),
        store.searchTitles(scopeS, query),
        store.searchTitles(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.searchTitles(scopeFull, query), rSec);
    },
    callWithForged: (store, forged) => store.searchTitles(forged, { query: 'A24', limit: 10 }),
  },

  countSearchMatches: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const query = { query: SHARED_FTS_TOKEN };
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.countSearchMatches(priv, query),
        store.countSearchMatches(sec, query),
        store.countSearchMatches(scopeS, query),
        store.countSearchMatches(scopeEmpty, query),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.countSearchMatches(scopeFull, query), rSec);
    },
    callWithForged: (store, forged) =>
      store.countSearchMatches(forged, { query: SHARED_FTS_TOKEN }),
  },

  searchNames: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.searchNames(priv, 'A24', 20),
        store.searchNames(sec, 'A24', 20),
        store.searchNames(scopeS, 'A24', 20),
        store.searchNames(scopeEmpty, 'A24', 20),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.searchNames(scopeFull, 'A24', 20), rSec);
    },
    callWithForged: (store, forged) => store.searchNames(forged, 'A24'),
  },

  getReplyEdges: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const edgeSrcIds = [fx.convInSPrivId, fx.convOutSPrivId, fx.raisedChatReplyId];
      const perItem = DEFAULT_LIMITS.READ_MAX_ITEMS;
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.getReplyEdges(priv, edgeSrcIds, perItem),
        store.getReplyEdges(sec, edgeSrcIds, perItem),
        store.getReplyEdges(scopeS, edgeSrcIds, perItem),
        store.getReplyEdges(scopeEmpty, edgeSrcIds, perItem),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      if (!raised) {
        expectByteIdentical(await store.getReplyEdges(scopeFull, edgeSrcIds, perItem), rSec);
      }
      expect(rS).toHaveLength(3);
      const keyOf = (e: { readonly src_id: string; readonly dst_id: string }): string =>
        `${e.src_id}->${e.dst_id}`;
      const privByKey = new Map(rPriv.map((e) => [keyOf(e), e]));
      const secByKey = new Map(rSec.map((e) => [keyOf(e), e]));
      for (const edge of rS) {
        const unit = fx.unitByItemId.get(edge.dst_id)!;
        if (edge.effective_tier > LEVEL_PRIVATE && !fx.allowedSetS.has(unit)) {
          expectByteIdentical(edge, privByKey.get(keyOf(edge)));
          expect(edge.content_withheld).toBe(true);
        } else {
          expectByteIdentical(edge, secByKey.get(keyOf(edge)));
          expect(edge.content_withheld).toBe(false);
        }
      }
      if (raised) {
        const raisedEdge = rS.find((e) => e.src_id === fx.raisedChatReplyId);
        expect(raisedEdge?.effective_tier).toBe(LEVEL_SECURE);
        expect(raisedEdge?.content_withheld).toBe(true);
      }
    },
    callWithForged: (store, forged, fx) =>
      store.getReplyEdges(forged, [fx.convInSPrivId], DEFAULT_LIMITS.READ_MAX_ITEMS),
  },

  getItemAttachments: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.getItemAttachments(priv, fx.allItemIds),
        store.getItemAttachments(sec, fx.allItemIds),
        store.getItemAttachments(scopeS, fx.allItemIds),
        store.getItemAttachments(scopeEmpty, fx.allItemIds),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) {
        expectByteIdentical(await store.getItemAttachments(scopeFull, fx.allItemIds), rSec);
      }
    },
    callWithForged: (store, forged, fx) =>
      store.getItemAttachments(forged, [fx.standaloneSecInSId]),
  },

  getCoverageStats: {
    async verify({ store, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.getCoverageStats(priv),
        store.getCoverageStats(sec),
        store.getCoverageStats(scopeS),
        store.getCoverageStats(scopeEmpty),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) expectByteIdentical(await store.getCoverageStats(scopeFull), rSec);
    },
    callWithForged: (store, forged) => store.getCoverageStats(forged),
  },

  getCoverageStatsForItems: {
    async verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised }) {
      const [rPriv, rSec, rS, rEmpty] = await Promise.all([
        store.getCoverageStatsForItems(priv, fx.allItemIds),
        store.getCoverageStatsForItems(sec, fx.allItemIds),
        store.getCoverageStatsForItems(scopeS, fx.allItemIds),
        store.getCoverageStatsForItems(scopeEmpty, fx.allItemIds),
      ]);
      expectByteIdentical(rEmpty, rPriv);
      expectByteIdentical(rS, rPriv);
      expectByteIdentical(rS, rSec);
      if (!raised) {
        expectByteIdentical(await store.getCoverageStatsForItems(scopeFull, fx.allItemIds), rSec);
      }
    },
    callWithForged: (store, forged, fx) =>
      store.getCoverageStatsForItems(forged, [fx.standaloneSecInSId]),
  },
};

export function registerStoreScopeUnitsConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions } = helpers;
  const contractScopedMethods = extractScopedStoreMethods();

  test('A24/A: conformance covers every Store method taking ReadScope in contracts/store.ts', () => {
    expect(contractScopedMethods.length).toBeGreaterThan(0);
    expect([...Object.keys(SCOPED_METHOD_SPECS)].sort()).toEqual([...contractScopedMethods].sort());
  });

  test('A24/A-4: secureUnits minting rules and forged scope rejection across every scoped Store method', async () => {
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_PRIVATE,
        callerId: 'a24-bad-priv',
        reason: 'cannot attach secureUnits to Private scope',
        secureUnits: new Set(['item:x']),
      }),
    ).toThrow();
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_RESERVED_LOCAL,
        callerId: 'a24-bad-reserved',
        reason: 'cannot attach secureUnits to ReservedLocal scope',
        secureUnits: new Set(['item:x']),
      }),
    ).toThrow();
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_SECRET as never,
        callerId: 'a24-bad-secret',
        reason: 'cannot attach secureUnits to Secret scope',
        secureUnits: new Set(['item:x']),
      }),
    ).toThrow();

    const mutableInput = new Set<string>(['item:one']);
    const mintedWithUnits = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-copy-check',
      reason: 'copies secureUnits set',
      secureUnits: mutableInput,
    });
    mutableInput.add('item:mutated-after');
    const units = mintedWithUnits.secureUnits;
    expect(units).toBeDefined();
    expect(units instanceof Set).toBe(false);
    expect(Object.isFrozen(units)).toBe(true);
    expect(units?.has('item:one')).toBe(true);
    expect(units?.has('item:mutated-after')).toBe(false);
    expect(Object.isFrozen(mintedWithUnits)).toBe(true);

    // Immutability after minting: neither Set.prototype.add.call nor a cast-and-add may widen
    // membership, and size and iteration must remain unchanged.
    const beforeSize = units?.size ?? -1;
    const beforeIter = units ? [...units] : [];
    expect(beforeSize).toBe(1);
    expect(beforeIter).toEqual(['item:one']);

    try {
      Set.prototype.add.call(units, 'item:tampered-proto');
    } catch {
      // Expected: secureUnits is a read-only view, not a Set instance.
    }
    expect(units?.has('item:tampered-proto')).toBe(false);
    expect(units?.size).toBe(beforeSize);
    expect(units ? [...units] : []).toEqual(beforeIter);

    try {
      (units as unknown as Set<string>).add('item:tampered-cast');
    } catch {
      // Expected: no add method on the read-only view.
    }
    expect(units?.has('item:tampered-cast')).toBe(false);
    expect(units?.size).toBe(beforeSize);
    expect(units ? [...units] : []).toEqual(beforeIter);

    try {
      Set.prototype.delete.call(units, 'item:one');
    } catch {
      // Expected: not a Set instance.
    }
    try {
      Set.prototype.clear.call(units);
    } catch {
      // Expected: not a Set instance.
    }
    expect(units?.has('item:one')).toBe(true);
    expect(units?.size).toBe(beforeSize);
    expect(units ? [...units] : []).toEqual(beforeIter);

    const emptyUnitsScope = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-empty-units',
      reason: 'empty secureUnits set is allowed',
      secureUnits: new Set<string>(),
    });
    expect(emptyUnitsScope.secureUnits?.size).toBe(0);
    expect(emptyUnitsScope.secureUnits ? [...emptyUnitsScope.secureUnits] : null).toEqual([]);

    await withTempDir('olympus-store-a24-forged-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const fx = await seedScopeUnitsArchive(store, helpers);
        const elevated = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a24-legit',
          reason: 'baseline for spread forgery test',
        });

        // Tampering with a minted unit-scoped ReadScope must not widen what the Store releases.
        const tamperScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a24-tamper-store',
          reason: 'verify tamper resistance against store reads',
          secureUnits: fx.allowedSetS,
        });
        const forbiddenUnit = fx.unitByItemId.get(fx.standaloneSecOutSId);
        expect(forbiddenUnit).toBeDefined();
        const tamperBeforeSize = tamperScope.secureUnits?.size ?? -1;
        const tamperBeforeIter = tamperScope.secureUnits ? [...tamperScope.secureUnits] : [];
        try {
          Set.prototype.add.call(tamperScope.secureUnits, forbiddenUnit);
        } catch {
          // Expected.
        }
        try {
          (tamperScope.secureUnits as unknown as Set<string>).add(forbiddenUnit!);
        } catch {
          // Expected.
        }
        expect(tamperScope.secureUnits?.has(forbiddenUnit!)).toBe(false);
        expect(tamperScope.secureUnits?.size).toBe(tamperBeforeSize);
        expect(tamperScope.secureUnits ? [...tamperScope.secureUnits] : []).toEqual(
          tamperBeforeIter,
        );
        const withheldAfterTamper = await store.getItem(tamperScope, fx.standaloneSecOutSId);
        expect(withheldAfterTamper?.content_withheld).toBe(true);
        expect(withheldAfterTamper?.body_text).toBeNull();
        const forgedScopes: readonly ReadScope[] = [
          {
            maxLevel: LEVEL_SECURE,
            callerId: 'forger-plain-units',
            reason: 'hand-made with secureUnits',
            secureUnits: new Set(fx.allowedSetS),
          } as unknown as ReadScope,
          { ...elevated, secureUnits: new Set(fx.allowedSetS) } as ReadScope,
          { ...mintedWithUnits } as ReadScope,
        ];

        for (const methodName of contractScopedMethods) {
          const spec = SCOPED_METHOD_SPECS[methodName as ScopedStoreMethodName];
          expect(spec).toBeDefined();
          for (const forged of forgedScopes) {
            await expect(spec.callWithForged(store, forged, fx)).rejects.toThrow();
          }
        }
      } finally {
        await store.close();
      }
    });
  });

  for (const methodName of contractScopedMethods) {
    test(`A24/A: Store.${methodName} enforces ReadScope.secureUnits before and after raise`, async () => {
      const spec = SCOPED_METHOD_SPECS[methodName as ScopedStoreMethodName];
      if (!spec) {
        throw new Error(`Missing ReadScope.secureUnits conformance case for Store.${methodName}`);
      }
      await withTempDir(`olympus-store-a24-${methodName}-`, async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const fx = await seedScopeUnitsArchive(store, helpers);
          const priv = createPrivateReadScope(`a24-${methodName}-priv`);
          const sec = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: `a24-${methodName}-sec`,
            reason: 'unrestricted Secure read baseline',
          });
          const scopeS = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: `a24-${methodName}-s`,
            reason: 'unit-scoped Secure read',
            secureUnits: fx.allowedSetS,
          });
          const scopeEmpty = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: `a24-${methodName}-empty`,
            reason: 'empty secureUnits set',
            secureUnits: new Set<string>(),
          });
          const scopeFull = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: `a24-${methodName}-full`,
            reason: 'all archive Secure units',
            secureUnits: fx.fullSecureUnits,
          });

          await spec.verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised: false });

          // Property 3: raise two Private rows (standalone + chat) to Secure AFTER scopeS was minted.
          await store.upsertOwnerRule({
            target_kind: 'item',
            target_id: fx.standaloneRaisedId,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          await store.upsertOwnerRule({
            target_kind: 'item',
            target_id: fx.raisedChatItemId,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });

          await spec.verify({ store, fx, priv, sec, scopeS, scopeEmpty, scopeFull, raised: true });
        } finally {
          await store.close();
        }
      });
    });
  }
}
