import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { LEVEL_SECURE, createElevatedReadScope, createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import {
  createFakeModelRouter,
  float32ToBytes,
  makeVector,
  openTestStore,
  settlePrivate,
} from './helpers.ts';

describe('List and search must-holds (real Store)', () => {
  test('MH1: withheld cards, vector hits, and reply edges are flagged at level 0 and read at level 10', async () => {
    await withTempDir('olympus-verbs-mh-withheld-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const fakeModels = createFakeModelRouter({
          enableEmbed: true,
          embedVectorFor: () => makeVector(9),
        });
        await store.setActiveIndexVersion('v1');
        const verbs = createVerbs({
          store,
          models: fakeModels.router,
          limits,
        });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a1',
          display_name: 'Syn',
        });
        const privBody = 'Public alpha briefing on lighthouse supplies.';
        const secBody = 'RESTRICTED_SECRET_NOTE_8821 lighthouse clearance code.';
        const privUp = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'msg-priv',
          media_kind: 'text',
          title: 'Briefing',
          body_text: privBody,
          body_hash: 'h-priv',
          authored_at: Date.UTC(2026, 6, 1, 9, 0),
          saved_at: Date.UTC(2026, 6, 1, 9, 0),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: privBody.length,
              heading: 'Public',
              text: privBody,
              text_hash: 'h-priv',
              embedding: float32ToBytes(makeVector(3)),
              embedding_model: 'fake-embed-model',
              embedding_dim: 4,
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, privUp.item_id, 'h-priv');

        // Secure reply pointing at msg-priv (remains pending => tier 10).
        const secUp = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'msg-sec',
          media_kind: 'text',
          title: 'Clearance Reply',
          body_text: secBody,
          body_hash: 'h-sec',
          authored_at: Date.UTC(2026, 6, 1, 9, 5),
          saved_at: Date.UTC(2026, 6, 1, 9, 5),
          extract_status: 'ready',
          reply_to_external_ids: ['msg-priv'],
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: secBody.length,
              heading: 'Classified Heading',
              text: secBody,
              text_hash: 'h-sec',
              embedding: float32ToBytes(makeVector(9)),
              embedding_model: 'fake-embed-model',
              embedding_dim: 4,
              index_version: 'v1',
            },
          ],
        });

        const l0 = createPrivateReadScope('test-l0');
        const l10 = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'test-l10',
          reason: 'unit test elevated read',
        });

        // Level 0 list: Secure card flagged with null preview.
        const list0 = await verbs.list(l0, { kind: 'items' });
        expect(list0.status).toBe('done');
        if (list0.status !== 'done') return;
        expect(JSON.stringify(list0)).not.toContain('RESTRICTED_SECRET_NOTE_8821');
        const secCard = list0.items?.find((c) => c.item_id === secUp.item_id);
        expect(secCard?.secure).toBe(true);
        expect(secCard?.preview).toBeNull();
        expect(list0.omitted_secure_count).toBe(1);

        // Level 0 search: Private hit has flagged withheld reply edge; Secure vector hit flagged with null snippet/heading.
        const search0 = await verbs.search(l0, { query: 'lighthouse' });
        expect(search0.status).toBe('done');
        if (search0.status !== 'done') return;
        expect(JSON.stringify(search0)).not.toContain('RESTRICTED_SECRET_NOTE_8821');
        expect(JSON.stringify(search0)).not.toContain('Classified Heading');
        const privHit0 = search0.hits.find((h) => h.item_id === privUp.item_id);
        expect(privHit0?.replies_to).toHaveLength(1);
        expect(privHit0?.replies_to[0]?.item_id).toBe(secUp.item_id);
        expect(privHit0?.replies_to[0]?.secure).toBe(true);
        expect(privHit0?.replies_to[0]?.snippet).toBeNull();
        const secHit0 = search0.hits.find((h) => h.item_id === secUp.item_id);
        expect(secHit0?.secure).toBe(true);
        expect(secHit0?.snippet).toBeNull();
        expect(secHit0?.heading).toBeNull();

        // Level 10 search & read: Secure hit, reply edge snippet, and verbatim text all readable.
        const search10 = await verbs.search(l10, { query: 'lighthouse' });
        expect(search10.status).toBe('done');
        if (search10.status !== 'done') return;
        const privHit10 = search10.hits.find((h) => h.item_id === privUp.item_id);
        expect(privHit10?.replies_to[0]?.snippet ?? '').toContain('RESTRICTED_SECRET_NOTE_8821');
        const secHit10 = search10.hits.find((h) => h.item_id === secUp.item_id);
        expect(secHit10?.snippet ?? '').toContain('RESTRICTED_SECRET_NOTE_8821');
        expect(secHit10?.heading).toBe('Classified Heading');

        const read10 = await verbs.read(l10, { item_ids: [secUp.item_id] });
        expect(read10.status).toBe('done');
        if (read10.status !== 'done') return;
        expect(read10.items[0]?.verbatim).toBe(true);
        expect(read10.items[0]?.text).toBe(secBody);
        expect(read10.omitted_secure_count).toBe(0);
      } finally {
        await store.close();
      }
    });
  });
  test('MH3: pool_capped is true exactly when candidate pool reaches limit and false below it', async () => {
    await withTempDir('olympus-verbs-mh-pool-', async (dir) => {
      const { store, limits } = await openTestStore(dir, {
        SEARCH_FTS_CANDIDATES: 3,
        SEARCH_VECTOR_CANDIDATES: 3,
      });
      try {
        const fakeModels = createFakeModelRouter({ enableEmbed: false });
        const verbs = createVerbs({ store, models: fakeModels.router, limits });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a3',
          display_name: 'Syn',
        });

        for (let i = 0; i < 4; i += 1) {
          const text = i < 2 ? `aurora raretoken item ${i}` : `aurora item ${i}`;
          const hash = `h-pool-${i}`;
          const up = await store.upsertItem({
            account_id: acct.id,
            source: 'syn-src',
            external_id: `pool-${i}`,
            media_kind: 'text',
            title: `Pool ${i}`,
            body_text: text,
            body_hash: hash,
            saved_at: Date.UTC(2026, 6, 1 + i),
            extract_status: 'ready',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: text.length,
                text,
                text_hash: hash,
                index_version: 'v1',
              },
            ],
          });
          await settlePrivate(store, up.item_id, hash);
        }

        const scope = createPrivateReadScope('test-pool');
        const full = await verbs.search(scope, { query: 'aurora' });
        expect(full.status).toBe('done');
        if (full.status !== 'done') return;
        expect(full.pool_capped).toBe(true);

        const under = await verbs.search(scope, { query: 'raretoken' });
        expect(under.status).toBe('done');
        if (under.status !== 'done') return;
        expect(under.pool_capped).toBe(false);
        expect(under.hits).toHaveLength(2);
      } finally {
        await store.close();
      }
    });
  });
  test('MH4: author matches both display name and handle; from_me, parent_item_id, and has_attachment filter cleanly', async () => {
    await withTempDir('olympus-verbs-mh-author-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const fakeModels = createFakeModelRouter();
        const verbs = createVerbs({ store, models: fakeModels.router, limits });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a4',
          display_name: 'Syn',
        });
        const elena = await store.upsertPerson({ display_name: 'Elena Vance', is_exchanged: true });
        const elenaId = await store.upsertIdentity({
          person_id: elena.id,
          kind: 'handle',
          value_norm: '@elena_v',
          display_name: 'Elena Vance',
          name_source: 'contact',
          link_reason: 'self',
          source: 'syn-src',
        });
        const marcus = await store.upsertPerson({
          display_name: 'Marcus Cole',
          is_exchanged: true,
        });
        const marcusId = await store.upsertIdentity({
          person_id: marcus.id,
          kind: 'handle',
          value_norm: '@marcus_c',
          display_name: 'Marcus Cole',
          name_source: 'contact',
          link_reason: 'self',
          source: 'syn-src',
        });

        const eItem = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'e-1',
          media_kind: 'email',
          title: 'Elena Report',
          sender_identity_id: elenaId.id,
          is_from_me: false,
          body_text: 'Attached is the quarterly report.',
          body_hash: 'h-e1',
          saved_at: Date.UTC(2026, 6, 4),
          extract_status: 'ready',
        });
        await settlePrivate(store, eItem.item_id, 'h-e1');

        const child = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'e-1-att',
          parent_item_id: eItem.item_id,
          media_kind: 'document',
          title: 'Q2.pdf',
          body_text: 'Quarterly PDF contents.',
          body_hash: 'h-e1-att',
          saved_at: Date.UTC(2026, 6, 4),
          extract_status: 'ready',
        });
        await settlePrivate(store, child.item_id, 'h-e1-att');

        const mItem = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'm-1',
          media_kind: 'text',
          title: 'Own Reply',
          sender_identity_id: marcusId.id,
          is_from_me: true,
          body_text: 'Got it, thanks!',
          body_hash: 'h-m1',
          saved_at: Date.UTC(2026, 6, 5),
          extract_status: 'ready',
        });
        await settlePrivate(store, mItem.item_id, 'h-m1');

        const scope = createPrivateReadScope('test-author');
        const byDisplay = await verbs.list(scope, { kind: 'items', author: 'Elena Vance' });
        const byHandle = await verbs.list(scope, { kind: 'items', author: '@elena_v' });
        expect(byDisplay.status === 'done' && byHandle.status === 'done').toBe(true);
        if (byDisplay.status !== 'done' || byHandle.status !== 'done') return;

        // Elena's email + its attachment (which inherited sender from parent).
        expect(byDisplay.items?.map((i) => i.item_id).sort()).toEqual(
          [eItem.item_id, child.item_id].sort(),
        );
        expect(byHandle.items?.map((i) => i.item_id).sort()).toEqual(
          [eItem.item_id, child.item_id].sort(),
        );
        const parentCard = byDisplay.items?.find((i) => i.item_id === eItem.item_id);
        expect(parentCard?.attachment_count).toBe(1);
        const childCard = byDisplay.items?.find((i) => i.item_id === child.item_id);
        expect(childCard?.parent_item_id).toBe(eItem.item_id);
        expect(childCard?.parent_title).toBe('Elena Report');

        const onlyMe = await verbs.list(scope, { kind: 'items', from_me: true });
        expect(onlyMe.status).toBe('done');
        if (onlyMe.status !== 'done') return;
        expect(onlyMe.items?.map((i) => i.item_id)).toEqual([mItem.item_id]);

        const withAtt = await verbs.list(scope, { kind: 'items', has_attachment: true });
        expect(withAtt.status).toBe('done');
        if (withAtt.status !== 'done') return;
        expect(withAtt.items?.map((i) => i.item_id)).toEqual([eItem.item_id]);

        const children = await verbs.list(scope, { kind: 'items', parent_item_id: eItem.item_id });
        expect(children.status).toBe('done');
        if (children.status !== 'done') return;
        expect(children.items?.map((i) => i.item_id)).toEqual([child.item_id]);
      } finally {
        await store.close();
      }
    });
  });
});
