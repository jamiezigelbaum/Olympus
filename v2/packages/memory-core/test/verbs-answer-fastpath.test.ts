import { strict as assert } from 'node:assert';
import { describe } from '../../../testkit.ts';
import type { AnswerEvidenceChunk, ModelRouter } from '../src/contracts/model-provider.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { executeAnswer } from '../src/verbs/answer.ts';
import { high, storeTest } from './store/stepback-fixtures.ts';

describe('answer small-filter fast path', () => {
  storeTest(
    'scoped time filter with <= LIST_MAX_LIMIT items skips full-corpus search and shares budget fairly across items',
    async (store) => {
      const acct = await store.upsertAccount({
        source: 'mail-fast',
        external_account_id: 'main',
        display_name: 'Mail Main',
      });

      const oldTime = 1_000_000;
      const recentStart = 2_000_000;

      await store.upsertItem({
        account_id: acct.id,
        source: 'mail-fast',
        part: 'email',
        external_id: 'old-1',
        media_kind: 'email',
        message_kind: 'message',
        title: 'Old thread',
        body_text: 'Old email outside the 8-hour window',
        body_hash: 'h-old-1',
        authored_at: oldTime,
        saved_at: oldTime,
      });

      // Oversized newsletter + two short important messages inside the window
      const bigNewsletter = await store.upsertItem({
        account_id: acct.id,
        source: 'mail-fast',
        part: 'email',
        external_id: 'recent-big',
        media_kind: 'email',
        message_kind: 'message',
        title: 'Big Newsletter',
        body_text: 'NEWSLETTER '.repeat(2_000),
        body_hash: 'h-big',
        authored_at: recentStart + 3_000,
        saved_at: recentStart + 3_000,
      });
      const important1 = await store.upsertItem({
        account_id: acct.id,
        source: 'mail-fast',
        part: 'email',
        external_id: 'recent-imp-1',
        media_kind: 'email',
        message_kind: 'message',
        title: 'Tax deadline',
        body_text: 'Review 2026 tax info by January 31.',
        body_hash: 'h-imp-1',
        authored_at: recentStart + 2_000,
        saved_at: recentStart + 2_000,
      });
      const important2 = await store.upsertItem({
        account_id: acct.id,
        source: 'mail-fast',
        part: 'email',
        external_id: 'recent-imp-2',
        media_kind: 'email',
        message_kind: 'message',
        title: 'Hamper payment',
        body_text: 'Paid one basket today and the other earlier.',
        body_hash: 'h-imp-2',
        authored_at: recentStart + 1_000,
        saved_at: recentStart + 1_000,
      });

      let ftsCalled = 0;
      const wrappedStore = {
        ...store,
        searchFts: async (...args: Parameters<typeof store.searchFts>) => {
          ftsCalled += 1;
          return store.searchFts(...args);
        },
        searchVectors: async (...args: Parameters<typeof store.searchVectors>) => {
          ftsCalled += 1;
          return store.searchVectors(...args);
        },
      };

      let seenEvidence: readonly AnswerEvidenceChunk[] = [];
      const fakeModels = {
        getActiveModel: () => ({ context_window: 8_000 }),
        run: async (_job: string, input: { readonly evidence: readonly AnswerEvidenceChunk[] }) => {
          seenEvidence = input.evidence;
          return {
            ok: true as const,
            model_used: 'test-model',
            output: {
              text: 'Summary ready.',
              citations: [
                {
                  item_id: important1.item_id,
                  start_char: 0,
                  end_char: 10,
                },
              ],
            },
          };
        },
      } as unknown as ModelRouter;

      const res = await executeAnswer(
        high,
        { question: 'Summarize my inbox from the last 8 hours' },
        { kind: 'filter', filter: { source: 'mail-fast', after: recentStart } },
        {
          store: wrappedStore,
          models: fakeModels,
          limits: DEFAULT_LIMITS,
        },
      );

      assert.equal(
        ftsCalled,
        0,
        'small-filter fast path must bypass full-corpus FTS/vector search',
      );
      assert.equal(res.answer, 'Summary ready.');
      const sentIds = new Set(seenEvidence.map((e) => e.item_id));
      assert.equal(sentIds.size, 3);
      assert.ok(sentIds.has(bigNewsletter.item_id));
      assert.ok(sentIds.has(important1.item_id));
      assert.ok(sentIds.has(important2.item_id));
    },
  );
});
