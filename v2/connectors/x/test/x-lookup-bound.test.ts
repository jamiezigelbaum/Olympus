import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectorHttpResponse } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE, PLANTED_FACTS } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import * as X from '../src/index.ts';

const owner = PEOPLE[0]!;

function lookupBound(): number {
  // The namespace import keeps the unbounded replay runnable before the export exists.
  const max = 'X_LOOKUP_MAX_IDS' in X ? X.X_LOOKUP_MAX_IDS : undefined;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max <= 0) {
    throw new Error('The X connector must export a positive integer X_LOOKUP_MAX_IDS');
  }
  return max;
}

function ok(data: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify({ data }) };
}

async function syncLookup(count: number, interrupt = false) {
  return withTempDir('olympus-x-lookup-bound-', async (dir) => {
    const source = X.createXConnector(interrupt ? {} : { pageSize: 1 });
    const cursor = {
      phase: 'lookups',
      ...(interrupt ? { user_id: owner.id } : {}),
      lookup_ids: Array.from({ length: count }, (_, i) => `9100${String(i).padStart(8, '0')}`),
    };
    const path = join(dir, 'lookup-cursor.json');
    await writeFile(path, JSON.stringify(cursor));
    const fixture = JSON.parse(await readFile(path, 'utf8')) as typeof cursor;
    const run = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: source.descriptor.http,
      initialCursor: fixture,
      httpHandler(req, index) {
        const { pathname, searchParams } = new URL(req.url);
        if (pathname === '/2/users/me') return ok({ id: owner.id, name: owner.name });
        if (pathname !== '/2/tweets') throw new Error(`Unexpected fixture request: ${pathname}`);
        // The audited replay lets the first lookup succeed and interrupts the second.
        if (interrupt && index > 0) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: null,
            message: 'Fixture lookup interrupted',
          };
        }
        const ids = searchParams.get('ids')!.split(',');
        return ok(
          ids.map((id) => ({ id, text: PLANTED_FACTS.xFresh1MinFact, author_id: owner.id })),
        );
      },
    });
    const result = await source.sync(run.ctx);
    return { ...run, result, ids: fixture.lookup_ids };
  });
}

test('L6: explicit lookup above the named bound reports an error before any request', async () => {
  const run = await syncLookup(lookupBound() + 1);
  expect(run.httpCalls.length).toBe(0);
  expect(run.committedCursors.length).toBe(0);
  expect(run.result.outcome).toBe('item_bad');
  expect(run.result.message ?? '').toMatch(
    /\b(limit|maximum|bound|at most|too many|exceeds?|X_LOOKUP_MAX_IDS)\b/i,
  );
});

test('L6: every explicit lookup checkpoint stays within the named ID bound', async () => {
  const max = lookupBound();
  const run = await syncLookup(max);
  expect(run.result.outcome).toBe('ok');
  expect(
    run.emittedBatches.flatMap(({ items }) => items.map(({ external_id }) => external_id)).sort(),
  ).toEqual([...run.ids].sort());
  expect(run.committedCursors.length).toBeGreaterThan(0);
  for (const cursor of run.committedCursors) {
    // Count fixture IDs across the serialized cursor, including keys and duplicate copies.
    const retainedIds = JSON.stringify(cursor).match(/9100\d{8}/g) ?? [];
    expect(retainedIds.length).toBeLessThanOrEqual(max);
  }
});

test('L6: explicit lookup of 100,000 IDs stops without a request or checkpoint', async () => {
  const run = await syncLookup(100_000, true);
  expect({ requests: run.httpCalls.length, checkpoints: run.committedCursors.length }).toEqual({
    requests: 0,
    checkpoints: 0,
  });
  expect(run.result.outcome).toBe('item_bad');
});
