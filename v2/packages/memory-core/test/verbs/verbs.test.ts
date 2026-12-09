// Must-hold and unit tests for Lane L10 (`src/verbs/`) on a real SQLite Store (`openStore`).
// Covers: withheld cards & reply edges at level 0 vs level 10, exact UTF-16 span slice with emoji
// & combining marks, pool_capped accuracy, author display name & handle filtering, shared message
// formatter (me / forwarded / unknown forward / quoted), call_id running -> done + TTL + scope
// isolation, accent-insensitive conversation_query disambiguation, rerank, freshness, and deep_read.

import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import { FORWARDED_ORIGIN_UNKNOWN, type SourceDescriptor } from '../../src/contracts/connector.ts';
import type { FreshnessReport } from '../../src/contracts/queue.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
} from '../../src/types.ts';
import { formatMessageLine, formatSenderLabel } from '../../src/verbs/format.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import {
  createFakeModelRouter,
  float32ToBytes,
  makeVector,
  openTestStore,
  settlePrivate,
} from './helpers.ts';

describe('Verbs unit & must-hold tests (real Store)', () => {
  test('MH1: withheld cards, vector hits, and reply edges are flagged at level 0 and read at level 10', async () => {
    await withTempDir('olympus-verbs-mh-withheld-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const fakeModels = createFakeModelRouter({
          enableEmbed: true,
          embedVectorFor: () => makeVector(9),
        });
        const verbs = createVerbs({
          store,
          models: fakeModels.router,
          limits,
          activeIndexVersion: 'v1',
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

  test('MH2: span read equals UTF-16 slice on emoji & combining marks, rejects out-of-bounds, and truncates over-long text to link', async () => {
    await withTempDir('olympus-verbs-mh-span-', async (dir) => {
      const { store, limits } = await openTestStore(dir, { TOOL_RESULT_VERBATIM_MAX_CHARS: 80 });
      try {
        const fakeModels = createFakeModelRouter();
        const verbs = createVerbs({ store, models: fakeModels.router, limits });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a2',
          display_name: 'Syn',
        });
        const body = 'Intro 🚀 cafe\u0301 👨‍👩‍👧‍👦 clause-42 exact text\n\nSecond section body.';
        const up = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'doc-emoji',
          media_kind: 'document',
          title: 'Emoji Contract',
          body_text: body,
          body_hash: 'h-emoji',
          saved_at: Date.UTC(2026, 6, 2),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 41,
              heading: 'Clause 42',
              text: body.slice(0, 41),
              text_hash: 'h-c0',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, up.item_id, 'h-emoji');

        const longText = 'A'.repeat(120);
        const longUp = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'doc-long',
          media_kind: 'document',
          title: 'Long Doc',
          body_text: longText,
          body_hash: 'h-long',
          saved_at: Date.UTC(2026, 6, 3),
          extract_status: 'ready',
        });
        await settlePrivate(store, longUp.item_id, 'h-long');

        const scope = createPrivateReadScope('test-span');
        const start = body.indexOf('🚀');
        const end = body.indexOf('exact text') + 'exact text'.length;
        const spanRes = await verbs.read(scope, {
          span: { item_id: up.item_id, start_char: start, end_char: end, widen: 'none' },
        });
        expect(spanRes.status).toBe('done');
        if (spanRes.status !== 'done') return;
        expect(spanRes.items[0]?.text).toBe(body.slice(start, end));
        expect(spanRes.items[0]?.start_char).toBe(start);
        expect(spanRes.items[0]?.end_char).toBe(end);
        expect(spanRes.items[0]?.verbatim).toBe(true);

        // Out-of-bounds span MUST throw (never clamp).
        await expect(
          verbs.read(scope, {
            span: { item_id: up.item_id, start_char: 0, end_char: body.length + 1, widen: 'none' },
          }),
        ).rejects.toThrow(/outside|span/i);
        await expect(
          verbs.read(scope, {
            span: { item_id: up.item_id, start_char: -1, end_char: 5, widen: 'none' },
          }),
        ).rejects.toThrow(/outside|span/i);

        // Widen to enclosing heading section.
        const widened = await verbs.read(scope, {
          span: { item_id: up.item_id, start_char: start, end_char: start + 4, widen: 'section' },
        });
        expect(widened.status).toBe('done');
        if (widened.status !== 'done') return;
        expect(widened.items[0]?.heading).toBe('Clause 42');
        expect(widened.items[0]?.text).toBe(body.slice(0, 41));

        // Over-long text is truncated to link with omitted_reason: 'truncated_to_link', never silently.
        const longRead = await verbs.read(scope, { item_ids: [longUp.item_id] });
        expect(longRead.status).toBe('done');
        if (longRead.status !== 'done') return;
        expect(longRead.items[0]?.text).toBeNull();
        expect(longRead.items[0]?.verbatim).toBe(false);
        expect(longRead.items[0]?.omitted_reason).toBe('truncated_to_link');
        expect(longRead.items[0]?.exact_text_url).toContain(longUp.item_id);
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
          link_reason: 'test',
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
          link_reason: 'test',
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

  test('MH5: one shared message formatter renders me, forwarded, unknown-origin forward, and quoted messages consistently', async () => {
    await withTempDir('olympus-verbs-mh-fmt-', async (dir) => {
      const { store, limits } = await openTestStore(dir);
      try {
        const fakeModels = createFakeModelRouter();
        const verbs = createVerbs({ store, models: fakeModels.router, limits });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a5',
          display_name: 'Syn',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'conv-fmt',
          kind: 'group',
          title: 'Design Chat',
        });
        const bob = await store.upsertPerson({ display_name: 'Bob Rivera', is_exchanged: true });
        const bobId = await store.upsertIdentity({
          person_id: bob.id,
          kind: 'phone',
          value_norm: '+15550101',
          display_name: 'Bob Rivera',
          name_source: 'contact',
          link_reason: 'test',
          source: 'syn-src',
        });

        const t1 = Date.UTC(2026, 6, 1, 12, 0, 0);
        const t2 = Date.UTC(2026, 6, 1, 12, 1, 0);
        const t3 = Date.UTC(2026, 6, 1, 12, 2, 0);
        const t4 = Date.UTC(2026, 6, 1, 12, 3, 0);

        const m1 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'f-1',
          conversation_id: conv.id,
          media_kind: 'text',
          is_from_me: true,
          body_text: 'My own message',
          body_hash: 'hf1',
          authored_at: t1,
          saved_at: t1,
          extract_status: 'ready',
        });
        await settlePrivate(store, m1.item_id, 'hf1');

        const m2 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'f-2',
          conversation_id: conv.id,
          media_kind: 'text',
          sender_identity_id: bobId.id,
          forwarded_from: 'Dr. Lin',
          body_text: 'Forwarded clinic hours',
          body_hash: 'hf2',
          authored_at: t2,
          saved_at: t2,
          extract_status: 'ready',
        });
        await settlePrivate(store, m2.item_id, 'hf2');

        const m3 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'f-3',
          conversation_id: conv.id,
          media_kind: 'text',
          sender_identity_id: bobId.id,
          forwarded_from: FORWARDED_ORIGIN_UNKNOWN,
          body_text: 'Mystery forward',
          body_hash: 'hf3',
          authored_at: t3,
          saved_at: t3,
          extract_status: 'ready',
        });
        await settlePrivate(store, m3.item_id, 'hf3');

        const m4 = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'f-4',
          conversation_id: conv.id,
          media_kind: 'text',
          sender_identity_id: bobId.id,
          quoted_author: 'Clara',
          body_text: 'Agreed with that',
          body_hash: 'hf4',
          authored_at: t4,
          saved_at: t4,
          extract_status: 'ready',
        });
        await settlePrivate(store, m4.item_id, 'hf4');

        // Direct unit check on formatter
        expect(
          formatSenderLabel({
            person_id: null,
            identity_id: null,
            is_from_me: true,
            display_name: 'Ignored',
            name_source: 'owner',
          }),
        ).toBe('You');
        expect(
          formatMessageLine(
            t2,
            {
              person_id: bob.id,
              identity_id: bobId.id,
              is_from_me: false,
              display_name: 'Bob Rivera',
              name_source: 'contact',
              forwarded_from: 'Dr. Lin',
              quoted_author: 'Clara',
            },
            'Hello',
          ),
        ).toBe(
          '2026-07-01T12:01:00.000Z | Bob Rivera (forwarded from Dr. Lin) [quoting Clara] | Hello',
        );

        // End-to-end check through read({ conversation_id }) and answer evidence sender_line
        const scope = createPrivateReadScope('test-fmt');
        const readConv = await verbs.read(scope, { conversation_id: conv.id });
        expect(readConv.status).toBe('done');
        if (readConv.status !== 'done') return;
        const lines = (readConv.messages ?? []).map((m) => m.formatted_line);
        expect(lines).toEqual([
          '2026-07-01T12:00:00.000Z | You | My own message',
          '2026-07-01T12:01:00.000Z | Bob Rivera (forwarded from Dr. Lin) | Forwarded clinic hours',
          '2026-07-01T12:02:00.000Z | Bob Rivera (forwarded) | Mystery forward',
          '2026-07-01T12:03:00.000Z | Bob Rivera [quoting Clara] | Agreed with that',
        ]);

        await verbs.answer(scope, { question: 'What did Bob forward?', conversation_id: conv.id });
        const senderLines = fakeModels.getLastAnswerChunks().map((c) => c.sender_line);
        expect(senderLines).toContain('2026-07-01T12:00:00.000Z | You');
        expect(senderLines).toContain(
          '2026-07-01T12:01:00.000Z | Bob Rivera (forwarded from Dr. Lin)',
        );
        expect(senderLines).toContain('2026-07-01T12:02:00.000Z | Bob Rivera (forwarded)');
        expect(senderLines).toContain('2026-07-01T12:03:00.000Z | Bob Rivera [quoting Clara]');
      } finally {
        await store.close();
      }
    });
  });

  test('MH6: call_id round trip returns running then done, enforces scope isolation, TTL expiry, and abort signal', async () => {
    await withTempDir('olympus-verbs-mh-callid-', async (dir) => {
      const { store, limits } = await openTestStore(dir, {
        SURFACE_WAIT_BUDGET_MS: 10,
        ASYNC_CALL_TTL_MS: 1_000,
      });
      try {
        let now = 10_000;
        let release!: () => void;
        const gatePromise = new Promise<void>((r) => {
          release = r;
        });
        let seenSignal: AbortSignal | undefined;
        const fakeModels = createFakeModelRouter({
          answerGate: { wait: () => gatePromise },
          onSignal: (s) => {
            seenSignal = s;
          },
        });
        const verbs = createVerbs({
          store,
          models: fakeModels.router,
          limits,
          nowMs: () => now,
        });

        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a6',
          display_name: 'Syn',
        });
        const up = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'slow-1',
          media_kind: 'text',
          title: 'Slow Note',
          body_text: 'Delayed answer evidence.',
          body_hash: 'h-slow',
          saved_at: Date.UTC(2026, 6, 6),
          extract_status: 'ready',
        });
        await settlePrivate(store, up.item_id, 'h-slow');

        const scope = createPrivateReadScope('caller-a');
        const otherScope = createPrivateReadScope('caller-b');
        const ac = new AbortController();
        const input = { question: 'Summarize the slow note.', item_ids: [up.item_id] };

        const first = await verbs.answer(scope, input, { signal: ac.signal });
        expect(first.status).toBe('running');
        if (first.status !== 'running') return;
        expect(first.call_id.length).toBeGreaterThan(0);
        expect(seenSignal).toBe(ac.signal);

        // Different caller scope cannot hijack call_id.
        await expect(
          verbs.answer(otherScope, { ...input, call_id: first.call_id }),
        ).rejects.toThrow(/call_id/i);

        // Still running before release.
        const stillRunning = await verbs.answer(scope, { ...input, call_id: first.call_id });
        expect(stillRunning.status).toBe('running');

        // Release model and poll -> done.
        release();
        const finished = await verbs.answer(scope, { ...input, call_id: first.call_id });
        expect(finished.status).toBe('done');
        if (finished.status !== 'done') return;
        expect(finished.answer).toContain('Delayed answer evidence');

        // Advance clock past ASYNC_CALL_TTL_MS -> expired.
        now += 1_500;
        await expect(verbs.answer(scope, { ...input, call_id: first.call_id })).rejects.toThrow(
          /expired|unknown/i,
        );

        // Aborted signal ends the wait cleanly without crashing the engine.
        const abortAc = new AbortController();
        abortAc.abort(new Error('caller cancelled'));
        await expect(
          verbs.list(scope, { kind: 'items' }, { signal: abortAc.signal }),
        ).rejects.toThrow(/cancelled|aborted/i);
      } finally {
        await store.close();
      }
    });
  });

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

        // Rerank boosts BOOST_ME to rank 0; person filter tags sent_by, mentions, and possibly_about.
        const searched = await verbs.search(scope, {
          query: 'Trip itinerary',
          filter: { person: 'Clara Novak' },
        });
        expect(searched.status).toBe('done');
        if (searched.status !== 'done') return;
        expect(searched.hits[0]?.item_id).toBe(i2.item_id);
        expect(searched.hits.find((h) => h.item_id === i1.item_id)?.person_tag).toBe('sent_by');
        expect(searched.hits.find((h) => h.item_id === i2.item_id)?.person_tag).toBe('mentions');
        expect(searched.hits.find((h) => h.item_id === i3.item_id)?.person_tag).toBe(
          'possibly_about',
        );

        // Unknown source rejected when connectorRegistry is provided.
        await expect(
          verbs.list(scope, { kind: 'items', source: 'no-such-source' }),
        ).rejects.toThrow(/Unknown source/i);
      } finally {
        await store.close();
      }
    });
  });

  test('filtered read cursor paging across char budget and answer deep_read section cap + exact citation spans', async () => {
    await withTempDir('olympus-verbs-paging-deep-', async (dir) => {
      const { store, limits } = await openTestStore(dir, {
        TOOL_RESULT_VERBATIM_MAX_CHARS: 55,
        DEEP_READ_MAX_SECTIONS: 2,
      });
      try {
        const fakeModels = createFakeModelRouter({ enableEmbed: false });
        const verbs = createVerbs({ store, models: fakeModels.router, limits });
        const acct = await store.upsertAccount({
          source: 'syn-src',
          external_account_id: 'a7',
          display_name: 'Syn',
        });
        const conv = await store.upsertConversation({
          account_id: acct.id,
          external_id: 'c-page',
          kind: 'dm',
          title: 'Paging Chat',
        });

        // 5 messages of 20 chars each -> max 2 fit inside 55-char budget per page.
        const expectedIds: string[] = [];
        for (let i = 0; i < 5; i += 1) {
          const text = `Message number 0000${i}`; // 20 chars
          const hash = `hp-${i}`;
          const up = await store.upsertItem({
            account_id: acct.id,
            source: 'syn-src',
            external_id: `pg-${i}`,
            conversation_id: conv.id,
            media_kind: 'text',
            body_text: text,
            body_hash: hash,
            authored_at: Date.UTC(2026, 6, 1, 10, i),
            saved_at: Date.UTC(2026, 6, 1, 10, i),
            extract_status: 'ready',
          });
          await settlePrivate(store, up.item_id, hash);
          expectedIds.push(up.item_id);
        }

        const scope = createPrivateReadScope('test-page');
        const seenIds: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const res = await verbs.read(scope, {
            filter: { conversation_id: conv.id },
            order: 'oldest_first',
            last_n: 5,
            cursor,
          });
          expect(res.status).toBe('done');
          if (res.status !== 'done') return;
          for (const m of res.messages ?? []) seenIds.push(m.item_id);
          cursor = res.next_cursor;
          pages += 1;
        } while (cursor && pages < 10);
        expect(seenIds).toEqual(expectedIds);
        expect(pages).toBeGreaterThanOrEqual(3);

        // Deep read caps at DEEP_READ_MAX_SECTIONS (2) on a 3-chunk doc and citations open via read({ span }).
        const docBody = 'Section A text here.Section B text here.Section C text here.';
        const docUp = await store.upsertItem({
          account_id: acct.id,
          source: 'syn-src',
          external_id: 'doc-deep',
          media_kind: 'document',
          title: 'Deep Doc',
          body_text: docBody,
          body_hash: 'h-deep',
          saved_at: Date.UTC(2026, 6, 2),
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: 20,
              heading: 'A',
              text: docBody.slice(0, 20),
              text_hash: 'ha',
              index_version: 'v1',
            },
            {
              chunk_index: 1,
              start_char: 20,
              end_char: 40,
              heading: 'B',
              text: docBody.slice(20, 40),
              text_hash: 'hb',
              index_version: 'v1',
            },
            {
              chunk_index: 2,
              start_char: 40,
              end_char: 60,
              heading: 'C',
              text: docBody.slice(40, 60),
              text_hash: 'hc',
              index_version: 'v1',
            },
          ],
        });
        await settlePrivate(store, docUp.item_id, 'h-deep');

        const ans = await verbs.answer(scope, {
          question: 'Summarize sections',
          item_ids: [docUp.item_id],
          deep_read: true,
        });
        expect(ans.status).toBe('done');
        if (ans.status !== 'done') return;
        expect(ans.coverage.deep_read_sections_read).toBe(2);
        expect(ans.coverage.deep_read_truncated).toBe(true);
        expect(ans.citations.length).toBeGreaterThanOrEqual(1);

        // Every returned citation opens cleanly through read({ span }) matching body.slice.
        const cit = ans.citations[0]!;
        const opened = await verbs.read(scope, {
          span: {
            item_id: cit.item_id,
            start_char: cit.start_char,
            end_char: cit.end_char,
            widen: 'none',
          },
        });
        expect(opened.status).toBe('done');
        if (opened.status !== 'done') return;
        expect(opened.items[0]?.text).toBe(docBody.slice(cit.start_char, cit.end_char));
      } finally {
        await store.close();
      }
    });
  });
});
