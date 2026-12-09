// Scoped-read bounds, fan-out truncation, and chunk-window conformance suite for Store
// (L0 Amendment 30, part C).
// Generated from `contracts/store.ts`'s own list of methods taking a `ReadScope`.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, StoreChunkWindow } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS, type LimitName, type Limits } from '../src/limits.ts';
import {
  LEVEL_SECURE,
  createElevatedReadScope,
  createMetadataReadScope,
  createPrivateReadScope,
  secureUnitKey,
  type ReadScope,
} from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import { QUERY_VEC } from './store-scope-units-fixture.ts';
import { extractScopedStoreMethods } from './store-scope-units.ts';
import type { StoreCoreHelpers } from './store.ts';

type ScopedStoreMethodName = {
  [K in keyof Store]: Parameters<Store[K]> extends [ReadScope, ...unknown[]] ? K : never;
}[keyof Store];

const ALL_LIMIT_NAMES = Object.keys(DEFAULT_LIMITS) as readonly LimitName[];

async function expectLimitRefusal(
  call: () => Promise<unknown>,
  allowedLimitNames: readonly LimitName[],
  sqlLog: string[],
  label: string,
): Promise<void> {
  sqlLog.length = 0;
  let threw = false;
  let thrown: unknown;
  try {
    await call();
  } catch (err) {
    threw = true;
    thrown = err;
  }
  if (!threw) {
    throw new Error(`Expected RangeError for ${label}, but call resolved`);
  }
  if (!(thrown instanceof RangeError)) {
    throw new Error(
      `Expected RangeError for ${label}, got ${thrown instanceof Error ? thrown.constructor.name : typeof thrown}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
  }
  const matched = allowedLimitNames.some((name) => thrown.message.includes(name));
  if (!matched) {
    throw new Error(
      `Expected RangeError message for ${label} to name one of [${allowedLimitNames.join(', ')}], got: ${thrown.message}`,
    );
  }
  expect(sqlLog).toEqual([]);
}

function makeSyntheticIds(count: number, prefix = 'id'): readonly string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(`${prefix}-${i}`);
  }
  return ids;
}

interface BoundCheckContext {
  readonly store: Store;
  readonly scope: ReadScope;
  readonly limits: Limits;
  readonly itemId: string;
  readonly convId: string;
  readonly sqlLog: string[];
}

type ScopedBoundSpec = (ctx: BoundCheckContext) => Promise<void>;

const SCOPED_BOUND_SPECS: Record<ScopedStoreMethodName, ScopedBoundSpec> = {
  getItem: async () => {
    // Single-id read; no id list or limit parameter.
  },

  explainItemLevel: async () => {
    // Single-id read; no id list or limit parameter (Amendment 48).
  },

  getItems: async ({ store, scope, limits, sqlLog }) => {
    const atCap = await store.getItems(scope, makeSyntheticIds(limits.TOTAL_MATCHING_CAP, 'gi'));
    expect(Array.isArray(atCap)).toBe(true);
    await expectLimitRefusal(
      () => store.getItems(scope, makeSyntheticIds(limits.TOTAL_MATCHING_CAP + 1, 'gi')),
      ['TOTAL_MATCHING_CAP'],
      sqlLog,
      'getItems(TOTAL_MATCHING_CAP + 1)',
    );
  },

  listItems: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.listItems(scope, { limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'listItems(TOTAL_MATCHING_CAP + 1)',
    );
  },

  listConversations: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.listConversations(scope, { limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'listConversations(TOTAL_MATCHING_CAP + 1)',
    );
  },

  listFolders: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.listFolders(scope, { limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'listFolders(TOTAL_MATCHING_CAP + 1)',
    );
  },

  countItems: async () => {
    // No id list or limit parameter; bucket bound tested by fan-out conformance.
  },

  getConversationWindow: async ({ store, scope, limits, convId, sqlLog }) => {
    const atOwn = await store.getConversationWindow(scope, convId, limits.READ_MAX_WINDOW_MESSAGES);
    expect(Array.isArray(atOwn)).toBe(true);
    await expectLimitRefusal(
      () => store.getConversationWindow(scope, convId, limits.READ_MAX_WINDOW_MESSAGES + 1),
      ['READ_MAX_WINDOW_MESSAGES'],
      sqlLog,
      'getConversationWindow(READ_MAX_WINDOW_MESSAGES + 1)',
    );
    await expectLimitRefusal(
      () => store.getConversationWindow(scope, convId, limits.TOTAL_MATCHING_CAP + 1),
      ['READ_MAX_WINDOW_MESSAGES', 'TOTAL_MATCHING_CAP'],
      sqlLog,
      'getConversationWindow(TOTAL_MATCHING_CAP + 1)',
    );
  },

  getChunksForItem: async ({ store, scope, limits, itemId, sqlLog }) => {
    const atOwn = await store.getChunksForItem(scope, itemId, { limit: limits.LIST_MAX_LIMIT });
    expect(Array.isArray(atOwn)).toBe(true);
    await expectLimitRefusal(
      () => store.getChunksForItem(scope, itemId, { limit: limits.LIST_MAX_LIMIT + 1 }),
      ['LIST_MAX_LIMIT'],
      sqlLog,
      'getChunksForItem(LIST_MAX_LIMIT + 1)',
    );
    await expectLimitRefusal(
      () => store.getChunksForItem(scope, itemId, { limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ['LIST_MAX_LIMIT', 'TOTAL_MATCHING_CAP'],
      sqlLog,
      'getChunksForItem(TOTAL_MATCHING_CAP + 1)',
    );
  },

  searchFts: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.searchFts(scope, { query: 'bound', limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'searchFts(TOTAL_MATCHING_CAP + 1)',
    );
  },

  searchVectors: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.searchVectors(scope, { vector: QUERY_VEC, limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'searchVectors(TOTAL_MATCHING_CAP + 1)',
    );
  },

  searchTitles: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.searchTitles(scope, { query: 'bound', limit: limits.TOTAL_MATCHING_CAP + 1 }),
      ALL_LIMIT_NAMES,
      sqlLog,
      'searchTitles(TOTAL_MATCHING_CAP + 1)',
    );
  },

  countSearchMatches: async () => {
    // No id list or limit parameter; facet bucket bound is LIST_MAX_LIMIT.
  },

  searchNames: async ({ store, scope, limits, sqlLog }) => {
    await expectLimitRefusal(
      () => store.searchNames(scope, 'bound', limits.TOTAL_MATCHING_CAP + 1),
      ALL_LIMIT_NAMES,
      sqlLog,
      'searchNames(TOTAL_MATCHING_CAP + 1)',
    );
  },

  getReplyEdges: async ({ store, scope, limits, itemId, sqlLog }) => {
    const halfCap = Math.floor(limits.TOTAL_MATCHING_CAP / 2);
    const atBound = await store.getReplyEdges(scope, makeSyntheticIds(halfCap, 're'), 1);
    expect(Array.isArray(atBound)).toBe(true);
    await expectLimitRefusal(
      () => store.getReplyEdges(scope, makeSyntheticIds(halfCap + 1, 're'), 1),
      ['TOTAL_MATCHING_CAP'],
      sqlLog,
      'getReplyEdges(ids * perItem * 2 > TOTAL_MATCHING_CAP via ids)',
    );
    await expectLimitRefusal(
      () => store.getReplyEdges(scope, [itemId], halfCap + 1),
      ['TOTAL_MATCHING_CAP'],
      sqlLog,
      'getReplyEdges(ids * perItem * 2 > TOTAL_MATCHING_CAP via perItem)',
    );
    await expectLimitRefusal(
      () => store.getReplyEdges(scope, makeSyntheticIds(limits.TOTAL_MATCHING_CAP + 1, 're0'), 0),
      ['TOTAL_MATCHING_CAP'],
      sqlLog,
      'getReplyEdges(ids > TOTAL_MATCHING_CAP with perItem=0)',
    );
  },

  getItemAttachments: async ({ store, scope, limits, sqlLog }) => {
    const atOwn = await store.getItemAttachments(
      scope,
      makeSyntheticIds(limits.LIST_MAX_LIMIT, 'att'),
    );
    expect(atOwn instanceof Map).toBe(true);
    await expectLimitRefusal(
      () => store.getItemAttachments(scope, makeSyntheticIds(limits.LIST_MAX_LIMIT + 1, 'att')),
      ['LIST_MAX_LIMIT'],
      sqlLog,
      'getItemAttachments(LIST_MAX_LIMIT + 1)',
    );
  },

  getCoverageStats: async () => {
    // No id list or limit parameter.
  },
};

export function registerStoreBoundsConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;
  const contractScopedMethods = extractScopedStoreMethods();

  test('A30/C-1: scoped-read bounds conformance covers every Store method taking ReadScope', () => {
    expect(contractScopedMethods.length).toBeGreaterThan(0);
    expect([...Object.keys(SCOPED_BOUND_SPECS)].sort()).toEqual([...contractScopedMethods].sort());
  });

  test('A30/C-1: every scoped Store method enforces its id and limit bounds with RangeError naming the limit and reads nothing', async () => {
    await withTempDir('olympus-store-a30-bounds-', async (dir) => {
      const sqlLog: string[] = [];
      const baseOpts = makeOptions();
      const limits = Object.freeze({
        ...baseOpts.limits,
        SLOW_SQL_LOG_MS: 0,
      });
      const store = await makeStore(dir, {
        ...baseOpts,
        limits,
        onSlowSql: (name) => {
          sqlLog.push(name);
        },
      });
      try {
        const accountId = await seedAccount(store);
        await store.setActiveIndexVersion('v1');
        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a30-bounds',
          kind: 'dm',
          title: 'Bounds Chat',
        });
        const item = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'item-a30-bounds',
          conversation_id: conv.id,
          media_kind: 'text',
          title: 'Bound Seed Item',
          body_text: 'Bound seed body text',
          body_hash: 'h-a30-bounds',
          saved_at: Date.UTC(2026, 11, 9, 9, 0),
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, item.item_id, 'h-a30-bounds');

        const scope = createPrivateReadScope('a30-bounds-priv');
        for (const methodName of contractScopedMethods) {
          const check = SCOPED_BOUND_SPECS[methodName as ScopedStoreMethodName];
          await check({
            store,
            scope,
            limits,
            itemId: item.item_id,
            convId: conv.id,
            sqlLog,
          });
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A30/C-2: fan-out archive (3x LIST_MAX_LIMIT replies, attachments, chunks; > LIST_MAX_LIMIT groups) holds every bound and whole counts in stated order', async () => {
    await withTempDir('olympus-store-a30-fanout-', async (dir) => {
      const opts = makeOptions();
      const { limits } = opts;
      const store = await makeStore(dir, opts);
      try {
        const accountId = await seedAccount(store);
        await store.setActiveIndexVersion('v1');
        const baseTs = Date.UTC(2026, 11, 9, 9, 15);
        const fanOutCount = 3 * limits.LIST_MAX_LIMIT;
        const outgoingCount = Math.min(limits.READ_MAX_ITEMS * 3, fanOutCount);

        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a30-fanout',
          kind: 'group',
          title: 'Fanout Chat',
        });

        // Outgoing targets that the hub replies to (mixing authored_at, saved_at fallback, and ties).
        const outgoingTargets: { readonly id: string; readonly sortTs: number }[] = [];
        const outgoingExtIds: string[] = [];
        for (let i = 0; i < outgoingCount; i += 1) {
          const extId = `a30-out-target-${i}`;
          outgoingExtIds.push(extId);
          // Reverse order with ties every 3 items and null authored_at every 4 items.
          const bucket = Math.floor((outgoingCount - 1 - i) / 3);
          const ts = baseTs + bucket * 1_000;
          const useAuthored = i % 4 !== 0;
          const written = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: extId,
            conversation_id: conv.id,
            media_kind: 'text',
            title: `Out Target ${i}`,
            body_text: `Target body ${i}`,
            body_hash: `h-out-${i}`,
            authored_at: useAuthored ? ts : null,
            saved_at: useAuthored ? ts + 500_000 : ts,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, written.item_id, `h-out-${i}`);
          outgoingTargets.push({ id: written.item_id, sortTs: ts });
        }

        const hubChunks = [];
        for (let i = 0; i < fanOutCount; i += 1) {
          const start = i * 10;
          hubChunks.push({
            ...makeEmbeddedChunk({
              id: `ch-a30-fanout-${String(i).padStart(4, '0')}`,
              chunk_index: i,
              heading: `Section ${i}`,
              text: `Chunk ${String(i).padStart(4, '0')}`,
              text_hash: `ch-h-fanout-${i}`,
              vector: [1, 0, 0, 0],
            }),
            start_char: start,
            end_char: start + 10,
          });
        }
        const hub = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-fanout-hub',
          conversation_id: conv.id,
          media_kind: 'document',
          title: 'Fanout Hub Item',
          body_text: 'a'.repeat(fanOutCount * 10),
          body_hash: 'h-a30-fanout-hub',
          authored_at: baseTs + 10_000_000,
          saved_at: baseTs + 10_000_000,
          extract_status: 'ready',
          reply_to_external_ids: outgoingExtIds,
          chunks: hubChunks,
        });
        await settlePrivateViaJudge(store, hub.item_id, 'h-a30-fanout-hub');

        // 3x LIST_MAX_LIMIT incoming replies to hub (mixing authored_at, saved_at fallback, and ties).
        const incomingReplies: { readonly id: string; readonly sortTs: number }[] = [];
        for (let i = 0; i < fanOutCount; i += 1) {
          const bucket = Math.floor((fanOutCount - 1 - i) / 4);
          const ts = baseTs + bucket * 1_000;
          const useAuthored = i % 5 !== 0;
          const written = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: `a30-in-reply-${i}`,
            conversation_id: conv.id,
            media_kind: 'text',
            title: `In Reply ${i}`,
            body_text: `Reply body ${i}`,
            body_hash: `h-in-${i}`,
            authored_at: useAuthored ? ts : null,
            saved_at: useAuthored ? ts + 900_000 : ts,
            extract_status: 'ready',
            reply_to_external_ids: ['a30-fanout-hub'],
          });
          await settlePrivateViaJudge(store, written.item_id, `h-in-${i}`);
          incomingReplies.push({ id: written.item_id, sortTs: ts });
        }

        // 3x LIST_MAX_LIMIT attachments on hub (with duplicate titles to test title, then id order).
        const attachments: { readonly id: string; readonly title: string }[] = [];
        for (let i = 0; i < fanOutCount; i += 1) {
          const titleGroup = Math.floor((fanOutCount - 1 - i) / 3);
          const title = `att-${String(titleGroup).padStart(4, '0')}.pdf`;
          const written = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: `a30-att-${i}`,
            parent_item_id: hub.item_id,
            media_kind: 'document',
            title,
            body_text: `Attachment body ${i}`,
            body_hash: `h-att-${i}`,
            saved_at: baseTs + i,
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, written.item_id, `h-att-${i}`);
          attachments.push({ id: written.item_id, title });
        }

        // > LIST_MAX_LIMIT folder groups under a dedicated account so countItems buckets are cut.
        const groupAcct = await store.upsertAccount({
          source: 'synthetic-source',
          part: 'groups',
          external_account_id: 'acct-a30-groups',
          display_name: 'Groups Account',
        });
        const groupCount = limits.LIST_MAX_LIMIT + 15;
        const expectedGroupCounts: { readonly key: string; readonly count: number }[] = [];
        let totalGroupItems = 0;
        for (let g = 0; g < groupCount; g += 1) {
          const folder = await store.upsertFolder({
            account_id: groupAcct.id,
            external_id: `fld-a30-grp-${String(g).padStart(4, '0')}`,
            grouping_kind: 'folder',
            name: `Group ${String(g).padStart(4, '0')}`,
          });
          const itemCount = g < 10 ? 3 : g < 25 ? 2 : 1;
          for (let j = 0; j < itemCount; j += 1) {
            const written = await store.upsertItem({
              account_id: groupAcct.id,
              source: 'synthetic-source',
              external_id: `a30-grp-${g}-item-${j}`,
              media_kind: 'document',
              title: `Grp ${g} Item ${j}`,
              body_text: `Body ${g}-${j}`,
              body_hash: `h-grp-${g}-${j}`,
              saved_at: baseTs + g * 10 + j,
              extract_status: 'ready',
              folder_ids: [folder.id],
            });
            await settlePrivateViaJudge(store, written.item_id, `h-grp-${g}-${j}`);
            totalGroupItems += 1;
          }
          expectedGroupCounts.push({ key: folder.id, count: itemCount });
        }

        const priv = createPrivateReadScope('a30-fanout-priv');

        // 1. Replies bound and order (both sides: outgoing as src, incoming as dst).
        const perItem = limits.READ_MAX_ITEMS;
        const edges = await store.getReplyEdges(priv, [hub.item_id], perItem);
        const outEdges = edges.filter((e) => e.src_id === hub.item_id);
        const inEdges = edges.filter((e) => e.dst_id === hub.item_id);
        expect(outEdges).toHaveLength(perItem);
        expect(inEdges).toHaveLength(perItem);

        const cmpTimeThenId = (
          a: { readonly sortTs: number; readonly id: string },
          b: { readonly sortTs: number; readonly id: string },
        ): number =>
          a.sortTs !== b.sortTs ? a.sortTs - b.sortTs : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

        const expectedOutIds = [...outgoingTargets]
          .sort(cmpTimeThenId)
          .slice(0, perItem)
          .map((t) => t.id);
        const expectedInIds = [...incomingReplies]
          .sort(cmpTimeThenId)
          .slice(0, perItem)
          .map((r) => r.id);
        expect(outEdges.map((e) => e.dst_id)).toEqual(expectedOutIds);
        expect(inEdges.map((e) => e.src_id)).toEqual(expectedInIds);

        // 2. Attachments bound, title-then-id order, and whole attachment_count.
        const attMap = await store.getItemAttachments(priv, [hub.item_id]);
        const hubAtt = attMap.get(hub.item_id);
        expect(hubAtt).toBeDefined();
        expect(hubAtt?.attachment_count).toBe(fanOutCount);
        expect(hubAtt?.attachments).toHaveLength(limits.LIST_DEFAULT_LIMIT);
        const expectedAttIds = [...attachments]
          .sort((a, b) =>
            a.title !== b.title
              ? a.title < b.title
                ? -1
                : 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0,
          )
          .slice(0, limits.LIST_DEFAULT_LIMIT)
          .map((a) => a.id);
        expect(hubAtt?.attachments.map((a) => a.item_id)).toEqual(expectedAttIds);

        // 3. Chunks bound, position order, and null embeddings.
        const chunks = await store.getChunksForItem(priv, hub.item_id, {
          limit: limits.LIST_MAX_LIMIT,
        });
        expect(chunks).toHaveLength(limits.LIST_MAX_LIMIT);
        for (let i = 0; i < chunks.length; i += 1) {
          expect(chunks[i]?.chunk_index).toBe(i);
          expect(chunks[i]?.embedding).toBeNull();
        }

        // 4. countItems groups bound (LIST_MAX_LIMIT), count-desc-then-key-asc order, whole exact_count.
        const counted = await store.countItems(priv, { account_id: groupAcct.id }, 'folder');
        expect(counted.exact_count).toBe(totalGroupItems);
        expect(counted.buckets).toHaveLength(limits.LIST_MAX_LIMIT);
        const expectedTopBuckets = [...expectedGroupCounts]
          .sort((a, b) =>
            a.count !== b.count ? b.count - a.count : a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
          )
          .slice(0, limits.LIST_MAX_LIMIT);
        expect(counted.buckets.map((b) => ({ key: b.key, count: b.count }))).toEqual(
          expectedTopBuckets,
        );
      } finally {
        await store.close();
      }
    });
  });

  test('A30/C-3: getChunksForItem selects exactly overlapping chunks in order and returns null embedding at every scope', async () => {
    await withTempDir('olympus-store-a30-chunk-window-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        await store.setActiveIndexVersion('v1');
        const baseTs = Date.UTC(2026, 11, 9, 9, 30);

        const spans: readonly {
          readonly idx: number;
          readonly start: number;
          readonly end: number;
        }[] = [
          { idx: 0, start: 0, end: 100 },
          { idx: 1, start: 80, end: 200 },
          { idx: 2, start: 200, end: 300 },
          { idx: 3, start: 300, end: 400 },
          { idx: 4, start: 400, end: 500 },
        ];

        const makeSpannedChunks = (prefix: string) =>
          spans.map((s) => ({
            ...makeEmbeddedChunk({
              id: `${prefix}-ch-${s.idx}`,
              chunk_index: s.idx,
              heading: `Heading ${s.idx}`,
              text: `Span ${s.start}..${s.end}`,
              text_hash: `${prefix}-h-${s.idx}`,
              vector: [0.8, 0.6, 0, 0],
            }),
            start_char: s.start,
            end_char: s.end,
          }));

        const privItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-cw-priv',
          media_kind: 'document',
          title: 'Chunk Window Private',
          body_text: 'p'.repeat(500),
          body_hash: 'h-cw-priv',
          saved_at: baseTs,
          extract_status: 'ready',
          chunks: makeSpannedChunks('priv'),
        });
        await settlePrivateViaJudge(store, privItem.item_id, 'h-cw-priv');

        const secItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a30-cw-sec',
          media_kind: 'document',
          title: 'Chunk Window Secure',
          body_text: 's'.repeat(500),
          body_hash: 'h-cw-sec',
          saved_at: baseTs + 1000,
          extract_status: 'ready',
          chunks: makeSpannedChunks('sec'),
        });
        await store.recordJudgeVerdict({
          item_id: secItem.item_id,
          judged_hash: 'h-cw-sec',
          level: LEVEL_SECURE,
          judge_version: 'conformance-a30',
          model: 'synthetic-judge',
        });

        const metaScope = createMetadataReadScope('a30-cw-meta');
        const privScope = createPrivateReadScope('a30-cw-priv');
        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a30-cw-sec',
          reason: 'chunk window conformance',
        });
        const unitScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a30-cw-units',
          reason: 'chunk window unit-scoped conformance',
          secureUnits: new Set([secureUnitKey({ id: secItem.item_id, conversation_id: null })]),
        });

        const windowCases: readonly {
          readonly window: StoreChunkWindow;
          readonly expectedIndices: readonly number[];
        }[] = [
          { window: { limit: 10 }, expectedIndices: [0, 1, 2, 3, 4] },
          { window: { from_char: 100, to_char: 300, limit: 10 }, expectedIndices: [1, 2] },
          { window: { from_char: 150, limit: 10 }, expectedIndices: [1, 2, 3, 4] },
          { window: { to_char: 150, limit: 10 }, expectedIndices: [0, 1] },
          { window: { from_char: 0, to_char: 500, limit: 2 }, expectedIndices: [0, 1] },
          { window: { from_char: 200, to_char: 201, limit: 10 }, expectedIndices: [2] },
          { window: { from_char: 500, limit: 10 }, expectedIndices: [] },
        ];

        for (const { window, expectedIndices } of windowCases) {
          for (const scope of [privScope, secScope, unitScope]) {
            const privChunks = await store.getChunksForItem(scope, privItem.item_id, window);
            expect(privChunks.map((c) => c.chunk_index)).toEqual(expectedIndices);
            for (const c of privChunks) {
              expect(c.embedding).toBeNull();
            }
          }
          for (const scope of [secScope, unitScope]) {
            const secChunks = await store.getChunksForItem(scope, secItem.item_id, window);
            expect(secChunks.map((c) => c.chunk_index)).toEqual(expectedIndices);
            for (const c of secChunks) {
              expect(c.embedding).toBeNull();
            }
          }
          expect(await store.getChunksForItem(privScope, secItem.item_id, window)).toEqual([]);
          expect(await store.getChunksForItem(metaScope, privItem.item_id, window)).toEqual([]);
          expect(await store.getChunksForItem(metaScope, secItem.item_id, window)).toEqual([]);
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A30/F: listWorkFailures orders earliest next_attempt_at first, ties by item_id then stage, and refuses limit above LIST_MAX_LIMIT', async () => {
    await withTempDir('olympus-store-a30-failures-', async (dir) => {
      const sqlLog: string[] = [];
      const baseOpts = makeOptions();
      const smallMax = 4;
      const limits = Object.freeze({
        ...baseOpts.limits,
        LIST_MAX_LIMIT: smallMax,
        SLOW_SQL_LOG_MS: 0,
      });
      const store = await makeStore(dir, {
        ...baseOpts,
        limits,
        onSlowSql: (name) => {
          sqlLog.push(name);
        },
      });
      try {
        const accountId = await seedAccount(store);
        const baseTs = Date.UTC(2026, 11, 9, 9, 45);
        const itemIds: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const item = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: `a30-wf-item-${i}`,
            media_kind: 'document',
            title: `Work Failure Item ${i}`,
            body_text: `Body ${i}`,
            body_hash: `h-wf-${i}`,
            saved_at: baseTs + i * 1000,
            extract_status: 'ready',
          });
          itemIds.push(item.item_id);
        }
        const sortedIds = [...itemIds].sort();
        const [idA, idB, idC] = sortedIds as [string, string, string];

        // Record 6 failures across different next_attempt_at times and deliberate ties on
        // next_attempt_at (different items) and on (next_attempt_at, item_id) (different stages).
        const recorded = [
          await store.recordWorkFailure({
            item_id: idB,
            stage: 'judge',
            error: 'internal',
            now_ms: baseTs + 5_000,
          }),
          await store.recordWorkFailure({
            item_id: idB,
            stage: 'extract',
            error: 'internal',
            now_ms: baseTs + 2_000,
          }),
          await store.recordWorkFailure({
            item_id: idA,
            stage: 'screen',
            error: 'internal',
            now_ms: baseTs + 2_000,
          }),
          await store.recordWorkFailure({
            item_id: idA,
            stage: 'extract',
            error: 'internal',
            now_ms: baseTs + 2_000,
          }),
          await store.recordWorkFailure({
            item_id: idC,
            stage: 'embed',
            error: 'internal',
            now_ms: baseTs + 1_000,
          }),
          await store.recordWorkFailure({
            item_id: idC,
            stage: 'screen',
            error: 'internal',
            now_ms: baseTs + 9_000,
          }),
        ];

        const expectedOrder = [...recorded].sort((a, b) => {
          if (a.next_attempt_at !== b.next_attempt_at) {
            return a.next_attempt_at - b.next_attempt_at;
          }
          if (a.item_id !== b.item_id) {
            return a.item_id < b.item_id ? -1 : 1;
          }
          return a.stage < b.stage ? -1 : a.stage > b.stage ? 1 : 0;
        });

        // Default limit when absent is LIST_MAX_LIMIT (smallMax = 4).
        const defaultListed = await store.listWorkFailures();
        expect(defaultListed).toHaveLength(smallMax);
        expect(defaultListed.map((f) => `${f.next_attempt_at}:${f.item_id}:${f.stage}`)).toEqual(
          expectedOrder
            .slice(0, smallMax)
            .map((f) => `${f.next_attempt_at}:${f.item_id}:${f.stage}`),
        );

        // Explicit limits up to LIST_MAX_LIMIT return the earliest entries in exact order.
        const firstOne = await store.listWorkFailures({ limit: 1 });
        expect(firstOne).toHaveLength(1);
        expect(firstOne[0]?.item_id).toBe(idC);
        expect(firstOne[0]?.stage).toBe('embed');

        const atMax = await store.listWorkFailures({ limit: smallMax });
        expect(atMax.map((f) => `${f.item_id}:${f.stage}`)).toEqual(
          expectedOrder.slice(0, smallMax).map((f) => `${f.item_id}:${f.stage}`),
        );

        // Refused above LIST_MAX_LIMIT with RangeError naming LIST_MAX_LIMIT and nothing read.
        await expectLimitRefusal(
          () => store.listWorkFailures({ limit: smallMax + 1 }),
          ['LIST_MAX_LIMIT'],
          sqlLog,
          'listWorkFailures(LIST_MAX_LIMIT + 1)',
        );
      } finally {
        await store.close();
      }
    });
  });
}
