import { afterAll, beforeAll, describe, expect, makeTempDir, test } from '../../../../testkit.ts';
import {
  LEVEL_PRIVATE,
  createPrivateReadScope,
  type Account,
  type Conversation,
} from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { observeStore } from './observed-store.ts';

describe('50,000-item synthetic archive', () => {
  const archiveSize = 50_000;
  const seedBatchSize = 100;
  const query = 'basalt';
  let temp: Awaited<ReturnType<typeof makeTempDir>> | undefined;
  let fixture: Awaited<ReturnType<typeof openTestStore>> | undefined;
  let account: Account;
  let conversation: Conversation;

  beforeAll(async () => {
    temp = await makeTempDir('olympus-verbs-archive-scale-');
    fixture = await openTestStore(temp.dir);
    const { store } = fixture;
    account = await store.upsertAccount({
      source: 'syn-src',
      external_account_id: 'scale',
      display_name: 'Synthetic archive',
    });
    conversation = await store.upsertConversation({
      account_id: account.id,
      external_id: 'scale-room',
      kind: 'group',
      title: 'Field observations',
    });
    await store.upsertOwnerRule({
      target_kind: 'conversation',
      target_id: conversation.id,
      rule_kind: 'tier',
      tier: LEVEL_PRIVATE,
      source_origin: 'dashboard',
    });
  });

  // Seed in separate hooks so fixture writes do not consume the verb test's timeout.
  for (let start = 0; start < archiveSize; start += seedBatchSize) {
    beforeAll(async () => {
      const { store } = fixture!;
      for (let index = start; index < Math.min(start + seedBatchSize, archiveSize); index += 1) {
        const text = `Field note ${index}: ${index % 10 === 0 ? query : 'granite'}.`;
        const hash = `field-note-${index}`;
        await store.upsertItem({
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
      }
    });
  }

  afterAll(async () => {
    try {
      await fixture?.store.close();
    } finally {
      await temp?.cleanup();
    }
  });

  function useArchive() {
    const { store, limits } = fixture!;
    const fake = createFakeModelRouter({ enableEmbed: false });
    const verbs = createVerbs({ store: observeStore(store).store, models: fake.router, limits });
    const scope = createPrivateReadScope('scale-reader');
    const filter = { conversation_id: conversation.id };
    return { fake, verbs, scope, filter, limits };
  }

  test('list and read respect their named limits', async () => {
    const { verbs, scope, filter, limits } = useArchive();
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
    const textChars = read.messages!.reduce((sum, message) => sum + (message.text?.length ?? 0), 0);
    expect(textChars).toBeLessThanOrEqual(limits.TOOL_RESULT_VERBATIM_MAX_CHARS);
    expect(read.messages?.map((message) => message.item_id)).toContain(list.items?.[0]?.item_id);
  });

  test('search respects its named limits', async () => {
    const { verbs, scope, filter, limits } = useArchive();
    const search = await verbs.search(scope, {
      query,
      filter,
      limit: limits.SEARCH_MAX_LIMIT + 1,
    });
    if (search.status !== 'done') throw new Error('Expected search to complete');
    expect(search.hits).toHaveLength(limits.SEARCH_MAX_LIMIT);
    expect(search.pool_capped).toBe(true);
    expect(search.hits.every((hit) => hit.snippet?.includes(query))).toBe(true);
  });

  test('deep answer respects its named limits', async () => {
    const { fake, verbs, scope, filter, limits } = useArchive();
    const answer = await verbs.answer(scope, { question: query, filter, deep_read: true });
    if (answer.status !== 'done') throw new Error('Expected answer to complete');
    expect(answer.coverage.items_considered).toBeLessThanOrEqual(limits.SEARCH_FTS_CANDIDATES);
    expect(answer.coverage.deep_read_sections_read).toBe(limits.DEEP_READ_MAX_SECTIONS);
    expect(answer.coverage.deep_read_truncated).toBe(true);
    expect(fake.getLastAnswerChunks()).toHaveLength(limits.DEEP_READ_MAX_SECTIONS);
    expect(answer.citations).toHaveLength(limits.DEEP_READ_MAX_SECTIONS);
    expect(fake.getLastAnswerChunks().every(({ text }) => text.includes(query))).toBe(true);
  });
});
