import { strict as assert } from 'node:assert';
import { describe } from '../../../../testkit.ts';
import { high, storeTest } from './stepback-fixtures.ts';

describe('folder subtree filtering and dated-first authored sort', () => {
  storeTest(
    'folder filter walks slash-delimited path subtrees without sibling collisions or LIKE wildcard leaks',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'files-a',
        external_account_id: 'main',
        display_name: 'Files Main',
      });

      const fWork = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work',
        name: '/2 Areas/Work',
      });
      const fPlan = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work/Planning',
        name: '/2 Areas/Work/Planning',
      });
      const fInbox = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work/_inbox',
        name: '/2 Areas/Work/_inbox',
      });
      const fSibling2 = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work2',
        name: '/2 Areas/Work2',
      });
      const fSiblingDash = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work-Archive',
        name: '/2 Areas/Work-Archive',
      });
      const fWildcardSibling = await store.upsertFolder({
        account_id: acct.id,
        external_id: '/2 Areas/Work/Xinbox',
        name: '/2 Areas/Work/Xinbox',
      });

      const base = {
        account_id: acct.id,
        source: 'files-a',
        part: 'files',
        media_kind: 'document' as const,
        message_kind: 'message' as const,
      };

      // Undated directory stub sitting directly in /2 Areas/Work with a newer saved_at
      const dirStub = await store.upsertItem({
        ...base,
        external_id: 'dir-planning',
        title: 'Planning',
        authored_at: null,
        saved_at: 2_000_000,
        folder_ids: [fWork.id],
      });
      // Dated real files inside subfolders (one older than dirStub's saved_at, one newer)
      const fileOld = await store.upsertItem({
        ...base,
        external_id: 'file-plan-old',
        title: 'Roadmap Oct.md',
        body_text: 'October roadmap notes',
        body_hash: 'h-plan-old',
        authored_at: 1_500_000,
        saved_at: 1_500_500,
        folder_ids: [fPlan.id],
      });
      const fileNew = await store.upsertItem({
        ...base,
        external_id: 'file-inbox-new',
        title: 'Brief Dec.md',
        body_text: 'December brief notes',
        body_hash: 'h-inbox-new',
        authored_at: 3_000_000,
        saved_at: 3_000_500,
        folder_ids: [fInbox.id],
      });
      // Items in sibling folders that must NOT match /2 Areas/Work
      await store.upsertItem({
        ...base,
        external_id: 'file-work2',
        title: 'Work2 Spec.md',
        authored_at: 4_000_000,
        saved_at: 4_000_500,
        folder_ids: [fSibling2.id],
      });
      await store.upsertItem({
        ...base,
        external_id: 'file-work-archive',
        title: 'Old Archive.md',
        authored_at: 4_100_000,
        saved_at: 4_100_500,
        folder_ids: [fSiblingDash.id],
      });
      await store.upsertItem({
        ...base,
        external_id: 'file-xinbox',
        title: 'Xinbox Note.md',
        authored_at: 1_200_000,
        saved_at: 1_200_500,
        folder_ids: [fWildcardSibling.id],
      });

      const scope = high;

      // 1. Subtree match on /2 Areas/Work includes direct + subfolders, excludes /Work2 and /Work-Archive
      const listed = await store.listItems(scope, {
        filter: { source: 'files-a', folder: fWork.id },
        sort: 'newest_authored',
        limit: 10,
      });
      assert.deepEqual(
        listed.items.map((it) => it.id),
        [fileNew.item_id, fileOld.item_id, listed.items[2]!.id, dirStub.item_id],
      );
      assert.equal(listed.items.length, 4);
      // Dated items (fileNew, fileOld, file-xinbox) all precede undated dirStub even though dirStub.saved_at > fileOld.authored_at!
      assert.equal(listed.items[0]!.id, fileNew.item_id);
      assert.equal(listed.items[1]!.id, fileOld.item_id);
      assert.equal(listed.items[3]!.id, dirStub.item_id);

      // 2. Underscore in _inbox does NOT act as a SQL LIKE wildcard (must NOT match Xinbox!)
      const inboxOnly = await store.listItems(scope, {
        filter: { source: 'files-a', folder: fInbox.id },
        sort: 'newest_authored',
        limit: 10,
      });
      assert.deepEqual(
        inboxOnly.items.map((it) => it.id),
        [fileNew.item_id],
      );

      // 3. countItems respects subtree
      const cnt = await store.countItems(scope, { source: 'files-a', folder: '/2 Areas/Work' });
      assert.equal(cnt.exact_count, 4);

      // 4. Keyset pagination across dated -> undated boundary (limit=2) returns exact 4 unique items in order
      const p1 = await store.listItems(scope, {
        filter: { source: 'files-a', folder: fWork.id },
        sort: 'newest_authored',
        limit: 2,
      });
      assert.equal(p1.items.length, 2);
      assert.ok(p1.next_cursor);
      const p2 = await store.listItems(scope, {
        filter: { source: 'files-a', folder: fWork.id },
        sort: 'newest_authored',
        limit: 2,
        cursor: p1.next_cursor!,
      });
      assert.equal(p2.items.length, 2);
      assert.equal(p2.next_cursor, null);
      assert.deepEqual(
        [...p1.items, ...p2.items].map((it) => it.id),
        listed.items.map((it) => it.id),
      );

      // 5. oldest_authored also puts dated items before undated items
      const oldest = await store.listItems(scope, {
        filter: { source: 'files-a', folder: fWork.id },
        sort: 'oldest_authored',
        limit: 10,
      });
      assert.equal(oldest.items[oldest.items.length - 1]!.id, dirStub.item_id);
      assert.equal(oldest.items[2]!.id, fileNew.item_id);
    },
  );

  storeTest(
    'folder filter walks recursive parent_folder_id trees for non-path folders',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'docs-b',
        external_account_id: 'main',
        display_name: 'Docs Main',
      });

      const root = await store.upsertFolder({
        account_id: acct.id,
        external_id: 'gd-root',
        name: 'Projects',
      });
      const child = await store.upsertFolder({
        account_id: acct.id,
        external_id: 'gd-child',
        name: 'Olympus',
        parent_folder_id: root.id,
      });
      const grandchild = await store.upsertFolder({
        account_id: acct.id,
        external_id: 'gd-grand',
        name: 'Specs',
        parent_folder_id: child.id,
      });
      const other = await store.upsertFolder({
        account_id: acct.id,
        external_id: 'gd-other',
        name: 'Home',
      });

      const mk = (ext: string, folderId: string, t: number) =>
        store.upsertItem({
          account_id: acct.id,
          source: 'docs-b',
          part: 'docs',
          external_id: ext,
          media_kind: 'document',
          message_kind: 'message',
          title: ext,
          authored_at: t,
          saved_at: t,
          folder_ids: [folderId],
        });

      const a = await mk('doc-root', root.id, 1000);
      const b = await mk('doc-child', child.id, 2000);
      const c = await mk('doc-grand', grandchild.id, 3000);
      await mk('doc-other', other.id, 4000);

      const res = await store.listItems(high, {
        filter: { source: 'docs-b', folder: root.id },
        sort: 'newest_authored',
        limit: 10,
      });
      assert.deepEqual(
        res.items.map((it) => it.id),
        [c.item_id, b.item_id, a.item_id],
      );
    },
  );

  storeTest(
    'countItems grouped counts expose truncated flag and paginate cleanly via next_cursor',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'chat-a',
        external_account_id: 'main',
        display_name: 'Chat Main',
      });
      const convs = await Promise.all(
        ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((title, i) =>
          store.upsertConversation({
            account_id: acct.id,
            external_id: `chat-${i}`,
            kind: 'group',
            title,
          }),
        ),
      );
      // Give distinct counts: Alpha=5, Beta=4, Gamma=3, Delta=2, Epsilon=1
      let seq = 0;
      for (let ci = 0; ci < convs.length; ci += 1) {
        const copies = convs.length - ci;
        for (let k = 0; k < copies; k += 1) {
          seq += 1;
          await store.upsertItem({
            account_id: acct.id,
            source: 'chat-a',
            part: 'messages',
            external_id: `m-${seq}`,
            conversation_id: convs[ci]!.id,
            media_kind: 'text',
            message_kind: 'message',
            authored_at: 10_000 + seq,
            saved_at: 10_000 + seq,
          });
        }
      }

      const p1 = await store.countItems(high, { source: 'chat-a' }, 'chat', { limit: 2 });
      assert.equal(p1.exact_count, 15);
      assert.equal(p1.truncated, true);
      assert.ok(p1.next_cursor);
      assert.deepEqual(
        p1.buckets.map((b) => [b.label, b.count]),
        [
          ['Alpha', 5],
          ['Beta', 4],
        ],
      );

      const p2 = await store.countItems(high, { source: 'chat-a' }, 'chat', {
        limit: 2,
        cursor: p1.next_cursor!,
      });
      assert.equal(p2.truncated, true);
      assert.ok(p2.next_cursor);
      assert.deepEqual(
        p2.buckets.map((b) => [b.label, b.count]),
        [
          ['Gamma', 3],
          ['Delta', 2],
        ],
      );

      const p3 = await store.countItems(high, { source: 'chat-a' }, 'chat', {
        limit: 2,
        cursor: p2.next_cursor!,
      });
      assert.equal(p3.truncated, false);
      assert.equal(p3.next_cursor, null);
      assert.deepEqual(
        p3.buckets.map((b) => [b.label, b.count]),
        [['Epsilon', 1]],
      );
    },
  );
});
