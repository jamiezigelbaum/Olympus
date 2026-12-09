// Conversation alias and join conformance cases for Store (L0 Amendment 18, commit 1).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../src/types.ts';
import { makeEmbeddedChunk } from './store-isolation.ts';
import type { StoreCoreHelpers } from './store.ts';
import { allOwnerRules } from './owner-rules-pages.ts';

export function registerStoreAliasesConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test('A18/1: alias stated before either has items resolves alias-addressed writes into one conversation', async () => {
    await withTempDir('olympus-store-a18-alias-1-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-1');
        const ts = Date.UTC(2026, 11, 9, 1, 0);

        const primary = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-primary-1',
          alias_external_ids: ['chat-alias-1'],
          kind: 'dm',
          title: 'Primary DM',
        });

        const viaAlias = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-alias-1',
          kind: 'dm',
          title: 'Alias Title Ignored',
          last_item_at: ts,
        });
        expect(viaAlias.id).toBe(primary.id);
        expect(viaAlias.external_id).toBe('chat-primary-1');

        const written = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'msg-a18-1',
          conversation_id: viaAlias.id,
          media_kind: 'text',
          body_text: 'Message addressed through alias',
          body_hash: 'h-a18-1',
          authored_at: ts,
          saved_at: ts,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, written.item_id, 'h-a18-1');

        const listed = await store.listConversations(privateScope, {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(listed.conversations).toHaveLength(1);
        expect(listed.conversations[0]?.conversation_id).toBe(primary.id);

        const window = await store.getConversationWindow(privateScope, primary.id, 10);
        expect(window.map((i) => i.id)).toEqual([written.item_id]);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/2: joining two conversations with items holds all items in time order and unlist the joined one', async () => {
    await withTempDir('olympus-store-a18-alias-2-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-2');
        const baseTs = Date.UTC(2026, 11, 9, 2, 0);

        const convA = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-a18-2-a',
          kind: 'dm',
          title: 'Chat A',
        });
        const convB = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-a18-2-b',
          kind: 'dm',
          title: 'Chat B',
        });

        const m1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a18-2-m1',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'First message in A',
          body_hash: 'h-a18-2-m1',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        const m2 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a18-2-m2',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: 'Second message in B',
          body_hash: 'h-a18-2-m2',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        const m3 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a18-2-m3',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'Third message in A',
          body_hash: 'h-a18-2-m3',
          authored_at: baseTs + 3000,
          saved_at: baseTs + 3000,
          extract_status: 'ready',
        });
        const m4 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'a18-2-m4',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: 'Fourth message in B',
          body_hash: 'h-a18-2-m4',
          authored_at: baseTs + 4000,
          saved_at: baseTs + 4000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, m1.item_id, 'h-a18-2-m1');
        await settlePrivateViaJudge(store, m2.item_id, 'h-a18-2-m2');
        await settlePrivateViaJudge(store, m3.item_id, 'h-a18-2-m3');
        await settlePrivateViaJudge(store, m4.item_id, 'h-a18-2-m4');

        const joined = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-a18-2-a',
          alias_external_ids: ['chat-a18-2-b'],
          kind: 'dm',
          title: 'Chat A',
        });
        expect(joined.id).toBe(convA.id);
        expect(joined.external_id).toBe('chat-a18-2-a');

        const window = await store.getConversationWindow(privateScope, convA.id, 10);
        expect(window.map((i) => i.id)).toEqual([m1.item_id, m2.item_id, m3.item_id, m4.item_id]);

        const listed = await store.listConversations(privateScope, {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(listed.conversations).toHaveLength(1);
        expect(listed.conversations[0]?.conversation_id).toBe(convA.id);
        expect(listed.conversations.some((c) => c.conversation_id === convB.id)).toBe(false);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/3: chained joins (B joined to A, then A listed as alias of C) resolve all three ids to one conversation', async () => {
    await withTempDir('olympus-store-a18-alias-3-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-3');
        const baseTs = Date.UTC(2026, 11, 9, 3, 0);

        const convA = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chain-a',
          kind: 'dm',
          title: 'Chain A',
        });
        const convB = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chain-b',
          kind: 'dm',
          title: 'Chain B',
        });
        const convC = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chain-c',
          kind: 'dm',
          title: 'Chain C',
        });

        const itemA = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'chain-item-a',
          conversation_id: convA.id,
          media_kind: 'text',
          body_text: 'From A',
          body_hash: 'h-chain-a',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        const itemB = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'chain-item-b',
          conversation_id: convB.id,
          media_kind: 'text',
          body_text: 'From B',
          body_hash: 'h-chain-b',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        const itemC = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'chain-item-c',
          conversation_id: convC.id,
          media_kind: 'text',
          body_text: 'From C',
          body_hash: 'h-chain-c',
          authored_at: baseTs + 3000,
          saved_at: baseTs + 3000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, itemA.item_id, 'h-chain-a');
        await settlePrivateViaJudge(store, itemB.item_id, 'h-chain-b');
        await settlePrivateViaJudge(store, itemC.item_id, 'h-chain-c');

        // B joins into A.
        const step1 = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chain-a',
          alias_external_ids: ['chain-b'],
          kind: 'dm',
          title: 'Chain A',
        });
        expect(step1.id).toBe(convA.id);

        // A joins into C.
        const step2 = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chain-c',
          alias_external_ids: ['chain-a'],
          kind: 'dm',
          title: 'Chain C',
        });
        expect(step2.id).toBe(convC.id);
        expect(step2.external_id).toBe('chain-c');

        // All three ids now resolve to C.
        for (const ext of ['chain-a', 'chain-b', 'chain-c']) {
          const resolved = await store.upsertConversation({
            account_id: accountId,
            external_id: ext,
            kind: 'dm',
            title: 'Chain C',
          });
          expect(resolved.id).toBe(convC.id);
          expect(resolved.external_id).toBe('chain-c');
        }

        const listed = await store.listConversations(privateScope, {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(listed.conversations).toHaveLength(1);
        expect(listed.conversations[0]?.conversation_id).toBe(convC.id);

        const window = await store.getConversationWindow(privateScope, convC.id, 10);
        expect(window.map((i) => i.id)).toEqual([itemA.item_id, itemB.item_id, itemC.item_id]);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/4: Secure owner rule on the conversation that goes raises the joined conversation and never gets weaker', async () => {
    await withTempDir('olympus-store-a18-alias-4-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-4-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a18-4-sec',
          reason: 'verify stored levels after conversation join',
        });
        const baseTs = Date.UTC(2026, 11, 9, 4, 0);

        const convStay = await store.upsertConversation({
          account_id: accountId,
          external_id: 'ruled-stay',
          kind: 'dm',
          title: 'Stay Chat',
        });
        const convGo = await store.upsertConversation({
          account_id: accountId,
          external_id: 'ruled-go',
          kind: 'dm',
          title: 'Go Chat',
        });

        const stayItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ruled-stay-msg',
          conversation_id: convStay.id,
          media_kind: 'text',
          body_text: 'Stay chat private message',
          body_hash: 'h-ruled-stay',
          authored_at: baseTs,
          saved_at: baseTs,
          extract_status: 'ready',
        });
        const goItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ruled-go-msg',
          conversation_id: convGo.id,
          media_kind: 'text',
          body_text: 'Go chat message under Secure rule',
          body_hash: 'h-ruled-go',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        const goChild = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ruled-go-att',
          parent_item_id: goItem.item_id,
          media_kind: 'document',
          title: 'attachment.pdf',
          body_text: 'Attachment on go chat message',
          body_hash: 'h-ruled-go-att',
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, stayItem.item_id, 'h-ruled-stay');
        await settlePrivateViaJudge(store, goItem.item_id, 'h-ruled-go');
        await settlePrivateViaJudge(store, goChild.item_id, 'h-ruled-go-att');

        // Stay has a Private rule; Go has a Secure rule. After join, the more private rule stands.
        await store.upsertOwnerRule({
          target_kind: 'conversation',
          target_id: convStay.id,
          rule_kind: 'tier',
          tier: LEVEL_PRIVATE,
          source_origin: 'dashboard',
        });
        await store.upsertOwnerRule({
          target_kind: 'conversation',
          target_id: convGo.id,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });

        await store.upsertConversation({
          account_id: accountId,
          external_id: 'ruled-stay',
          alias_external_ids: ['ruled-go'],
          kind: 'dm',
          title: 'Stay Chat',
        });

        const stayRules = await allOwnerRules(store, {
          target_kind: 'conversation',
          target_id: convStay.id,
          rule_kind: 'tier',
        });
        expect(stayRules).toHaveLength(1);
        expect(stayRules[0]?.tier).toBe(LEVEL_SECURE);
        expect(
          await allOwnerRules(store, {
            target_kind: 'conversation',
            target_id: convGo.id,
          }),
        ).toHaveLength(0);

        // Fresh item written directly into convStay demonstrates the level worked out from nothing.
        const freshInStay = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ruled-stay-fresh',
          conversation_id: convStay.id,
          media_kind: 'text',
          body_text: 'Fresh message in joined chat',
          body_hash: 'h-ruled-fresh',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        expect(freshInStay.tier).toBe(LEVEL_SECURE);

        for (const itemId of [stayItem.item_id, goItem.item_id, goChild.item_id]) {
          const privView = await store.getItem(privateScope, itemId);
          expect(privView?.tier).toBe(freshInStay.tier);
          expect(privView?.content_withheld).toBe(true);
          expect(privView?.body_text).toBeNull();

          const secView = await store.getItem(elevatedScope, itemId);
          expect(secView?.conversation_id).toBe(convStay.id);
          expect(secView?.tier).toBe(LEVEL_SECURE);
          expect(secView?.content_withheld).toBe(false);
        }
      } finally {
        await store.close();
      }
    });
  });

  test('A18/5: chat-stretch chunk with members from the conversation that goes is dropped and items return to embed', async () => {
    await withTempDir('olympus-store-a18-alias-5-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-5-priv');
        const elevatedScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'conformance-a18-5-sec',
          reason: 'verify chat-stretch chunk dropped on join',
        });
        const baseTs = Date.UTC(2026, 11, 9, 5, 0);

        const convStay = await store.upsertConversation({
          account_id: accountId,
          external_id: 'stretch-stay',
          kind: 'group',
          title: 'Stretch Stay',
        });
        const convGo = await store.upsertConversation({
          account_id: accountId,
          external_id: 'stretch-go',
          kind: 'group',
          title: 'Stretch Go',
        });

        const a1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'stretch-a1',
          conversation_id: convStay.id,
          media_kind: 'text',
          body_text: 'Stay group message',
          body_hash: 'h-stretch-a1',
          authored_at: baseTs,
          saved_at: baseTs,
          extract_status: 'ready',
        });
        const b1 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'stretch-b1',
          conversation_id: convGo.id,
          media_kind: 'text',
          body_text: 'Go group message one',
          body_hash: 'h-stretch-b1',
          authored_at: baseTs + 1000,
          saved_at: baseTs + 1000,
          extract_status: 'ready',
        });
        const b2 = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'stretch-b2',
          conversation_id: convGo.id,
          media_kind: 'text',
          body_text: 'Go group message two',
          body_hash: 'h-stretch-b2',
          authored_at: baseTs + 2000,
          saved_at: baseTs + 2000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, a1.item_id, 'h-stretch-a1');
        await settlePrivateViaJudge(store, b1.item_id, 'h-stretch-b1');
        await settlePrivateViaJudge(store, b2.item_id, 'h-stretch-b2');

        const stretchToken = 'A18_JOIN_STRETCH_TOKEN_9412';
        const replaced = await store.replaceChunks({
          item_id: b1.item_id,
          expected_body_hash: 'h-stretch-b1',
          chunks: [
            makeEmbeddedChunk({
              id: 'ch-a18-stretch',
              last_item_id: b2.item_id,
              chunk_index: 0,
              text: `${stretchToken} b1 and b2`,
              text_hash: 'ch-hash-a18-stretch',
              vector: [0, 1, 0, 0],
              members: [
                { item_id: b1.item_id, body_hash: 'h-stretch-b1' },
                { item_id: b2.item_id, body_hash: 'h-stretch-b2' },
              ],
            }),
          ],
        });
        expect(replaced.applied).toBe(true);

        await store.setActiveIndexVersion('v1');
        const pendingBefore = await store.nextPendingWork('embed', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: baseTs + 3000,
        });
        const beforeIds = new Set(pendingBefore.map((p) => p.item_id));
        expect(beforeIds.has(b1.item_id)).toBe(false);
        expect(beforeIds.has(b2.item_id)).toBe(false);

        await store.upsertConversation({
          account_id: accountId,
          external_id: 'stretch-stay',
          alias_external_ids: ['stretch-go'],
          kind: 'group',
          title: 'Stretch Stay',
        });

        for (const scope of [privateScope, elevatedScope]) {
          expect(
            await store.getChunksForItem(scope, b1.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          expect(
            await store.getChunksForItem(scope, b2.item_id, {
              limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
            }),
          ).toHaveLength(0);
          const fts = await store.searchFts(scope, {
            query: stretchToken,
            limit: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT,
          });
          expect(fts.hits).toHaveLength(0);
          const vec = await store.searchVectors(scope, {
            vector: new Float32Array([0, 1, 0, 0]),
            limit: 10,
          });
          expect(vec.hits.some((h) => h.chunk_id === 'ch-a18-stretch')).toBe(false);
        }

        const pendingAfter = await store.nextPendingWork('embed', {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          now_ms: baseTs + 4000,
        });
        const afterIds = new Set(pendingAfter.map((p) => p.item_id));
        expect(afterIds.has(b1.item_id)).toBe(true);
        expect(afterIds.has(b2.item_id)).toBe(true);
      } finally {
        await store.close();
      }
    });
  });

  test('A18/6: alias-addressed write leaves title and metadata unchanged and moves last_item_at only forward', async () => {
    await withTempDir('olympus-store-a18-alias-6-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const t0 = Date.UTC(2026, 11, 9, 5, 0);
        const t1 = Date.UTC(2026, 11, 9, 6, 0);
        const t2 = Date.UTC(2026, 11, 9, 7, 0);

        const primary = await store.upsertConversation({
          account_id: accountId,
          external_id: 'title-primary',
          alias_external_ids: ['title-alias'],
          kind: 'dm',
          title: 'Canonical Title',
          last_item_at: t1,
          metadata_json: '{"origin":"primary"}',
        });

        const aliasBackward = await store.upsertConversation({
          account_id: accountId,
          external_id: 'title-alias',
          kind: 'dm',
          title: 'Different Alias Title',
          last_item_at: t0,
          metadata_json: '{"origin":"alias"}',
        });
        expect(aliasBackward.id).toBe(primary.id);
        expect(aliasBackward.external_id).toBe('title-primary');
        expect(aliasBackward.title).toBe('Canonical Title');
        expect(aliasBackward.last_item_at).toBe(t1);
        expect(aliasBackward.metadata_json).toBe('{"origin":"primary"}');

        const aliasForward = await store.upsertConversation({
          account_id: accountId,
          external_id: 'title-alias',
          kind: 'dm',
          title: 'Another Alias Title',
          last_item_at: t2,
          metadata_json: '{"origin":"alias-2"}',
        });
        expect(aliasForward.id).toBe(primary.id);
        expect(aliasForward.title).toBe('Canonical Title');
        expect(aliasForward.last_item_at).toBe(t2);
        expect(aliasForward.metadata_json).toBe('{"origin":"primary"}');
      } finally {
        await store.close();
      }
    });
  });

  test('A18/7: join across kinds and self-alias are refused with nothing written', async () => {
    await withTempDir('olympus-store-a18-alias-7-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privateScope = createPrivateReadScope('conformance-a18-7');
        const ts = Date.UTC(2026, 11, 9, 8, 0);

        const dmConv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'kind-dm',
          kind: 'dm',
          title: 'Direct Chat',
        });
        const groupConv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'kind-group',
          kind: 'group',
          title: 'Group Chat',
        });

        const dmItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'kind-dm-msg',
          conversation_id: dmConv.id,
          media_kind: 'text',
          body_text: 'DM body',
          body_hash: 'h-kind-dm',
          authored_at: ts,
          saved_at: ts,
          extract_status: 'ready',
        });
        const groupItem = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'kind-group-msg',
          conversation_id: groupConv.id,
          media_kind: 'text',
          body_text: 'Group body',
          body_hash: 'h-kind-group',
          authored_at: ts + 1000,
          saved_at: ts + 1000,
          extract_status: 'ready',
        });
        await settlePrivateViaJudge(store, dmItem.item_id, 'h-kind-dm');
        await settlePrivateViaJudge(store, groupItem.item_id, 'h-kind-group');

        // Cross-kind join must fail and leave both conversations untouched.
        await expect(
          store.upsertConversation({
            account_id: accountId,
            external_id: 'kind-dm',
            alias_external_ids: ['kind-group'],
            kind: 'dm',
            title: 'Should Not Apply',
          }),
        ).rejects.toThrow();

        // Self-alias must fail and write nothing.
        await expect(
          store.upsertConversation({
            account_id: accountId,
            external_id: 'kind-dm',
            alias_external_ids: ['kind-dm'],
            kind: 'dm',
            title: 'Should Not Apply Either',
          }),
        ).rejects.toThrow();

        const listed = await store.listConversations(privateScope, {
          limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
        });
        expect(listed.conversations).toHaveLength(2);
        const dmCard = listed.conversations.find((c) => c.conversation_id === dmConv.id);
        const groupCard = listed.conversations.find((c) => c.conversation_id === groupConv.id);
        expect(dmCard?.title).toBe('Direct Chat');
        expect(groupCard?.title).toBe('Group Chat');
        expect(
          (await store.getConversationWindow(privateScope, dmConv.id, 10)).map((i) => i.id),
        ).toEqual([dmItem.item_id]);
        expect(
          (await store.getConversationWindow(privateScope, groupConv.id, 10)).map((i) => i.id),
        ).toEqual([groupItem.item_id]);
      } finally {
        await store.close();
      }
    });
  });
}
