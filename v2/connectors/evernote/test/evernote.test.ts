import { DEFAULT_LIMITS, type NormalizedBatch } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { createEvernoteConnector, stripEnmlToText } from '../src/index.ts';

describe('@olympus/connector-evernote (M3)', () => {
  test('strips ENML and syncs notebooks, notes, tombstones, and USN cursor', async () => {
    expect(
      stripEnmlToText('<en-note><div>Hello &amp; <b>world</b></div><p>Line 2</p></en-note>'),
    ).toBe('Hello & world\nLine 2');
    const conn = createEvernoteConnector({ apiBaseUrl: 'https://www.evernote.com/api/v1' });
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = {};

    const res = await conn.sync({
      sourceId: 'evernote',
      accountId: 'acct-en',
      partId: 'notes',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_000_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      http: async () => ({
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          high_water_usn: 42,
          notebooks: [{ guid: 'nb-1', name: 'Research' }],
          notes: [
            {
              guid: 'note-1',
              title: 'Field Notes',
              content: '<en-note><div>Key finding</div></en-note>',
              notebookGuid: 'nb-1',
              created: 1_700_000_000_000,
              updated: 1_700_000_001_000,
              tagNames: ['science'],
            },
            {
              guid: 'note-2',
              title: 'Removed',
              deleted: 1_700_000_002_000,
            },
          ],
        }),
      }),
      emit: async (b) => {
        batches.push(b);
        cursor = (b.cursor ?? {}) as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    });

    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    expect(batches[0]?.folders?.[0]?.grouping_kind).toBe('notebook');
    expect(batches[0]?.items[0]?.body_text).toBe('Key finding\n\nTags: science');
    expect(batches[0]?.items[1]?.status).toBe('deleted');
    expect(cursor).toEqual({ high_water_usn: 42 });
  });

  test('Wave 2: chunks batches to PUSH_BATCH_MAX_ITEMS, pins after_usn during pagination, preserves retry_after_ms, and guards identify JSON', async () => {
    const conn = createEvernoteConnector({ apiBaseUrl: 'https://www.evernote.com/api/v1' });
    const seenUrls: string[] = [];
    const batches: NormalizedBatch[] = [];
    let cursor: Record<string, unknown> = { high_water_usn: 10 };

    const res = await conn.sync({
      sourceId: 'evernote',
      accountId: 'acct-en2',
      partId: 'notes',
      limits: { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 2 },
      signal: new AbortController().signal,
      nowMs: () => 1_700_000_000_000,
      getCursor: async () => cursor,
      isKnownExternalId: async () => false,
      http: async (req) => {
        seenUrls.push(req.url);
        if (!req.url.includes('cursor=p2')) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              high_water_usn: 50,
              next_cursor: 'p2',
              notebooks: [
                { guid: 'nb-1', name: 'N1' },
                { guid: 'nb-2', name: 'N2' },
                { guid: 'nb-3', name: 'N3' },
              ],
              notes: [
                { guid: 'n1', title: 'T1', content: 'A' },
                { guid: 'n2', title: 'T2', content: 'B' },
                { guid: 'n3', title: 'T3', content: 'C' },
              ],
            }),
          };
        }
        return {
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: 12_000,
          message: 'Too many requests',
        };
      },
      emit: async (b) => {
        batches.push(b);
        if (b.cursor) cursor = b.cursor as Record<string, unknown>;
        return { accepted: b.items.length };
      },
    });

    expect(res.outcome).toBe('rate_limited');
    expect(res.retry_after_ms).toBe(12_000);
    expect(res.items_emitted).toBe(3);
    expect(batches.every((b) => (b.folders?.length ?? 0) <= 2 && b.items.length <= 2)).toBe(true);
    // Page 2 query stayed pinned to starting after_usn=10 rather than advancing to 50 mid-pagination.
    expect(seenUrls[1]).toContain('after_usn=10');
    expect(cursor).toEqual({ high_water_usn: 10, pending_high_water_usn: 50, page_cursor: 'p2' });

    await expect(
      conn.identify!({
        sourceId: 'evernote',
        accountId: 'acct-en2',
        partId: 'notes',
        limits: DEFAULT_LIMITS,
        signal: new AbortController().signal,
        nowMs: () => 1_700_000_000_000,
        getCursor: async () => ({}),
        isKnownExternalId: async () => false,
        http: async () => ({ outcome: 'ok', status: 200, headers: {}, bodyText: '{not-json' }),
        emit: async () => ({ accepted: 0 }),
      }),
    ).rejects.toThrow('Invalid Evernote user JSON');
  });
});
