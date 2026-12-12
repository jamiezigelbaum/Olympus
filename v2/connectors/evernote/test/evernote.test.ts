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
});
