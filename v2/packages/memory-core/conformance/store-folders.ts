// Filtered folder listing and names-only folder conformance cases for Store (L0 Amendment 14).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

export function registerStoreFoldersConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A14: listFolders and countItems(folder) with a filter return only folders directly' +
      ' holding matching items, with the matching count (never the parent)',
    async () => {
      await withTempDir('olympus-store-a14-folders-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const scope = createPrivateReadScope('conformance-a14-folders');

          const parentFolder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-media-root',
            grouping_kind: 'folder',
            name: 'Media',
            path: '/Media',
          });
          const childFolder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-media-clips',
            grouping_kind: 'folder',
            name: 'Clips',
            parent_folder_id: parentFolder.id,
            path: '/Media/Clips',
          });

          const kinds = ['video', 'video', 'document', 'document', 'text'] as const;
          for (let i = 0; i < kinds.length; i += 1) {
            const kind = kinds[i]!;
            const hash = `hash-a14-item-${i}`;
            const res = await store.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `a14-item-${i}`,
              media_kind: kind,
              title: `Clip Item ${i}`,
              body_text: `Synthetic description ${i}`,
              body_hash: hash,
              saved_at: Date.UTC(2026, 6, 1 + i),
              extract_status: 'ready',
              folder_ids: [childFolder.id],
            });
            await settlePrivateViaJudge(store, res.item_id, hash);
          }

          const foldersRes = await store.listFolders(scope, {
            filter: { media_kind: 'video' },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          const childCard = foldersRes.folders.find((f) => f.folder_id === childFolder.id);
          expect(childCard).toBeDefined();
          expect(childCard?.item_count).toBe(2);
          expect(foldersRes.folders.some((f) => f.folder_id === parentFolder.id)).toBe(false);

          const counted = await store.countItems(scope, { media_kind: 'video' }, 'folder');
          expect(counted.exact_count).toBe(2);
          const childBucket = counted.buckets.find(
            (b) => b.key === childFolder.id || b.label === childFolder.name,
          );
          expect(childBucket).toBeDefined();
          expect(childBucket?.count).toBe(2);
          expect(
            counted.buckets.some((b) => b.key === parentFolder.id || b.label === parentFolder.name),
          ).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A14: a names_only folder file is found by title word and folder name, has no body text,' +
      ' and is never chunked or queued for extract/embed',
    async () => {
      await withTempDir('olympus-store-a14-names-only-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privateScope = createPrivateReadScope('conformance-a14-names-only');
          const elevatedScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a14-names-only-elevated',
            reason: 'verify names_only item has no chunks',
          });

          const namesOnlyFolder = await store.upsertFolder({
            account_id: accountId,
            external_id: 'fld-cold-archive',
            grouping_kind: 'folder',
            name: 'Cold Archive',
            path: '/Cold Archive',
            sync_mode: 'names_only',
          });
          await store.upsertOwnerRule({
            target_kind: 'folder',
            target_id: namesOnlyFolder.id,
            rule_kind: 'tier',
            tier: LEVEL_PRIVATE,
            source_origin: 'dashboard',
          });

          const file = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'names-only-file-1',
            media_kind: 'video',
            title: 'Keynote_Zephyr_2026.mov',
            body_text: null,
            body_hash: null,
            authored_at: Date.UTC(2026, 6, 10),
            saved_at: Date.UTC(2026, 6, 10),
            extract_status: 'skipped',
            folder_ids: [namesOnlyFolder.id],
          });

          // Found via listItems filtered by folder name, with no text.
          const byFolder = await store.listItems(privateScope, {
            filter: { folder: 'Cold Archive' },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          const listed = byFolder.items.find((i) => i.id === file.item_id);
          expect(listed).toBeDefined();
          expect(listed?.body_text).toBeNull();
          expect(listed?.folder_names).toContain('Cold Archive');

          // Found by a word of its title and by its folder's name via searchNames.
          const byTitleWord = await store.searchNames(
            privateScope,
            'Zephyr',
            DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          );
          expect(byTitleWord.some((c) => c.kind === 'item' && c.id === file.item_id)).toBe(true);

          const byFolderName = await store.searchNames(
            privateScope,
            'Cold Archive',
            DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          );
          expect(byFolderName.some((c) => c.kind === 'folder' && c.id === namesOnlyFolder.id)).toBe(
            true,
          );

          // Never chunked and never queued for extract or embed.
          const chunks = await store.getChunksForItem(elevatedScope, file.item_id, {
            limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
          });
          expect(chunks).toHaveLength(0);

          const nowMs = Date.UTC(2026, 6, 11);
          const pendingExtract = await store.nextPendingWork('extract', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: nowMs,
          });
          expect(pendingExtract.some((w) => w.item_id === file.item_id)).toBe(false);

          await store.setActiveIndexVersion('v1');
          const pendingEmbed = await store.nextPendingWork('embed', {
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
            now_ms: nowMs,
          });
          expect(pendingEmbed.some((w) => w.item_id === file.item_id)).toBe(false);
        } finally {
          await store.close();
        }
      });
    },
  );

  test('A15: searchNames respects optional kinds filter and returns all matching kinds when omitted', async () => {
    await withTempDir('olympus-store-a15-search-names-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const scope = createPrivateReadScope('conformance-a15-search-names');

        const folder = await store.upsertFolder({
          account_id: accountId,
          external_id: 'fld-atlas',
          grouping_kind: 'folder',
          name: 'Atlas',
          path: '/Atlas',
        });
        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'conv-atlas',
          kind: 'group',
          title: 'Atlas',
        });
        const person = await store.upsertPerson({
          display_name: 'Atlas',
          is_exchanged: true,
        });
        const item = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'item-atlas',
          media_kind: 'text',
          title: 'Atlas Notes',
          body_text: 'Synthetic note',
          body_hash: 'hash-atlas',
          saved_at: Date.UTC(2026, 6, 12),
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, item.item_id, 'hash-atlas');

        const foldersOnly = await store.searchNames(
          scope,
          'Atlas',
          DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          ['folder'],
        );
        expect(foldersOnly.length).toBeGreaterThanOrEqual(1);
        expect(foldersOnly.every((c) => c.kind === 'folder')).toBe(true);
        expect(foldersOnly.some((c) => c.id === folder.id)).toBe(true);

        const peopleAndItems = await store.searchNames(
          scope,
          'Atlas',
          DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          ['person', 'item'],
        );
        expect(peopleAndItems.every((c) => c.kind === 'person' || c.kind === 'item')).toBe(true);
        expect(peopleAndItems.some((c) => c.kind === 'person' && c.id === person.id)).toBe(true);
        expect(peopleAndItems.some((c) => c.kind === 'item' && c.id === item.item_id)).toBe(true);
        expect(peopleAndItems.some((c) => c.kind === 'conversation')).toBe(false);
        expect(peopleAndItems.some((c) => c.kind === 'folder')).toBe(false);

        const allKinds = await store.searchNames(scope, 'Atlas', DEFAULT_LIMITS.LIST_DEFAULT_LIMIT);
        expect(allKinds.some((c) => c.kind === 'folder' && c.id === folder.id)).toBe(true);
        expect(allKinds.some((c) => c.kind === 'conversation' && c.id === conv.id)).toBe(true);
        expect(allKinds.some((c) => c.kind === 'person' && c.id === person.id)).toBe(true);
        expect(allKinds.some((c) => c.kind === 'item' && c.id === item.item_id)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });
}
