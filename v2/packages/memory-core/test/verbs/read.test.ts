import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { FORWARDED_ORIGIN_UNKNOWN } from '../../src/contracts/connector.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { formatMessageLine, formatSenderLabel } from '../../src/verbs/format.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

describe('Read spans and message formatting (real Store)', () => {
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
});
