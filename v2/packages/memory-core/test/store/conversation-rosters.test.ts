// First-class conversation participant rosters: upsert, prune on complete roster, merge on joinPeople/joinConversation, Secret privacy walls.

import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/index.ts';
import type { ModelRouter } from '../../src/contracts/model-provider.ts';
import { executeRead } from '../../src/verbs/read.ts';
import { openStore } from '../../src/store/index.ts';
import { commitNormalizedBatch } from '../../src/connectors/ingest.ts';
import { createScriptedSecretScreen } from '../fixtures/secret-screen.ts';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';

describe('conversation_participants rosters', () => {
  test('persists live rosters, preserves them across observed syncs, prunes departures, merges people, and respects Secret rules', async () => {
    await withTempDir('olympus-conv-rosters-', async (dir) => {
      const store = await openStore(dir, {
        secretScreen: createScriptedSecretScreen(),
        limits: DEFAULT_LIMITS,
      });
      try {
        const scope = createPrivateReadScope('roster-test');

        const account = await store.upsertAccount({
          source: 'sample-chat',
          part: 'messages',
          external_account_id: 'acct-1',
          display_name: 'Sample Chat',
        });

        // 1. Ingest a complete live roster with 3 members (including a silent member with zero messages)
        await commitNormalizedBatch(
          {
            conversations: [
              {
                external_id: 'chat-100',
                kind: 'group',
                title: 'Founders Group',
                roster_complete: true,
                roster_synced_at: 1_700_000_000_000,
                participants: [
                  {
                    kind: 'provider_id',
                    value_norm: '101',
                    display_name: 'Alice Admin',
                    name_source: 'profile',
                    role: 'admin',
                    joined_at: 1_650_000_000_000,
                  },
                  {
                    kind: 'provider_id',
                    value_norm: '102',
                    display_name: 'Bob Active',
                    name_source: 'profile',
                    role: 'member',
                    joined_at: 1_680_000_000_000,
                  },
                  {
                    kind: 'provider_id',
                    value_norm: '103',
                    display_name: 'Cara Silent',
                    name_source: 'profile',
                    role: 'member',
                    joined_at: 1_699_000_000_000,
                  },
                ],
              },
            ],
            items: [],
            done: true,
          },
          {
            store,
            limits: DEFAULT_LIMITS,
            source: 'sample-chat',
            defaultPart: 'messages',
            accountId: account.id,
            mode: 'connector',
          },
        );

        // Single conversation lookup automatically includes participants
        const listAll = await store.listConversations(scope, { limit: 10 });
        expect(listAll.conversations).toHaveLength(1);
        const convId = listAll.conversations[0]!.conversation_id;
        expect(listAll.conversations[0]!.participant_count).toBe(3);
        expect(listAll.conversations[0]!.roster_complete).toBe(true);
        expect(listAll.conversations[0]!.roster_synced_at).toBe(1_700_000_000_000);
        expect(listAll.conversations[0]!.participants).toBeUndefined();

        const single = await store.listConversations(scope, {
          filter: { conversation_id: convId },
          limit: 10,
        });
        expect(
          single.conversations[0]!.participants?.map((p) => [
            p.display_name,
            p.role,
            p.source,
            p.joined_at,
          ]),
        ).toEqual([
          ['Alice Admin', 'admin', 'roster', 1_650_000_000_000],
          ['Bob Active', 'member', 'roster', 1_680_000_000_000],
          ['Cara Silent', 'member', 'roster', 1_699_000_000_000],
        ]);

        // Paginated listParticipants returns pages cleanly with cursor and joined_at
        const page1 = await store.listParticipants!(scope, {
          filter: { conversation_id: convId },
          limit: 2,
        });
        expect(page1.participants.map((p) => p.display_name)).toEqual([
          'Alice Admin',
          'Bob Active',
        ]);
        expect(page1.roster_complete).toBe(true);
        expect(page1.next_cursor).not.toBeNull();
        const page2 = await store.listParticipants!(scope, {
          filter: { conversation_id: convId },
          limit: 2,
          cursor: page1.next_cursor!,
        });
        expect(page2.participants.map((p) => [p.display_name, p.joined_at])).toEqual([
          ['Cara Silent', 1_699_000_000_000],
        ]);
        expect(page2.next_cursor).toBeNull();

        // 2. Subsequent regular message sync with only observed sender must NOT overwrite roster_complete or demote roles
        await commitNormalizedBatch(
          {
            conversations: [
              {
                external_id: 'chat-100',
                kind: 'group',
                title: 'Founders Group',
                participants: [
                  {
                    kind: 'provider_id',
                    value_norm: '101',
                    display_name: 'Alice Admin',
                    name_source: 'profile',
                  },
                ],
              },
            ],
            items: [
              {
                part: 'messages',
                external_id: 'msg-1',
                conversation_external_id: 'chat-100',
                media_kind: 'text',
                message_kind: 'message',
                body_text: 'Hello everyone',
                authored_at: 1_700_000_010_000,
                saved_at: 1_700_000_010_000,
                status: 'live',
                sender: {
                  is_from_me: false,
                  identities: [
                    {
                      kind: 'provider_id',
                      value_norm: '101',
                      display_name: 'Alice Admin',
                      name_source: 'profile',
                    },
                  ],
                },
              },
            ],
            done: true,
          },
          {
            store,
            limits: DEFAULT_LIMITS,
            source: 'sample-chat',
            defaultPart: 'messages',
            accountId: account.id,
            mode: 'connector',
          },
        );

        const afterObserved = await store.listConversations(scope, {
          filter: { conversation_id: convId },
          limit: 10,
        });
        expect(afterObserved.conversations[0]!.roster_complete).toBe(true);
        expect(afterObserved.conversations[0]!.participants).toHaveLength(3);
        expect(afterObserved.conversations[0]!.participants![0]!.role).toBe('admin');
        expect(afterObserved.conversations[0]!.participants![0]!.source).toBe('roster');

        // 3. New complete roster removes a departed member (Bob leaves)
        await commitNormalizedBatch(
          {
            conversations: [
              {
                external_id: 'chat-100',
                kind: 'group',
                title: 'Founders Group',
                roster_complete: true,
                roster_synced_at: 1_700_000_020_000,
                participants: [
                  {
                    kind: 'provider_id',
                    value_norm: '101',
                    display_name: 'Alice Admin',
                    name_source: 'profile',
                    role: 'owner',
                  },
                  {
                    kind: 'provider_id',
                    value_norm: '103',
                    display_name: 'Cara Silent',
                    name_source: 'profile',
                    role: 'member',
                  },
                ],
              },
            ],
            items: [],
            done: true,
          },
          {
            store,
            limits: DEFAULT_LIMITS,
            source: 'sample-chat',
            defaultPart: 'messages',
            accountId: account.id,
            mode: 'connector',
          },
        );

        const afterPrune = await store.listConversations(scope, {
          include_participants: true,
          limit: 10,
        });
        expect(
          afterPrune.conversations[0]!.participants?.map((p) => [p.display_name, p.role]),
        ).toEqual([
          ['Alice Admin', 'owner'],
          ['Cara Silent', 'member'],
        ]);

        // 4. Secret rule on a person hides them from participant_count and participants
        const caraId = afterPrune.conversations[0]!.participants![1]!.person_id;
        await store.upsertOwnerRule({
          target_kind: 'person',
          target_id: caraId,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });
        const afterSecretPerson = await store.listConversations(scope, {
          filter: { conversation_id: convId },
          limit: 10,
        });
        expect(afterSecretPerson.conversations[0]!.participant_count).toBe(1);
        expect(
          afterSecretPerson.conversations[0]!.participants?.map((p) => p.display_name),
        ).toEqual(['Alice Admin']);

        // 5. Secret rule on conversation hides roster completely
        const elevated = createElevatedReadScope({
          callerId: 'test',
          reason: 'test',
          maxLevel: LEVEL_PRIVATE,
        });
        await store.upsertOwnerRule({
          target_kind: 'conversation',
          target_id: convId,
          rule_kind: 'tier',
          tier: LEVEL_SECRET,
          source_origin: 'dashboard',
        });
        const afterSecretConv = await store.listConversations(elevated, {
          filter: { conversation_id: convId },
          limit: 10,
        });
        expect(afterSecretConv.conversations[0]!.participant_count).toBeUndefined();
        expect(afterSecretConv.conversations[0]!.participants).toBeUndefined();
        expect(afterSecretConv.conversations[0]!.roster_complete).toBeUndefined();

        // 6. Ordinal normalization in conversation_query ("Happy Fifth" <-> "Happy 5th") + top_level_only counts
        await commitNormalizedBatch(
          {
            conversations: [
              {
                external_id: 'chat-5th',
                kind: 'group',
                title: 'Happy 5th(!) Friends',
              },
            ],
            items: [
              {
                part: 'messages',
                external_id: 'root-text',
                conversation_external_id: 'chat-5th',
                media_kind: 'text',
                message_kind: 'message',
                body_text: 'Text only post',
                authored_at: 1_700_000_100_000,
                saved_at: 1_700_000_100_000,
                status: 'live',
              },
              {
                part: 'messages',
                external_id: 'root-with-media',
                conversation_external_id: 'chat-5th',
                media_kind: 'text',
                message_kind: 'message',
                body_text: 'Post with two photos',
                authored_at: 1_700_000_110_000,
                saved_at: 1_700_000_110_000,
                status: 'live',
              },
              {
                part: 'messages',
                external_id: 'child-photo-1',
                parent_external_id: 'root-with-media',
                conversation_external_id: 'chat-5th',
                media_kind: 'image',
                message_kind: 'message',
                body_text: 'photo 1',
                authored_at: 1_700_000_110_000,
                saved_at: 1_700_000_110_000,
                status: 'live',
              },
              {
                part: 'messages',
                external_id: 'child-photo-2',
                parent_external_id: 'root-with-media',
                conversation_external_id: 'chat-5th',
                media_kind: 'image',
                message_kind: 'message',
                body_text: 'photo 2',
                authored_at: 1_700_000_110_000,
                saved_at: 1_700_000_110_000,
                status: 'live',
              },
            ],
            done: true,
          },
          {
            store,
            limits: DEFAULT_LIMITS,
            source: 'sample-chat',
            defaultPart: 'messages',
            accountId: account.id,
            mode: 'connector',
          },
        );
        const fifthMatch = await store.listConversations(scope, {
          filter: { conversation_query: 'Happy Fifth' },
          limit: 10,
        });
        expect(fifthMatch.conversations.map((c) => c.title)).toEqual(['Happy 5th(!) Friends']);
        const fifthId = fifthMatch.conversations[0]!.conversation_id;
        const allRowsCount = await store.countItems(scope, { conversation_id: fifthId });
        expect(allRowsCount.exact_count).toBe(4);
        const topLevelCount = await store.countItems(scope, {
          conversation_id: fifthId,
          top_level_only: true,
        });
        expect(topLevelCount.exact_count).toBe(2);

        // 7. executeRead reports page_capped_reason when stopped early by response size budget
        const budgetCappedRead = await executeRead(
          scope,
          {
            last_n: 10,
            order: 'oldest_first',
          },
          {
            kind: 'filter',
            filter: { conversation_id: fifthId, top_level_only: true },
          },
          {
            store,
            models: {} as ModelRouter,
            limits: { ...DEFAULT_LIMITS, TOOL_RESULT_VERBATIM_MAX_CHARS: 1000 },
          },
        );
        expect(budgetCappedRead.messages?.length).toBe(1);
        expect(budgetCappedRead.next_cursor).toBeTruthy();
        expect(budgetCappedRead.page_capped_reason).toBe('response_size_budget');
      } finally {
        await store.close();
      }
    });
  });
});
