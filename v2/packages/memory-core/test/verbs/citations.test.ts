import { expect, test, withTempDir } from '../../../../testkit.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

test('answer keeps exact citations inside one sent span and drops every other citation', async () => {
  await withTempDir('olympus-verbs-citations-', async (dir) => {
    const { store, limits } = await openTestStore(dir, { DEEP_READ_MAX_SECTIONS: 2 });
    try {
      const account = await store.upsertAccount({
        source: 'syn-src',
        external_account_id: 'citations',
        display_name: 'Synthetic archive',
      });
      const sections = ['First 🔭 passage.', 'Second passage.', 'Omitted passage.'];
      const gap = ' [gap] ';
      const body = sections.slice(0, 2).join('') + gap + sections[2];
      const chunks = sections.map((text, index) => {
        const start = body.indexOf(text);
        return {
          chunk_index: index,
          start_char: start,
          end_char: start + text.length,
          text,
          text_hash: `passage-${index}`,
          index_version: 'fixture-v1',
        };
      });
      const doc = await store.upsertItem({
        source: account.source,
        account_id: account.id,
        external_id: 'document',
        media_kind: 'document',
        body_text: body,
        body_hash: 'citation-document',
        saved_at: 1,
        extract_status: 'ready',
        chunks,
      });
      await settlePrivate(store, doc.item_id, 'citation-document');
      const other = await store.upsertItem({
        source: account.source,
        account_id: account.id,
        external_id: 'other-document',
        media_kind: 'document',
        body_text: 'Another retrieved document.',
        body_hash: 'other-document',
        saved_at: 2,
        extract_status: 'ready',
      });
      await settlePrivate(store, other.item_id, 'other-document');

      const [first, second, omitted] = chunks;
      const span = (start_char: number, end_char: number) => ({
        item_id: doc.item_id,
        start_char,
        end_char,
      });
      const valid = [
        span(first!.start_char + 1, first!.end_char - 1),
        span(second!.start_char, second!.end_char),
      ];
      const fake = createFakeModelRouter({
        enableEmbed: false,
        answerCitations: () => [
          valid[0]!,
          span(first!.end_char - 1, second!.start_char + 1),
          span(second!.end_char, omitted!.start_char),
          valid[1]!,
          span(omitted!.start_char, omitted!.end_char),
          { item_id: other.item_id, start_char: 1, end_char: 5 },
          span(-1, 1),
          span(second!.start_char, body.length + 1),
        ],
      });
      const verbs = createVerbs({ store, models: fake.router, limits });
      const result = await verbs.answer(createPrivateReadScope('citation-reader'), {
        question: 'Summarize the passages',
        item_ids: [doc.item_id, other.item_id],
        deep_read: true,
      });
      if (result.status !== 'done') throw new Error('Expected answer to complete');
      expect(
        fake.getLastAnswerChunks().map(({ item_id, start_char, end_char, text }) => ({
          item_id,
          start_char,
          end_char,
          text,
        })),
      ).toEqual(
        chunks.slice(0, 2).map((chunk) => ({
          ...span(chunk.start_char, chunk.end_char),
          text: chunk.text,
        })),
      );
      const citations = result.citations.map(({ item_id, start_char, end_char }) => ({
        item_id,
        start_char,
        end_char,
      }));
      const sentCitations = citations.filter((citation) =>
        valid.some(
          (expected) =>
            citation.item_id === expected.item_id &&
            citation.start_char === expected.start_char &&
            citation.end_char === expected.end_char,
        ),
      );
      expect(sentCitations).toHaveLength(valid.length);
      expect(citations).toEqual(valid);
    } finally {
      await store.close();
    }
  });
});
