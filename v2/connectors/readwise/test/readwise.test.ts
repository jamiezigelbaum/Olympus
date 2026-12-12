import { DEFAULT_LIMITS, type NormalizedBatch } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { createReadwiseConnector, READWISE_SOURCE_DESCRIPTOR } from '../src/index.ts';

describe('@olympus/connector-readwise (M3)', () => {
  test('syncs paginated Readwise books/highlights with folders, tombstones, and cursor resume', async () => {
    expect(READWISE_SOURCE_DESCRIPTOR.auth.kind).toBe('api_key');
    const conn = createReadwiseConnector({ apiBaseUrl: 'https://readwise.io/api/v2' });
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = {};

    const res = await conn.sync({
      sourceId: 'readwise',
      accountId: 'acct-rw',
      partId: 'highlights',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_000_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      http: async (req) => {
        if (!req.url.includes('pageCursor=p2')) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              nextPageCursor: 'p2',
              results: [
                {
                  user_book_id: 1,
                  title: 'Designing Data-Intensive Applications',
                  author: 'Martin Kleppmann',
                  category: 'books',
                  source_url: 'https://dataintensive.net',
                  highlights: [
                    {
                      id: 10,
                      text: 'Reliability means continuing to work correctly even when things go wrong.',
                      note: 'Core principle',
                      highlighted_at: '2026-01-10T10:00:00Z',
                      updated_at: '2026-01-10T10:05:00Z',
                      tags: [{ name: 'systems' }],
                    },
                  ],
                },
              ],
            }),
          };
        }
        return {
          outcome: 'ok',
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            nextPageCursor: null,
            results: [
              {
                user_book_id: 2,
                title: 'Old Article',
                category: 'articles',
                highlights: [
                  {
                    id: 11,
                    is_deleted: true,
                    updated_at: '2026-01-11T10:00:00Z',
                  },
                ],
              },
            ],
          }),
        };
      },
      emit: async (batch) => {
        batches.push(batch);
        cursor = (batch.cursor ?? {}) as Record<string, unknown>;
        return { accepted: batch.items.length };
      },
    });

    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    expect(batches).toHaveLength(2);
    expect(batches[0]?.items[0]?.title).toContain('Martin Kleppmann');
    expect(batches[0]?.items[0]?.body_text).toContain('Core principle');
    expect(batches[0]?.folders?.[0]?.external_id).toBe('cat:books');
    expect(batches[1]?.items[0]?.status).toBe('deleted');
    expect(typeof cursor.updated_after).toBe('string');
  });
});
