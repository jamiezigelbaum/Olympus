import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store, UpsertItemInput } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { createPrivateReadScope, LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

const FOLDER_NAME = 'Garden plans';
const FOLDER_EXTERNAL_ID = 'garden-plans';
const SAVED_AT = Date.UTC(2026, 6, 10);
const SMALL_BATCH_LIMIT = 3;

function itemInput(accountId: string, externalId: string): UpsertItemInput {
  return {
    account_id: accountId,
    source: 'synthetic-source',
    part: 'default',
    external_id: externalId,
    media_kind: 'text',
    body_text: 'Synthetic garden note',
    body_hash: 'garden-note-hash',
    saved_at: SAVED_AT,
    extract_status: 'ready',
  };
}

function membershipPage(
  accountId: string,
  listing: string,
  itemExternalIds: readonly string[],
  last = true,
) {
  return {
    account_id: accountId,
    folder_external_id: FOLDER_EXTERNAL_ID,
    part: 'default',
    item_external_ids: itemExternalIds,
    listing,
    last,
  };
}

const scope = createPrivateReadScope('conformance-a38');

async function expectMembers(store: Store, ...itemIds: string[]): Promise<void> {
  const { items } = await store.listItems(scope, {
    filter: { folder: FOLDER_NAME },
    limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
  });
  expect(items.map((item) => item.id).sort()).toEqual(itemIds.sort());
}

type Fixture = {
  store: Store;
  accountId: string;
  folderId: string;
};

export function registerStoreA38Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount } = helpers;

  async function withFolder(run: (fixture: Fixture) => Promise<void>): Promise<void> {
    await withTempDir('olympus-store-a38-', async (dir) => {
      const options = makeOptions();
      const store = await makeStore(dir, {
        ...options,
        limits: Object.freeze({ ...options.limits, PUSH_BATCH_MAX_ITEMS: SMALL_BATCH_LIMIT }),
      });
      try {
        const accountId = await seedAccount(store);
        const folder = await store.upsertFolder({
          account_id: accountId,
          external_id: FOLDER_EXTERNAL_ID,
          grouping_kind: 'folder',
          name: FOLDER_NAME,
        });
        await run({ store, accountId, folderId: folder.id });
      } finally {
        await store.close();
      }
    });
  }

  test('A38: membership counts held and missing items without creating items', async () => {
    await withFolder(async ({ store, accountId }) => {
      const a = await store.upsertItem(itemInput(accountId, 'a'));
      const b = await store.upsertItem(itemInput(accountId, 'b'));
      const query = { filter: { account_id: accountId }, limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      await expectMembers(store);

      const result = await store.applyFolderMembers(
        membershipPage(accountId, 'first', ['a', 'missing', 'b']),
      );

      expect(result).toEqual({ stamped: 2, skipped: 1, removed: 0 });
      await expectMembers(store, a.item_id, b.item_id);
      const { items } = await store.listItems(scope, query);
      expect(items.map((item) => item.id).sort()).toEqual([a.item_id, b.item_id].sort());
    });
  });

  test('A38: the last page keeps earlier pages in its listing and removes omitted members', async () => {
    await withFolder(async ({ store, accountId }) => {
      const a = await store.upsertItem(itemInput(accountId, 'a'));
      const b = await store.upsertItem(itemInput(accountId, 'b'));
      const c = await store.upsertItem(itemInput(accountId, 'c'));

      expect(
        await store.applyFolderMembers(membershipPage(accountId, 'first', ['a'], false)),
      ).toEqual({ stamped: 1, skipped: 0, removed: 0 });
      await expectMembers(store, a.item_id);
      expect(
        await store.applyFolderMembers(membershipPage(accountId, 'first', ['b', 'c'])),
      ).toEqual({ stamped: 2, skipped: 0, removed: 0 });
      await expectMembers(store, a.item_id, b.item_id, c.item_id);

      expect(
        await store.applyFolderMembers(membershipPage(accountId, 'second', ['a'], false)),
      ).toEqual({ stamped: 1, skipped: 0, removed: 0 });
      await expectMembers(store, a.item_id, b.item_id, c.item_id);
      expect(await store.applyFolderMembers(membershipPage(accountId, 'second', ['b']))).toEqual({
        stamped: 1,
        skipped: 0,
        removed: 1,
      });
      await expectMembers(store, a.item_id, b.item_id);
      expect((await store.getItem(scope, c.item_id))?.id).toBe(c.item_id);
    });
  });

  test('A38: an unfinished pass adds members without removing any', async () => {
    await withFolder(async ({ store, accountId }) => {
      const a = await store.upsertItem(itemInput(accountId, 'a'));
      const b = await store.upsertItem(itemInput(accountId, 'b'));
      const c = await store.upsertItem(itemInput(accountId, 'c'));
      await store.applyFolderMembers(membershipPage(accountId, 'first', ['a', 'b']));
      await expectMembers(store, a.item_id, b.item_id);

      const result = await store.applyFolderMembers(
        membershipPage(accountId, 'unfinished', ['a', 'c'], false),
      );

      expect(result).toEqual({ stamped: 2, skipped: 0, removed: 0 });
      await expectMembers(store, a.item_id, b.item_id, c.item_id);
    });
  });

  test('A38: a missing folder or one id over the batch limit is refused atomically', async () => {
    await withFolder(async ({ store, accountId }) => {
      const member = await store.upsertItem(itemInput(accountId, 'member'));
      await store.upsertItem(itemInput(accountId, 'outsider'));
      await store.applyFolderMembers(membershipPage(accountId, 'seed', ['member']));
      await expectMembers(store, member.item_id);

      const badPages = [
        { ...membershipPage(accountId, 'invalid', ['outsider']), folder_external_id: 'missing' },
        membershipPage(accountId, 'invalid', ['member', 'outsider', 'missing-a', 'missing-b']),
      ];
      const query = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };
      const beforeFolders = await store.listFolders(scope, query);
      const beforeItems = await store.listItems(scope, query);
      for (const page of badPages) {
        const error = await store.applyFolderMembers(page).catch((error: unknown) => error);
        expect(error instanceof RangeError).toBe(true);
        expect(await store.listFolders(scope, query)).toEqual(beforeFolders);
        expect(await store.listItems(scope, query)).toEqual(beforeItems);
        await expectMembers(store, member.item_id);
      }

      // Reusing the seed listing exposes a stamp changed by a refused write.
      expect(await store.applyFolderMembers(membershipPage(accountId, 'seed', []))).toEqual({
        stamped: 0,
        skipped: 0,
        removed: 0,
      });
      await expectMembers(store, member.item_id);
    });
  });

  test('A38: an account cannot apply membership to another account’s folder', async () => {
    await withFolder(async ({ store, accountId }) => {
      const other = await store.upsertAccount({
        source: 'synthetic-source',
        part: 'default',
        external_account_id: 'acct-other',
        display_name: 'Other Synthetic Account',
      });
      const member = await store.upsertItem(itemInput(accountId, 'member'));
      await store.upsertItem(itemInput(other.id, 'member'));
      await store.applyFolderMembers(membershipPage(accountId, 'seed', ['member']));

      await expect(
        store.applyFolderMembers(membershipPage(other.id, 'foreign', ['member'])),
      ).rejects.toThrow();
      await expectMembers(store, member.item_id);
    });
  });

  test('A38: a folder rule follows members as they join and leave', async () => {
    await withFolder(async ({ store, accountId, folderId }) => {
      await store.upsertOwnerRule({
        target_kind: 'folder',
        target_id: folderId,
        rule_kind: 'tier',
        tier: LEVEL_PRIVATE,
        source_origin: 'dashboard',
      });
      const a = await store.upsertItem(itemInput(accountId, 'a'));
      const b = await store.upsertItem(itemInput(accountId, 'b'));
      expect(a.tier).toBe(LEVEL_SECURE);
      expect(b.tier).toBe(LEVEL_SECURE);

      await store.applyFolderMembers(membershipPage(accountId, 'first', ['a', 'b']));
      for (const id of [a.item_id, b.item_id]) {
        const item = await store.getItem(scope, id);
        expect(item?.tier).toBe(LEVEL_PRIVATE);
        expect(item?.tier_source).toBe('owner_rule');
      }

      const result = await store.applyFolderMembers(membershipPage(accountId, 'second', ['b']));
      expect(result.removed).toBe(1);
      const removed = await store.getItem(scope, a.item_id);
      expect(removed?.tier).toBe(LEVEL_SECURE);
      expect(removed?.tier_source).toBe('pending');
      const kept = await store.getItem(scope, b.item_id);
      expect(kept?.tier).toBe(LEVEL_PRIVATE);
      expect(kept?.tier_source).toBe('owner_rule');
    });
  });

  test('A38: an item write preserves omitted folders and clears an explicit empty list', async () => {
    await withFolder(async ({ store, accountId }) => {
      const input = itemInput(accountId, 'member');
      const item = await store.upsertItem(input);
      await store.applyFolderMembers(membershipPage(accountId, 'seed', ['member']));
      await expectMembers(store, item.item_id);

      await store.upsertItem({ ...input, title: 'Updated garden note' });
      await expectMembers(store, item.item_id);

      await store.upsertItem({ ...input, folder_ids: [] });
      await expectMembers(store);
    });
  });

  test('A38: an estimated save date is set on creation and preserves an existing save date', async () => {
    await withFolder(async ({ store, accountId }) => {
      const input = itemInput(accountId, 'dated');
      const existing = await store.upsertItem(input);
      const estimatedAt = Date.UTC(2026, 6, 1);
      const estimate = { saved_at: estimatedAt, saved_at_estimated: true };

      const updated = await store.upsertItem({ ...input, ...estimate });
      expect(updated.item_id).toBe(existing.item_id);
      expect(updated.saved_at).toBe(SAVED_AT);
      expect((await store.getItem(scope, existing.item_id))?.saved_at).toBe(SAVED_AT);

      const created = await store.upsertItem({ ...input, ...estimate, external_id: 'new-dated' });
      expect(created.created).toBe(true);
      const stored = await store.getItem(scope, created.item_id);
      expect(stored?.saved_at).toBe(estimatedAt);
      expect(stored?.saved_at_estimated).toBe(true);
    });
  });
}
