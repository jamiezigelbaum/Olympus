import { expect, test, withTempDir } from '../../../../testkit.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';

// Run this file with `bun test --timeout 120000` to allow for real SQLite fixture writes.
test('archive scale: list, read, search and answer complete within their named limits', async () => {
  await withTempDir('olympus-verbs-archive-scale-', async (dir) => {
    const { store, limits } = await openTestStore(dir);
    try {
      const account = await store.upsertAccount({
        source: 'syn-src',
        external_account_id: 'scale',
        display_name: 'Synthetic archive',
      });
      const conversation = await store.upsertConversation({
        account_id: account.id,
        external_id: 'scale-room',
        kind: 'group',
        title: 'Field observations',
      });
      const archiveSize = 50_000;
      const query = 'basalt';
      for (let index = 0; index < archiveSize; index += 1) {
        const text = `Field note ${index}: ${index % 10 === 0 ? query : 'granite'}.`;
        const hash = `field-note-${index}`;
        const { item_id } = await store.upsertItem({
          source: account.source,
          account_id: account.id,
          conversation_id: conversation.id,
          external_id: hash,
          media_kind: 'text',
          body_text: text,
          body_hash: hash,
          authored_at: index + 1,
          saved_at: index + 1,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: text.length,
              text,
              text_hash: hash,
              index_version: 'fixture-v1',
            },
          ],
        });
        await settlePrivate(store, item_id, hash);
      }

      const fake = createFakeModelRouter({ enableEmbed: false });
      const verbs = createVerbs({ store, models: fake.router, limits });
      const scope = createPrivateReadScope('scale-reader');
      const filter = { conversation_id: conversation.id };

      const list = await verbs.list(scope, { ...filter, limit: limits.LIST_MAX_LIMIT + 1 });
      if (list.status !== 'done') throw new Error('Expected list to complete');
      expect(list.items).toHaveLength(limits.LIST_MAX_LIMIT);
      expect(list.total_matching).toBe(`${limits.TOTAL_MATCHING_CAP}+`);
      expect(list.next_cursor).toBeTruthy();

      const read = await verbs.read(scope, {
        conversation_id: conversation.id,
        last_n: limits.READ_MAX_WINDOW_MESSAGES + 1,
      });
      if (read.status !== 'done') throw new Error('Expected read to complete');
      expect(read.messages).toHaveLength(limits.READ_MAX_WINDOW_MESSAGES);
      const textChars = read.messages!.reduce(
        (sum, message) => sum + (message.text?.length ?? 0),
        0,
      );
      expect(textChars).toBeLessThanOrEqual(limits.TOOL_RESULT_VERBATIM_MAX_CHARS);
      expect(read.messages?.map((message) => message.item_id)).toContain(list.items?.[0]?.item_id);

      const search = await verbs.search(scope, {
        query,
        filter,
        limit: limits.SEARCH_MAX_LIMIT + 1,
      });
      if (search.status !== 'done') throw new Error('Expected search to complete');
      expect(search.hits).toHaveLength(limits.SEARCH_MAX_LIMIT);
      expect(search.pool_capped).toBe(true);
      expect(search.hits.every((hit) => hit.snippet?.includes(query))).toBe(true);

      const answer = await verbs.answer(scope, { question: query, filter, deep_read: true });
      if (answer.status !== 'done') throw new Error('Expected answer to complete');
      expect(answer.coverage.items_considered).toBeLessThanOrEqual(limits.SEARCH_FTS_CANDIDATES);
      expect(answer.coverage.deep_read_sections_read).toBe(limits.DEEP_READ_MAX_SECTIONS);
      expect(answer.coverage.deep_read_truncated).toBe(true);
      expect(fake.getLastAnswerChunks()).toHaveLength(limits.DEEP_READ_MAX_SECTIONS);
      expect(answer.citations).toHaveLength(limits.DEEP_READ_MAX_SECTIONS);
      expect(fake.getLastAnswerChunks().every(({ text }) => text.includes(query))).toBe(true);
    } finally {
      await store.close();
    }
  });
});
