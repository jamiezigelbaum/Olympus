// Paging and sorting conformance cases for Store (searchFts cursor/newest, listItems cursor/filter).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertChunkInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_SECURE, createPrivateReadScope } from '../src/types.ts';
import type { StoreFactory, StoreFactoryOptions } from './store.ts';

export interface StorePagingHelpers {
  readonly makeStore: StoreFactory;
  readonly makeOptions: () => StoreFactoryOptions;
  readonly seedAccount: (store: Store) => Promise<string>;
  readonly settlePrivateViaJudge: (store: Store, itemId: string, bodyHash: string) => Promise<void>;
  readonly makeChunk: (text: string, hash: string) => UpsertChunkInput;
}

export function registerStorePagingConformance(helpers: StorePagingHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test('searchFts paging by next_cursor until absent returns every match exactly once', async () => {
    await withTempDir('olympus-store-search-cursor-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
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
            extract_status: 'ready',
            chunks: [makeChunk(body, `ch-page-${idx}`)],
          });
          await settlePrivateViaJudge(store, res.item_id, `hash-page-${idx}`);
          expectedIds.push(res.item_id);
        }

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
          for (const hit of page.hits) seenIds.push(hit.item_id);
          if (page.next_cursor === undefined) break;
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
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const scope = createPrivateReadScope('conformance-search-newest');
        const specs = [
          {
            id: 'ext-sort-middle',
            title: 'Middle',
            body: 'Mid memo ALBATROSS_SIGNAL once',
            ts: Date.UTC(2026, 2, 10),
          },
          {
            id: 'ext-sort-oldest',
            title: 'Oldest',
            body: 'Oldest ALBATROSS_SIGNAL ALBATROSS_SIGNAL ALBATROSS_SIGNAL',
            ts: Date.UTC(2026, 2, 1),
          },
          {
            id: 'ext-sort-newest',
            title: 'Newest',
            body: 'Newest memo ALBATROSS_SIGNAL',
            ts: Date.UTC(2026, 2, 20),
          },
        ];
        const ids: Record<string, string> = {};
        for (const s of specs) {
          const res = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: s.id,
            media_kind: 'text',
            title: s.title,
            body_text: s.body,
            body_hash: `hash-${s.id}`,
            authored_at: s.ts,
            saved_at: s.ts,
            extract_status: 'ready',
            chunks: [makeChunk(s.body, `ch-${s.id}`)],
          });
          await settlePrivateViaJudge(store, res.item_id, `hash-${s.id}`);
          ids[s.title] = res.item_id;
        }

        const res = await store.searchFts(scope, {
          query: 'ALBATROSS_SIGNAL',
          sort: 'newest',
          limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
        });
        expect(res.hits.map((h) => h.item_id)).toEqual([
          ids['Newest'],
          ids['Middle'],
          ids['Oldest'],
        ]);
        expect(res.next_cursor).toBeUndefined();
      } finally {
        await store.close();
      }
    });
  });

  test('L: listItems with conversation_id, date range, author (and from_me) walked by cursor returns every match once in order', async () => {
    await withTempDir('olympus-store-list-cursor-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const scope = createPrivateReadScope('conformance-list-cursor');
        const convA = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-a',
          kind: 'group',
          title: 'Group A',
        });
        const convB = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-b',
          kind: 'group',
          title: 'Group B',
        });
        const alice = await store.upsertPerson({ display_name: 'Alice Vance', is_exchanged: true });
        const bob = await store.upsertPerson({ display_name: 'Bob Chen', is_exchanged: true });
        const aliceId = await store.upsertIdentity({
          person_id: alice.id,
          kind: 'email',
          value_norm: 'alice@example.test',
          display_name: 'Alice Vance',
          name_source: 'contact',
          link_reason: 'exact_email',
          source: 'synthetic-source',
        });
        const bobId = await store.upsertIdentity({
          person_id: bob.id,
          kind: 'email',
          value_norm: 'bob@example.test',
          display_name: 'Bob Chen',
          name_source: 'contact',
          link_reason: 'exact_email',
          source: 'synthetic-source',
        });

        const rangeStart = Date.UTC(2026, 4, 1, 12);
        const rangeEnd = Date.UTC(2026, 4, 7);
        const specs = [
          {
            ext: 'm3',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 4),
          },
          {
            ext: 'm1',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 2),
          },
          {
            ext: 'm5',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 6),
          },
          {
            ext: 'm2',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 3),
          },
          {
            ext: 'm4',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 5),
          },
          {
            ext: 'too-early',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 1),
          },
          {
            ext: 'too-late',
            conv: convA.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 10),
          },
          {
            ext: 'other-author',
            conv: convA.id,
            sender: bobId.id,
            person: bob.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 4, 1),
          },
          {
            ext: 'other-conv',
            conv: convB.id,
            sender: aliceId.id,
            person: alice.id,
            fromMe: false,
            ts: Date.UTC(2026, 4, 4, 2),
          },
          {
            ext: 'from-owner',
            conv: convA.id,
            sender: null,
            person: null,
            fromMe: true,
            ts: Date.UTC(2026, 4, 4, 3),
          },
        ];
        const byExt: Record<string, string> = {};
        for (const s of specs) {
          const res = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: s.ext,
            conversation_id: s.conv,
            sender_identity_id: s.sender,
            is_from_me: s.fromMe,
            media_kind: 'text',
            body_text: `Message ${s.ext}`,
            body_hash: `hash-${s.ext}`,
            authored_at: s.ts,
            saved_at: s.ts,
            extract_status: 'ready',
            people: s.person ? [{ person_id: s.person, role: 'sender' }] : undefined,
          });
          await settlePrivateViaJudge(store, res.item_id, `hash-${s.ext}`);
          byExt[s.ext] = res.item_id;
        }

        const expectedOrdered = ['m1', 'm2', 'm3', 'm4', 'm5'].map((k) => byExt[k]!);
        const seenIds: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        const maxPages = expectedOrdered.length + 2;

        while (pages < maxPages) {
          const page = await store.listItems(scope, {
            filter: {
              conversation_id: convA.id,
              author: 'Alice Vance',
              date_field: 'authored_at',
              after: rangeStart,
              before: rangeEnd,
            },
            sort: 'oldest_authored',
            limit: 2,
            cursor,
          });
          pages += 1;
          expect(page.items.length).toBeLessThanOrEqual(2);
          for (const item of page.items) seenIds.push(item.id);
          if (page.next_cursor === null) break;
          expect(typeof page.next_cursor).toBe('string');
          expect(page.next_cursor.length).toBeGreaterThan(0);
          cursor = page.next_cursor;
        }

        expect(pages).toBeLessThan(maxPages);
        expect(pages).toBeGreaterThanOrEqual(3);
        expect(seenIds).toEqual(expectedOrdered);

        const mine = await store.listItems(scope, {
          filter: { conversation_id: convA.id, from_me: true },
          sort: 'oldest_authored',
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(mine.items.map((i) => i.id)).toEqual([byExt['from-owner']]);

        const notMine = await store.listItems(scope, {
          filter: {
            conversation_id: convA.id,
            from_me: false,
            date_field: 'authored_at',
            after: rangeStart,
            before: rangeEnd,
          },
          sort: 'newest_authored',
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(notMine.items.some((i) => i.id === byExt['from-owner'])).toBe(false);
        expect(notMine.items.length).toBe(6);
      } finally {
        await store.close();
      }
    });
  });

  test(
    'R10 & projections: reply edges compute effective tier; listMatchingItemIds filters;' +
      ' ScopedItem projects sender/folder/conversation',
    async () => {
      await withTempDir('olympus-store-r10-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const conv = await store.upsertConversation({
            account_id: accountId,
            external_id: 'conv-1',
            kind: 'group',
            title: 'Project Chat',
          });
          const folder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-work',
            grouping_kind: 'folder',
            name: 'Work',
          });
          const person = await store.upsertPerson({
            display_name: 'Maya Lin',
            is_exchanged: true,
          });
          const identity = await store.upsertIdentity({
            person_id: person.id,
            kind: 'email',
            value_norm: 'maya@example.test',
            display_name: 'Maya Lin',
            name_source: 'contact',
            link_reason: 'exact_email',
            source: 'synthetic-source',
          });

          const parent = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-parent',
            conversation_id: conv.id,
            sender_identity_id: identity.id,
            media_kind: 'text',
            body_text: 'Parent secure message',
            body_hash: 'h-parent',
            saved_at: Date.UTC(2026, 0, 7),
            extract_status: 'ready',
            folder_ids: [folder.id],
          });
          const child = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'msg-child',
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: 'Public reply',
            body_hash: 'h-child',
            saved_at: Date.UTC(2026, 0, 8),
            extract_status: 'ready',
            reply_to_external_ids: ['msg-parent'],
          });
          await settlePrivateViaJudge(store, child.item_id, 'h-child');

          const scope = createPrivateReadScope('conformance-r10');
          const edges = await store.getReplyEdges(scope, [child.item_id]);
          const edge = edges.find((e) => e.src_id === child.item_id && e.dst_id === parent.item_id);
          expect(edge?.effective_tier).toBe(LEVEL_SECURE);
          expect(edge?.content_withheld).toBe(true);

          const projected = await store.getItem(scope, parent.item_id);
          expect(projected?.conversation_title).toBe('Project Chat');
          expect(projected?.folder_names).toContain('Work');
          expect(projected?.resolved_sender?.display_name).toBe('Maya Lin');

          const folderIds = await store.listMatchingItemIds(scope, { folder: 'Work' });
          expect(folderIds.has(parent.item_id)).toBe(true);
          expect(folderIds.has(child.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );
}
