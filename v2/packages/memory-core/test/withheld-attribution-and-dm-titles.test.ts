import { describe, expect } from '../../../testkit.ts';
import type { ModelRouter } from '../src/contracts/model-provider.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '../src/types.ts';
import { createVerbs } from '../src/verbs/index.ts';
import { high, low, storeTest } from './store/stepback-fixtures.ts';

function stubModels(): ModelRouter {
  return {
    getActiveModel: () => null,
    listJobAssignments: () => [],
    async run() {
      throw new Error('not used');
    },
  };
}

describe('Withheld attribution and DM conversation title resolution', () => {
  storeTest(
    'list, search, and read expose tier_source and withheld_by_source across pending, owner_rule, and judge',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'sample-chat',
        external_account_id: 'wa-1',
        display_name: 'Sample Chat',
      });
      const conv = await store.upsertConversation({
        account_id: acct.id,
        external_id: '120363000001@g.us',
        kind: 'group',
        title: 'Product Sync',
      });
      const alicePerson = await store.upsertPerson({
        display_name: 'Alice',
      });
      const aliceIdentity = await store.upsertIdentity({
        person_id: alicePerson.id,
        source: 'sample-chat',
        kind: 'phone',
        value_norm: '+15550001111',
        display_name: 'Alice',
        name_source: 'contact',
        link_reason: 'self',
      });
      await store.upsertOwnerRule({
        rule_kind: 'tier',
        target_kind: 'person',
        target_id: alicePerson.id,
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
      });

      const base = 1_700_000_000_000;
      // 1. Pending sort item (fail-closed at LEVEL_SECURE with tier_source = 'pending')
      const pendingItem = await store.upsertItem({
        account_id: acct.id,
        source: 'sample-chat',
        part: 'messages',
        external_id: 'm-pending',
        conversation_id: conv.id,
        media_kind: 'text',
        message_kind: 'message',
        title: 'Weekly update',
        body_text: 'weekly launch checklist pending',
        body_hash: 'h-pending',
        authored_at: base + 1,
        saved_at: base + 1,
      });
      // 2. Owner-rule withheld item (from Alice, who has a Confidential person rule)
      const ruleItem = await store.upsertItem({
        account_id: acct.id,
        source: 'sample-chat',
        part: 'messages',
        external_id: 'm-rule',
        conversation_id: conv.id,
        sender_identity_id: aliceIdentity.id,
        media_kind: 'text',
        message_kind: 'message',
        title: 'Weekly update from Alice',
        body_text: 'weekly launch checklist from alice',
        body_hash: 'h-rule',
        authored_at: base + 2,
        saved_at: base + 2,
      });
      // 3. Judge-decided Confidential item
      const judgedItem = await store.upsertItem({
        account_id: acct.id,
        source: 'sample-chat',
        part: 'messages',
        external_id: 'm-judge',
        conversation_id: conv.id,
        media_kind: 'text',
        message_kind: 'message',
        title: 'Weekly medical note',
        body_text: 'weekly launch checklist judged confidential',
        body_hash: 'h-judge',
        authored_at: base + 3,
        saved_at: base + 3,
      });
      await store.recordJudgeVerdict({
        item_id: judgedItem.item_id,
        judged_hash: 'h-judge',
        level: LEVEL_SECURE,
        model: 'local-test',
        judge_version: '1',
        judged_at: base + 10,
      });
      // 4. Internal item (visible)
      const internalItem = await store.upsertItem({
        account_id: acct.id,
        source: 'sample-chat',
        part: 'messages',
        external_id: 'm-internal',
        conversation_id: conv.id,
        media_kind: 'text',
        message_kind: 'message',
        title: 'Weekly public note',
        body_text: 'weekly launch checklist public',
        body_hash: 'h-internal',
        authored_at: base + 4,
        saved_at: base + 4,
      });
      await store.recordJudgeVerdict({
        item_id: internalItem.item_id,
        judged_hash: 'h-internal',
        level: LEVEL_PRIVATE,
        model: 'local-test',
        judge_version: '1',
        judged_at: base + 10,
      });

      const verbs = createVerbs({ store, models: stubModels(), limits: DEFAULT_LIMITS });
      const lowScope = low;

      const listRes = await verbs.list(lowScope, {
        kind: 'items',
        source: 'sample-chat',
        limit: 10,
      });
      expect(listRes.status).toBe('done');
      if (listRes.status === 'done') {
        expect(listRes.withheld_by_source).toEqual({
          pending: 1,
          owner_rule: 1,
          judge: 1,
        });
      }

      const searchRes = await verbs.search(lowScope, { query: 'weekly', limit: 10 });
      expect(searchRes.status).toBe('done');
      if (searchRes.status === 'done') {
        const byId = new Map(searchRes.hits.map((h) => [h.item_id, h]));
        expect(byId.get(pendingItem.item_id)?.tier_source).toBe('pending');
        expect(byId.get(ruleItem.item_id)?.tier_source).toBe('owner_rule');
        expect(byId.get(judgedItem.item_id)?.tier_source).toBe('judge');
        expect(byId.get(internalItem.item_id)?.tier_source).toBe('judge');
        expect(searchRes.withheld_by_source).toEqual({
          pending: 1,
          owner_rule: 1,
          judge: 1,
        });
      }

      const readIdsRes = await verbs.read(lowScope, {
        item_ids: [pendingItem.item_id, ruleItem.item_id, judgedItem.item_id, internalItem.item_id],
      });
      expect(readIdsRes.status).toBe('done');
      if (readIdsRes.status === 'done') {
        expect(readIdsRes.omitted_secure_count).toBe(3);
        expect(readIdsRes.withheld_by_source).toEqual({
          pending: 1,
          owner_rule: 1,
          judge: 1,
        });
        const byId = new Map(readIdsRes.items.map((i) => [i.item_id, i]));
        expect(byId.get(pendingItem.item_id)?.tier_source).toBe('pending');
        expect(byId.get(ruleItem.item_id)?.tier_source).toBe('owner_rule');
        expect(byId.get(judgedItem.item_id)?.tier_source).toBe('judge');
      }

      const readConvRes = await verbs.read(lowScope, { conversation_id: conv.id, last_n: 10 });
      expect(readConvRes.status).toBe('done');
      if (readConvRes.status === 'done') {
        expect(readConvRes.omitted_secure_count).toBe(3);
        expect(readConvRes.withheld_by_source).toEqual({
          pending: 1,
          owner_rule: 1,
          judge: 1,
        });
        const byId = new Map((readConvRes.messages ?? []).map((m) => [m.item_id, m]));
        expect(byId.get(pendingItem.item_id)?.tier_source).toBe('pending');
        expect(byId.get(ruleItem.item_id)?.tier_source).toBe('owner_rule');
        expect(byId.get(judgedItem.item_id)?.tier_source).toBe('judge');
      }
    },
  );

  storeTest(
    'protects real conversation titles from raw JID/phone overwrites and resolves empty DM titles from non-Secret participants',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'sample-chat',
        external_account_id: 'wa-2',
        display_name: 'Sample Chat',
      });

      // 1. Named chat must NOT be overwritten by a raw phone or JID fallback.
      const named = await store.upsertConversation({
        account_id: acct.id,
        external_id: '15551112222@s.whatsapp.net',
        kind: 'dm',
        title: 'Marcus Aurelius',
      });
      const afterFallback = await store.upsertConversation({
        account_id: acct.id,
        external_id: '15551112222@s.whatsapp.net',
        kind: 'dm',
        title: '+15551112222',
      });
      expect(afterFallback.id).toBe(named.id);
      expect(afterFallback.title).toBe('Marcus Aurelius');

      // 2. Empty/raw-JID DM backfills from a non-owner participant with a real display name.
      const rawDm = await store.upsertConversation({
        account_id: acct.id,
        external_id: '15553334444@s.whatsapp.net',
        kind: 'dm',
        title: '15553334444@s.whatsapp.net',
      });
      const bob = await store.upsertPerson({
        display_name: 'Bob Builder',
      });
      await store.upsertConversationParticipants!({
        conversation_id: rawDm.id,
        source: 'observed',
        participants: [{ person_id: bob.id, role: 'member' }],
      });
      const foundBob = await store.findConversation(acct.id, '15553334444@s.whatsapp.net');
      expect(foundBob?.title).toBe('Bob Builder');

      // 3. Secret person's name must NEVER backfill into a raw DM title.
      const secretDm = await store.upsertConversation({
        account_id: acct.id,
        external_id: '15559990000@s.whatsapp.net',
        kind: 'dm',
        title: '15559990000@s.whatsapp.net',
      });
      const secretPerson = await store.upsertPerson({
        display_name: 'Secret Contact',
      });
      await store.upsertOwnerRule({
        rule_kind: 'tier',
        target_kind: 'person',
        target_id: secretPerson.id,
        tier: LEVEL_SECRET,
        source_origin: 'dashboard',
      });
      await store.upsertConversationParticipants!({
        conversation_id: secretDm.id,
        source: 'observed',
        participants: [{ person_id: secretPerson.id, role: 'member' }],
      });
      const list = await store.listConversations(high, {
        filter: { account_id: acct.id },
        limit: 10,
      });
      const byId = new Map(list.conversations.map((c) => [c.conversation_id, c]));
      expect(byId.get(rawDm.id)?.title).toBe('Bob Builder');
      expect(byId.get(secretDm.id)?.title).toBe('15559990000@s.whatsapp.net');

      // 4. Existing DM stuck with an attachment filename heals during reconcileIngestion
      //    using item sender identity (even without conversation_participants rows).
      const filenameDm = await store.upsertConversation({
        account_id: acct.id,
        external_id: '15557778888@s.whatsapp.net',
        kind: 'dm',
        title: 'PTT-20261223-WA0001.opus',
      });
      const carol = await store.upsertPerson({ display_name: 'Carol Vance' });
      const carolId = await store.upsertIdentity({
        person_id: carol.id,
        source: 'sample-chat',
        kind: 'phone',
        value_norm: '+15557778888',
        display_name: 'Carol Vance',
        name_source: 'contact',
        link_reason: 'self',
      });
      await store.upsertItem({
        account_id: acct.id,
        source: 'sample-chat',
        part: 'messages',
        external_id: 'm-carol-1',
        conversation_id: filenameDm.id,
        sender_identity_id: carolId.id,
        media_kind: 'text',
        message_kind: 'message',
        body_text: 'Hey there',
        body_hash: 'h-carol-1',
        authored_at: 1_700_000_000_000,
        saved_at: 1_700_000_000_000,
      });
      await store.reconcileIngestion!({
        extractor_version: 'test-1',
        now_ms: 1_700_000_001_000,
        sandbox_available: false,
        transcribe_available: false,
        see_available: false,
        force: true,
      });
      const healed = await store.findConversation(acct.id, '15557778888@s.whatsapp.net');
      expect(healed?.title).toBe('Carol Vance');
    },
  );
});
