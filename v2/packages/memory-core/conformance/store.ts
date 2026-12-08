// Store contract conformance suite (Plan 3.1, 3.2, R8, R9, R10, R15, P10, P17, P21).
// Runs through v2/testkit.ts on both Bun and Node.

import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createPrivateReadScope,
} from '../src/types.ts';

export type StoreFactory = (dataDir: string) => Store | Promise<Store>;

async function seedAccount(store: Store): Promise<string> {
  const account = await store.upsertAccount({
    source: 'synthetic-source',
    part: 'default',
    external_account_id: 'acct-1',
    display_name: 'Synthetic Account',
  });
  return account.id;
}

export function runStoreConformance(makeStore: StoreFactory, label = 'Store'): void {
  describe(`${label} conformance`, () => {
    test('single write path preserves monotonic saved_at and resets tier on body change (R8)', async () => {
      await withTempDir('olympus-store-r8-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const firstSavedAt = Date.UTC(2026, 0, 1);
          const first = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-1',
            media_kind: 'text',
            title: 'Original title',
            body_text: 'Original private text',
            body_hash: 'hash-v1',
            saved_at: firstSavedAt,
            tier: LEVEL_PRIVATE,
            tier_source: 'judge',
            extract_status: 'ready',
            screened_hash: 'hash-v1',
          });
          expect(first.created).toBe(true);
          expect(first.item.saved_at).toBe(firstSavedAt);

          // Re-upsert with changed body_hash: saved_at stays monotonic, tier resets fail-closed to Secure/pending.
          const second = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-1',
            media_kind: 'text',
            title: 'Edited title',
            body_text: 'Edited sensitive content',
            body_hash: 'hash-v2',
            saved_at: Date.UTC(2026, 5, 1),
            extract_status: 'ready',
          });
          expect(second.created).toBe(false);
          expect(second.item.id).toBe(first.item.id);
          expect(second.body_changed).toBe(true);
          expect(second.item.saved_at).toBe(firstSavedAt);
          expect(second.item.tier).toBe(LEVEL_SECURE);
          expect(second.item.tier_source).toBe('pending');
        } finally {
          await store.close();
        }
      });
    });

    test('P10: Secret items keep no body_text, zero chunks, and never appear in scoped reads or FTS', async () => {
      await withTempDir('olympus-store-p10-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-p10');
          const res = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-secret',
            media_kind: 'text',
            title: 'Credential note',
            body_text: 'SECRET_CANARY_TOKEN_VALUE',
            body_hash: 'hash-secret',
            saved_at: Date.UTC(2026, 0, 2),
            tier: LEVEL_SECRET,
            tier_source: 'secret_screen',
            secret_detected: true,
            extract_status: 'ready',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: 25,
                text: 'SECRET_CANARY_TOKEN_VALUE',
                text_hash: 'ch-secret',
                index_version: 'v1',
              },
            ],
          });

          expect(res.item.tier).toBe(LEVEL_SECRET);
          expect(res.item.body_text).toBeNull();

          const fetched = await store.getItem(scope, res.item.id);
          expect(fetched).toBeNull();

          const chunks = await store.getChunksForItem(scope, res.item.id);
          expect(chunks).toHaveLength(0);

          const fts = await store.searchFts(scope, {
            query: 'SECRET_CANARY_TOKEN_VALUE',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(fts.hits.some((h) => h.item_id === res.item.id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    });

    test('R15: level-0 ReadScope never returns Secure item body_text, chunks, or FTS snippets', async () => {
      await withTempDir('olympus-store-r15-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-r15');

          const secureWrite = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-secure',
            media_kind: 'document',
            title: 'Secure Contract',
            body_text: 'CONFIDENTIAL_CLAUSE_ALPHA',
            body_hash: 'hash-sec',
            saved_at: Date.UTC(2026, 0, 3),
            tier: LEVEL_SECURE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'hash-sec',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: 25,
                text: 'CONFIDENTIAL_CLAUSE_ALPHA',
                text_hash: 'ch-sec',
                index_version: 'v1',
              },
            ],
          });

          const readItem = await store.getItem(privateScope, secureWrite.item.id);
          expect(readItem).toBeDefined();
          expect(readItem?.title).toBe('Secure Contract');
          expect(readItem?.body_text).toBeNull();
          expect(readItem?.content_withheld).toBe(true);

          const chunks = await store.getChunksForItem(privateScope, secureWrite.item.id);
          expect(chunks).toHaveLength(0);

          const fts = await store.searchFts(privateScope, {
            query: 'CONFIDENTIAL_CLAUSE_ALPHA',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          for (const hit of fts.hits) {
            if (hit.item_id === secureWrite.item.id) {
              expect(hit.snippet).toBeNull();
            }
          }
        } finally {
          await store.close();
        }
      });
    });

    test('R40: raising an owner_rule updates stored item levels in the same transaction', async () => {
      await withTempDir('olympus-store-r40-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'folder-tax',
            grouping_kind: 'folder',
            name: 'Tax',
          });
          const itemRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-tax-1',
            media_kind: 'document',
            title: 'Return 2026',
            body_text: 'Private until folder rule raises it',
            body_hash: 'hash-tax',
            saved_at: Date.UTC(2026, 0, 4),
            tier: LEVEL_PRIVATE,
            tier_source: 'judge',
            extract_status: 'ready',
            screened_hash: 'hash-tax',
            folder_ids: [folder.id],
          });

          const privateScope = createPrivateReadScope('conformance-r40');
          const before = await store.getItem(privateScope, itemRes.item.id);
          expect(before?.body_text).toBe('Private until folder rule raises it');

          const ruleRes = await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: folder.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          expect(ruleRes.affected_item_count).toBeGreaterThanOrEqual(1);

          const after = await store.getItem(privateScope, itemRes.item.id);
          expect(after?.tier).toBe(LEVEL_SECURE);
          expect(after?.body_text).toBeNull();
          expect(after?.content_withheld).toBe(true);
        } finally {
          await store.close();
        }
      });
    });

    test('P17/P21: acknowledged writes survive close and reopen', async () => {
      await withTempDir('olympus-store-p17-', async (dir) => {
        const store1 = await makeStore(dir);
        const accountId = await seedAccount(store1);
        const itemRes = await store1.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-durable',
          media_kind: 'text',
          title: 'Durable item',
          body_text: 'Must survive reopen',
          body_hash: 'hash-durable',
          saved_at: Date.UTC(2026, 0, 5),
          tier: LEVEL_PRIVATE,
          tier_source: 'manual',
          extract_status: 'ready',
          screened_hash: 'hash-durable',
        });
        const change = await store1.recordChange({
          actor: 'owner_dashboard',
          op: 'set_item_level',
          target_kind: 'item',
          target_id: itemRes.item.id,
          before_json: '{"tier":10}',
          after_json: '{"tier":0}',
        });
        await store1.recordSpending({
          bucket: 'synthetic-bucket',
          job: 'sync',
          day_utc: '2026-01-05',
          cost_microusd: 1000,
          units: 1,
        });
        await store1.close();

        const store2 = await makeStore(dir);
        try {
          const scope = createPrivateReadScope('conformance-p17');
          const reopened = await store2.getItem(scope, itemRes.item.id);
          expect(reopened?.id).toBe(itemRes.item.id);
          expect(reopened?.body_text).toBe('Must survive reopen');

          const reopenedChange = await store2.getChange(change.id);
          expect(reopenedChange?.id).toBe(change.id);

          const spend = await store2.getDailySpending('synthetic-bucket', '2026-01-05');
          expect(spend.total_microusd).toBe(1000);
        } finally {
          await store2.close();
        }
      });
    });

    test('R9: derived queue nextPendingWork and work_failures park failing items', async () => {
      await withTempDir('olympus-store-r9-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const itemRes = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-q1',
            media_kind: 'document',
            title: 'Pending extract',
            saved_at: Date.UTC(2026, 0, 6),
            extract_status: 'pending',
          });

          const now = Date.UTC(2026, 0, 6);
          const pending = await store.nextPendingWork('extract', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: now,
          });
          expect(pending.some((p) => p.item_id === itemRes.item.id)).toBe(true);

          let lastFailure;
          for (let i = 0; i < DEFAULT_LIMITS.WORK_MAX_ATTEMPTS; i += 1) {
            lastFailure = await store.recordWorkFailure({
              item_id: itemRes.item.id,
              stage: 'extract',
              error: 'corrupt file',
              now_ms: now + i,
            });
          }
          expect(lastFailure?.parked).toBe(true);

          const parkedList = await store.listWorkFailures({ stage: 'extract', parked: true });
          expect(parkedList.some((f) => f.item_id === itemRes.item.id)).toBe(true);
        } finally {
          await store.close();
        }
      });
    });

    test('R10: reply edges compute effective tier at read time', async () => {
      await withTempDir('olympus-store-r10-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const parent = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-parent',
            media_kind: 'text',
            body_text: 'Parent secure message',
            body_hash: 'h-parent',
            saved_at: Date.UTC(2026, 0, 7),
            tier: LEVEL_SECURE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'h-parent',
          });
          const child = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-child',
            media_kind: 'text',
            body_text: 'Public reply',
            body_hash: 'h-child',
            saved_at: Date.UTC(2026, 0, 8),
            tier: LEVEL_PRIVATE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'h-child',
            reply_to_external_ids: ['msg-parent'],
          });

          const scope = createPrivateReadScope('conformance-r10');
          const edges = await store.getReplyEdges(scope, [child.item.id]);
          expect(edges.length).toBeGreaterThanOrEqual(1);
          const edge = edges.find((e) => e.src_id === child.item.id && e.dst_id === parent.item.id);
          expect(edge?.effective_tier).toBe(LEVEL_SECURE);
          expect(edge?.content_withheld).toBe(true);
        } finally {
          await store.close();
        }
      });
    });

    test('searchFts paging by next_cursor until absent returns every match exactly once', async () => {
      await withTempDir('olympus-store-search-cursor-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-search-cursor');
          const expectedIds: string[] = [];

          for (let idx = 1; idx <= 5; idx += 1) {
            const body = `Entry ${idx} discussing MARIGOLD_ARCHIVE_TOKEN in detail`;
            const ts = Date.UTC(2026, 1, idx);
            const res = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `ext-page-${idx}`,
              media_kind: 'text',
              title: `Paged Note ${idx}`,
              body_text: body,
              body_hash: `hash-page-${idx}`,
              authored_at: ts,
              saved_at: ts,
              tier: LEVEL_PRIVATE,
              tier_source: 'manual',
              extract_status: 'ready',
              screened_hash: `hash-page-${idx}`,
              chunks: [
                {
                  chunk_index: 0,
                  start_char: 0,
                  end_char: body.length,
                  text: body,
                  text_hash: `ch-page-${idx}`,
                  index_version: 'v1',
                },
              ],
            });
            expectedIds.push(res.item.id);
          }

          await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-page-unrelated',
            media_kind: 'text',
            title: 'Unrelated Note',
            body_text: 'Completely unrelated content without the query term',
            body_hash: 'hash-page-unrelated',
            authored_at: Date.UTC(2026, 1, 10),
            saved_at: Date.UTC(2026, 1, 10),
            tier: LEVEL_PRIVATE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'hash-page-unrelated',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: 51,
                text: 'Completely unrelated content without the query term',
                text_hash: 'ch-page-unrelated',
                index_version: 'v1',
              },
            ],
          });

          const seenIds: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          const maxPages = expectedIds.length + 2;

          while (pages < maxPages) {
            const page = await store.searchFts(scope, {
              query: 'MARIGOLD_ARCHIVE_TOKEN',
              limit: 2,
              cursor,
            });
            pages += 1;
            expect(page.hits.length).toBeLessThanOrEqual(2);
            for (const hit of page.hits) {
              seenIds.push(hit.item_id);
            }
            if (page.next_cursor === undefined) {
              break;
            }
            expect(typeof page.next_cursor).toBe('string');
            expect(page.next_cursor.length).toBeGreaterThan(0);
            cursor = page.next_cursor;
          }

          expect(pages).toBeLessThan(maxPages);
          expect(pages).toBeGreaterThanOrEqual(3);
          expect(seenIds).toHaveLength(expectedIds.length);
          expect(new Set(seenIds).size).toBe(expectedIds.length);
          expect([...seenIds].sort()).toEqual([...expectedIds].sort());
        } finally {
          await store.close();
        }
      });
    });

    test('searchFts with sort: newest returns matching hits newest first', async () => {
      await withTempDir('olympus-store-search-newest-', async (dir) => {
        const store = await makeStore(dir);
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-search-newest');

          const middleBody = 'Mid-period memo mentioning ALBATROSS_SIGNAL once';
          const middleTs = Date.UTC(2026, 2, 10);
          const middle = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-sort-middle',
            media_kind: 'text',
            title: 'Middle',
            body_text: middleBody,
            body_hash: 'hash-sort-middle',
            authored_at: middleTs,
            saved_at: middleTs,
            tier: LEVEL_PRIVATE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'hash-sort-middle',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: middleBody.length,
                text: middleBody,
                text_hash: 'ch-sort-middle',
                index_version: 'v1',
              },
            ],
          });

          const oldestBody =
            'Oldest memo repeating ALBATROSS_SIGNAL ALBATROSS_SIGNAL ALBATROSS_SIGNAL';
          const oldestTs = Date.UTC(2026, 2, 1);
          const oldest = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-sort-oldest',
            media_kind: 'text',
            title: 'Oldest',
            body_text: oldestBody,
            body_hash: 'hash-sort-oldest',
            authored_at: oldestTs,
            saved_at: oldestTs,
            tier: LEVEL_PRIVATE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'hash-sort-oldest',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: oldestBody.length,
                text: oldestBody,
                text_hash: 'ch-sort-oldest',
                index_version: 'v1',
              },
            ],
          });

          const newestBody = 'Newest memo mentioning ALBATROSS_SIGNAL';
          const newestTs = Date.UTC(2026, 2, 20);
          const newest = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'ext-sort-newest',
            media_kind: 'text',
            title: 'Newest',
            body_text: newestBody,
            body_hash: 'hash-sort-newest',
            authored_at: newestTs,
            saved_at: newestTs,
            tier: LEVEL_PRIVATE,
            tier_source: 'manual',
            extract_status: 'ready',
            screened_hash: 'hash-sort-newest',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: newestBody.length,
                text: newestBody,
                text_hash: 'ch-sort-newest',
                index_version: 'v1',
              },
            ],
          });

          const res = await store.searchFts(scope, {
            query: 'ALBATROSS_SIGNAL',
            sort: 'newest',
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(res.hits.map((h) => h.item_id)).toEqual([
            newest.item.id,
            middle.item.id,
            oldest.item.id,
          ]);
          expect(res.next_cursor).toBeUndefined();
        } finally {
          await store.close();
        }
      });
    });
  });
}
