import { afterAll, beforeAll, describe, expect, makeTempDir, test } from '../../../../testkit.ts';
import type { ItemAttachmentInfo, StoreChunkWindow } from '../../src/contracts/store.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore, settlePrivate } from './helpers.ts';
import { done, makeArchive, observeStore } from './observed-store.ts';

const count = 300;
const scope = createPrivateReadScope('fan-out');
const term = 'quartzite';
const section = `${term} section\n\n`;
const rootExternalId = 'quarry-ledger';

async function seedArchive(dir: string) {
  const { store, limits } = await openTestStore(dir);
  try {
    const archive = await makeArchive(store);
    const { id: account_id, source } = archive.account;
    const { item_id: root } = await store.upsertItem({
      account_id,
      source,
      external_id: rootExternalId,
      title: 'Quarry ledger',
      media_kind: 'document',
      saved_at: 1,
      extract_status: 'ready',
      body_text: section.repeat(count),
      body_hash: rootExternalId,
      chunks: Array.from({ length: count }, (_, index) => ({
        chunk_index: index,
        start_char: index * section.length,
        end_char: (index + 1) * section.length,
        heading: `Section ${index}`,
        text: section,
        text_hash: `section-${index}`,
        index_version: 'fixture-v1',
      })),
    });
    await settlePrivate(store, root, rootExternalId);
    for (let index = 0; index < count; index += 1) {
      const folder = await store.upsertFolder({
        account_id,
        external_id: `folder-${index}`,
        grouping_kind: 'folder',
        name: `Survey folder ${index}`,
        path: `/survey-${index}`,
      });
      await archive.add({
        body: `Survey dispatch ${index}`,
        item: {
          media_kind: 'text',
          reply_to_external_ids: [rootExternalId],
          folder_ids: [folder.id],
        },
      });
      await archive.add({
        title: `Field attachment ${index}`,
        body: `Survey photograph ${index}`,
        item: { parent_item_id: root },
      });
    }
    return { store, limits, root };
  } catch (error) {
    await store.close();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof seedArchive>>;

describe('300 replies, attachments, chunks and count groups', () => {
  let temp: Awaited<ReturnType<typeof makeTempDir>>;
  let fixture: Fixture;

  beforeAll(async () => {
    temp = await makeTempDir('olympus-verb-fan-out-');
    fixture = await seedArchive(temp.dir);
  });

  afterAll(async () => {
    try {
      await fixture?.store.close();
    } finally {
      await temp?.cleanup();
    }
  });

  function useArchive() {
    const { limits, root, store } = fixture;
    const observed = observeStore(store);
    const models = createFakeModelRouter({ enableEmbed: false });
    const verbs = createVerbs({ store: observed.store, models: models.router, limits });
    return { limits, root, observed, models, verbs };
  }

  function boundsViolations(observed: ReturnType<typeof observeStore>, limits: Fixture['limits']) {
    const violations: string[] = [];
    for (const { method, args } of observed.calls) {
      const [, idsOrQuery, third] = args;
      const check = (name: keyof Fixture['limits'], value: unknown) => {
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 1 ||
          value > limits[name]
        ) {
          violations.push(`${method}: ${name} = ${limits[name]}, got ${value}`);
        }
      };
      if (Array.isArray(idsOrQuery) && idsOrQuery.length > 0) {
        check('TOTAL_MATCHING_CAP', idsOrQuery.length);
      }
      switch (method) {
        case 'getReplyEdges':
          check('READ_MAX_ITEMS', third);
          if (Array.isArray(idsOrQuery) && typeof third === 'number') {
            check('TOTAL_MATCHING_CAP', idsOrQuery.length * third * 2);
          }
          break;
        case 'getItemAttachments':
          if (Array.isArray(idsOrQuery) && idsOrQuery.length > 0) {
            check('LIST_MAX_LIMIT', idsOrQuery.length);
          }
          break;
        case 'getChunksForItem':
          check('LIST_MAX_LIMIT', (third as StoreChunkWindow | undefined)?.limit);
          break;
        case 'getConversationWindow':
          check('READ_MAX_WINDOW_MESSAGES', third);
          break;
        case 'listItems':
        case 'listConversations':
        case 'listFolders':
          check('LIST_MAX_LIMIT', (idsOrQuery as { limit: number }).limit);
          break;
        case 'searchFts':
        case 'searchTitles':
          check('SEARCH_FTS_CANDIDATES', (idsOrQuery as { limit: number }).limit);
          break;
        case 'searchVectors':
          check('SEARCH_VECTOR_CANDIDATES', (idsOrQuery as { limit: number }).limit);
          break;
      }
    }
    for (const { method, result, rows } of observed.reads) {
      if (method === 'getChunksForItem' && rows > limits.LIST_MAX_LIMIT) {
        violations.push(`${method}: returned ${rows} chunks, max ${limits.LIST_MAX_LIMIT}`);
      }
      if (method === 'countItems') {
        const { buckets } = result as Awaited<ReturnType<Fixture['store']['countItems']>>;
        if (buckets.length > limits.LIST_MAX_LIMIT) {
          violations.push(
            `${method}: returned ${buckets.length} buckets, max ${limits.LIST_MAX_LIMIT}`,
          );
        }
      }
      if (method === 'getItemAttachments' && result instanceof Map) {
        for (const entry of result.values() as Iterable<ItemAttachmentInfo>) {
          if (entry.attachments.length > limits.LIST_DEFAULT_LIMIT) {
            violations.push(
              `${method}: returned ${entry.attachments.length} attachments, max ${limits.LIST_DEFAULT_LIMIT}`,
            );
          }
        }
      }
    }
    return violations;
  }

  test('search bounds reply and attachment reads and keeps the full attachment count', async () => {
    const { verbs, observed, limits, root } = useArchive();
    const result = done(await verbs.search(scope, { query: term }));
    const hit = result.hits.find(({ item_id }) => item_id === root);
    expect(hit).toBeDefined();
    const replyCount = hit!.replies_to.filter(({ direction }) => direction === 'reply').length;
    expect({
      bounds: boundsViolations(observed, limits),
      replyCount,
      attachments: hit!.attachment_count,
    }).toEqual({ bounds: [], replyCount: limits.READ_MAX_ITEMS, attachments: count });
  });

  test('list bounds group buckets and keeps the full item count', async () => {
    const { verbs, observed, limits } = useArchive();
    const result = done(
      await verbs.list(scope, { kind: 'count', group_by: 'folder', media_kind: 'text' }),
    );
    expect({
      bounds: boundsViolations(observed, limits),
      buckets: result.counts?.length,
      exact: result.exact_count,
    }).toEqual({ bounds: [], buckets: limits.LIST_MAX_LIMIT, exact: count });
  });

  test('list item cards keep the full attachment count on a bounded store read', async () => {
    const { verbs, observed, limits, root } = useArchive();
    const result = done(await verbs.list(scope, { has_attachment: true }));
    expect(result.items?.find(({ item_id }) => item_id === root)?.attachment_count).toBe(count);
    expect(boundsViolations(observed, limits)).toEqual([]);
  });

  test('read a section uses a chunk window around its span, with bounded attachments', async () => {
    const { verbs, observed, limits, root } = useArchive();
    const start = section.length * 150 + 2;
    const end = start + 2;
    const result = done(
      await verbs.read(scope, {
        span: { item_id: root, start_char: start, end_char: end, widen: 'section' },
      }),
    );
    expect(result.items[0]?.item_id).toBe(root);
    expect(result.items[0]?.heading).toBe('Section 150');
    const attachments = observed.reads
      .filter(({ method }) => method === 'getItemAttachments')
      .flatMap(({ result }) => [...(result as ReadonlyMap<string, ItemAttachmentInfo>).values()])
      .find(({ item_id }) => item_id === root);
    expect(attachments?.attachment_count).toBe(count);
    const windows = observed.calls
      .filter(({ method }) => method === 'getChunksForItem')
      .map(({ args }) => args[2] as StoreChunkWindow | undefined);
    const sectionWindow = windows.some(
      (window) =>
        window?.from_char !== undefined &&
        window.from_char > 0 &&
        window.from_char <= start &&
        window.to_char !== undefined &&
        window.to_char >= end &&
        window.to_char < count * section.length,
    );
    expect({
      bounds: boundsViolations(observed, limits),
      sectionWindow,
      attachments: result.items[0]?.attachments.length,
    }).toEqual({ bounds: [], sectionWindow: true, attachments: limits.LIST_DEFAULT_LIMIT });
  });

  test('deep answer asks only for the sections it can still send', async () => {
    const { verbs, observed, models, limits, root } = useArchive();
    const result = done(
      await verbs.answer(scope, { question: term, item_ids: [root], deep_read: true }),
    );
    const windows = observed.calls.filter(({ method }) => method === 'getChunksForItem');
    const reads = observed.reads.filter(({ method }) => method === 'getChunksForItem');
    expect(windows.length).toBeGreaterThan(0);
    let remaining: number = limits.DEEP_READ_MAX_SECTIONS;
    const perWindowViolations: string[] = [];
    for (const [index, call] of windows.entries()) {
      const requested = (call.args[2] as StoreChunkWindow | undefined)?.limit;
      const returned = reads[index]?.rows ?? 0;
      if (requested === undefined || requested > remaining || returned > requested) {
        perWindowViolations.push(
          `window ${index}: requested ${requested}, returned ${returned}, remaining ${remaining}`,
        );
      }
      remaining -= returned;
    }
    expect({
      bounds: [...boundsViolations(observed, limits), ...perWindowViolations],
      sections: models.getLastAnswerChunks().length,
      truncated: result.coverage.deep_read_truncated,
    }).toEqual({ bounds: [], sections: limits.DEEP_READ_MAX_SECTIONS, truncated: true });
  });
});
