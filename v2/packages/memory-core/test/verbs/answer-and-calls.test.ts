import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

describe('Answer evidence and verb continuation (real Store)', () => {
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

        // Advance clock past ASYNC_CALL_TTL_MS -> entry is dropped (no tombstone) and runs fresh.
        const callsBeforeExpiry = fakeModels.getCalls().length;
        now += 1_500;
        const rerun = await verbs.answer(scope, { ...input, call_id: first.call_id });
        expect(rerun.status).toBe('done');
        expect(fakeModels.getCalls().length).toBe(callsBeforeExpiry + 1);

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
