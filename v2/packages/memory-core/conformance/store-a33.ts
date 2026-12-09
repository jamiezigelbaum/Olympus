import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { createPrivateReadScope } from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

export function registerStoreA33Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount } = helpers;

  test('A33: findConversation resolves canonical ids and aliases within their account', async () => {
    await withTempDir('olympus-store-a33-find-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const otherAccount = await store.upsertAccount({
          source: 'synthetic-source',
          part: 'default',
          external_account_id: 'acct-other',
          display_name: 'Other Synthetic Account',
        });
        const conversation = await store.upsertConversation({
          account_id: accountId,
          external_id: 'primary-chat',
          alias_external_ids: ['alternate-chat'],
          kind: 'dm',
          title: 'Garden notes',
        });

        expect(await store.findConversation(accountId, 'primary-chat')).toEqual(conversation);
        expect(await store.findConversation(accountId, 'alternate-chat')).toEqual(conversation);
        expect(await store.findConversation(otherAccount.id, 'primary-chat')).toBeNull();
        expect(await store.findConversation(otherAccount.id, 'alternate-chat')).toBeNull();
      } finally {
        await store.close();
      }
    });
  });

  test('A33: findConversation returns null for an unknown id without creating a row', async () => {
    await withTempDir('olympus-store-a33-miss-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const scope = createPrivateReadScope('conformance-a33');
        const query = { limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT };

        const before = await store.listConversations(scope, query);
        expect(await store.findConversation(accountId, 'missing-chat')).toBeNull();
        expect(await store.listConversations(scope, query)).toEqual(before);
        expect(await store.findConversation(accountId, 'missing-chat')).toBeNull();
      } finally {
        await store.close();
      }
    });
  });

  test('A33: findConversation resolves the former id of a joined conversation', async () => {
    await withTempDir('olympus-store-a33-join-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const primary = {
          account_id: accountId,
          external_id: 'primary-chat',
          kind: 'dm',
          title: 'Garden notes',
        } as const;
        const stays = await store.upsertConversation(primary);
        const goes = await store.upsertConversation({ ...primary, external_id: 'second-chat' });
        expect(goes.id).not.toBe(stays.id);
        expect(await store.findConversation(accountId, goes.external_id)).toEqual(goes);

        const joined = await store.upsertConversation({
          ...primary,
          alias_external_ids: [goes.external_id],
        });
        expect(joined.id).toBe(stays.id);
        expect(await store.findConversation(accountId, goes.external_id)).toEqual(joined);
      } finally {
        await store.close();
      }
    });
  });

  test('A33: upsertConversation preserves titles on empty and blank writes and accepts a new title', async () => {
    await withTempDir('olympus-store-a33-title-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const conversation = {
          account_id: accountId,
          external_id: 'titled-chat',
          kind: 'dm',
          title: 'Garden notes',
        } as const;
        await store.upsertConversation(conversation);

        for (const title of ['', '   ']) {
          const updated = await store.upsertConversation({ ...conversation, title });
          expect(updated.title).toBe(conversation.title);
          const stored = await store.findConversation(accountId, conversation.external_id);
          expect(stored?.title).toBe(conversation.title);
        }

        const title = 'Spring planting';
        const updated = await store.upsertConversation({ ...conversation, title });
        expect(updated.title).toBe(title);
        const stored = await store.findConversation(accountId, conversation.external_id);
        expect(stored?.title).toBe(title);
      } finally {
        await store.close();
      }
    });
  });
}
