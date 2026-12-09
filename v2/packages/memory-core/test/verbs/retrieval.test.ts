import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import { type SourceDescriptor } from '../../src/contracts/connector.ts';
import type { FreshnessReport } from '../../src/contracts/queue.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

describe('Retrieval, resolution, and freshness (real Store)', () => {
  test('conversation_query accent-insensitive disambiguation, rerank, freshness on_ask, and person match tags', async () => {
    await withTempDir('olympus-verbs-features-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const fakeModels = createFakeModelRouter({
          enableEmbed: false,
          enableRerank: true,
          rerankScorer: (_q, doc) => (doc.text.includes('BOOST_ME') ? 99 : 1),
        });
        const onAskDescriptor: SourceDescriptor = {
          sourceId: 'syn-on-ask',
          displayName: 'Syn On Ask',
          logoSvg: '<svg/>',
          auth: { kind: 'none' },
          capabilities: {
            folders: true,
            conversations: true,
            labels: false,
            senders: true,
            media: false,
            children: false,
          },
          ruleGroupings: ['source'],
          parts: [
            {
              partId: 'default',
              displayName: 'Default',
              recordKind: 'text',
              freshness: { mode: 'on_ask' },
              costModel: { kind: 'free' },
            },
          ],
        };
        const intervalDescriptor: SourceDescriptor = {
          ...onAskDescriptor,
          sourceId: 'syn-interval',
          displayName: 'Syn Interval',
          parts: [
            {
              ...onAskDescriptor.parts[0]!,
              freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
            },
          ],
        };
        const registry = createConnectorRegistry([onAskDescriptor, intervalDescriptor]);
        let freshnessCalls = 0;
        const verbs = createVerbs({
          store,
          models: fakeModels.router,
          limits,
          connectorRegistry: registry,
          freshness: {
            async requestFreshness(): Promise<FreshnessReport> {
              freshnessCalls += 1;
              return {
                all_fresh: true,
                sources: [
                  {
                    source: 'syn-on-ask',
                    part: 'default',
                    account_id: 'acc-1',
                    outcome: 'synced',
                    items_emitted: 1,
                    checked_at: Date.UTC(2026, 6, 10),
                  },
                ],
              };
            },
          },
        });

        const acct = await store.upsertAccount({
          source: 'syn-on-ask',
          external_account_id: 'oa-1',
          display_name: 'OnAsk',
        });
        const maheConv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c-mahe',
          kind: 'group',
          title: 'Café Mahé',
        });
        const dup1 = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c-dup1',
          kind: 'group',
          title: 'Sprint Alpha',
        });
        const dup2 = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c-dup2',
          kind: 'group',
          title: 'Sprint Beta',
        });

        const clara = await store.upsertPerson({ display_name: 'Clara Novak', is_exchanged: true });
        const claraId = await store.upsertIdentity({
          person_id: clara.id,
          kind: 'email',
          value_norm: 'clara@example.com',
          display_name: 'Clara Novak',
          name_source: 'contact',
          link_reason: 'test',
          source: 'syn-on-ask',
        });
        const claraFolder = await store.upsertFolder({
          account_id: acct.id,
          external_id: 'f-clara',
          grouping_kind: 'folder',
          name: 'Clara Docs',
          path: '/Clara Docs',
        });

        const body1 = 'Trip itinerary for island transfer.';
        const i1 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-on-ask',
          external_id: 'it-1',
          conversation_id: maheConv.id,
          sender_identity_id: claraId.id,
          media_kind: 'text',
          title: 'Island Transfer',
          body_text: body1,
          body_hash: 'hi1',
          saved_at: Date.UTC(2026, 6, 7),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: body1.length,
              text: body1,
              text_hash: 'hi1',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, i1.item_id, 'hi1');

        const body2 = 'Trip itinerary BOOST_ME mentions Clara in folder.';
        const i2 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-on-ask',
          external_id: 'it-2',
          media_kind: 'document',
          title: 'Folder Memo',
          folder_ids: [claraFolder.id],
          body_text: body2,
          body_hash: 'hi2',
          saved_at: Date.UTC(2026, 6, 8),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: body2.length,
              text: body2,
              text_hash: 'hi2',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, i2.item_id, 'hi2');

        const body3 = 'Trip itinerary mentioning Clara only by first name.';
        const i3 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-on-ask',
          external_id: 'it-3',
          media_kind: 'document',
          title: 'General Notes',
          body_text: body3,
          body_hash: 'hi3',
          saved_at: Date.UTC(2026, 6, 9),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: body3.length,
              text: body3,
              text_hash: 'hi3',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, i3.item_id, 'hi3');

        const body4 = 'Trip itinerary forwarded to Clara as recipient.';
        const i4 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-on-ask',
          external_id: 'it-4',
          media_kind: 'email',
          title: 'Shared Plan',
          people: [{ person_id: clara.id, role: 'recipient' }],
          body_text: body4,
          body_hash: 'hi4',
          saved_at: Date.UTC(2026, 6, 10),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: body4.length,
              text: body4,
              text_hash: 'hi4',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, i4.item_id, 'hi4');

        const scope = createPrivateReadScope('test-feat');

        // Interval-only source should NOT call requestFreshness.
        await verbs.list(scope, { kind: 'items', source: 'syn-interval' });
        expect(freshnessCalls).toBe(0);

        // On-ask source triggers requestFreshness once.
        const onAskRes = await verbs.list(scope, {
          kind: 'items',
          source: 'syn-on-ask',
          conversation_query: 'Cafe Mahe',
        });
        expect(freshnessCalls).toBe(1);
        expect(onAskRes.status).toBe('done');
        if (onAskRes.status !== 'done') return;
        expect(onAskRes.items?.map((i) => i.item_id)).toEqual([i1.item_id]);
        expect((onAskRes as { freshness?: FreshnessReport }).freshness?.all_fresh).toBe(true);

        // Ambiguous conversation_query returns candidates, never a silent pick.
        const amb = await verbs.list(scope, { kind: 'items', conversation_query: 'Sprint' });
        expect(amb.status).toBe('done');
        if (amb.status !== 'done') return;
        expect(amb.items).toHaveLength(0);
        expect(amb.candidates?.map((c) => c.id).sort()).toEqual([dup1.id, dup2.id].sort());

        // Rerank boosts BOOST_ME to rank 0 across all matching items.
        const reranked = await verbs.search(scope, { query: 'Trip itinerary' });
        expect(reranked.status).toBe('done');
        if (reranked.status !== 'done') return;
        expect(reranked.hits[0]?.item_id).toBe(i2.item_id);

        // Person filter is never dropped/widened; M1 tags are 'sent_by' or absent.
        const searched = await verbs.search(scope, {
          query: 'Trip itinerary',
          filter: { person: 'Clara Novak' },
        });
        expect(searched.status).toBe('done');
        if (searched.status !== 'done') return;
        expect(searched.hits.map((h) => h.item_id).sort()).toEqual([i1.item_id, i4.item_id].sort());
        expect(searched.hits.find((h) => h.item_id === i1.item_id)?.person_tag).toBe('sent_by');
        expect(searched.hits.find((h) => h.item_id === i4.item_id)?.person_tag).toBeUndefined();

        // Unknown source rejected when connectorRegistry is provided.
        await expect(
          verbs.list(scope, { kind: 'items', source: 'no-such-source' }),
        ).rejects.toThrow(/Unknown source/i);
      } finally {
        await store.close();
      }
    });
  });
});
