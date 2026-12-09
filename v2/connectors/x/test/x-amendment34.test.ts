import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  DEFAULT_LIMITS,
} from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE, PLANTED_FACTS, X_FOLDERS } from '../../../proving-ground/archive/world.ts';
import { beforeAll, expect, test, withTempDir } from '../../../testkit.ts';
import * as X from '../src/index.ts';

type OkResponse = Extract<ConnectorHttpResponse, { outcome: 'ok' }>;
type CallKind = keyof typeof X.X_COST_MICROUSD_BY_CALL;
type Reply = { data: readonly object[] | object; errors?: readonly object[] };

const { owned_read, post_lookup, user_read } = X.X_COST_MICROUSD_BY_CALL;
const pageSize = 3;
const ownerId = 'u-amendment34';
const bookmarksPath = `/2/users/${ownerId}/bookmarks`;
const foldersPath = `${bookmarksPath}/folders`;
const mePath = '/2/users/me';
const lookupPath = '/2/tweets';
const signedHttp = { signed: ['https://api.x.com'] };

function okJson(body: Reply): OkResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

function postIds(req: ConnectorHttpRequest): string[] {
  return new URL(req.url).searchParams.get('ids')?.split(',') ?? [];
}

function allowLegacyConnector(ctx: ReturnType<typeof createScriptedConnectorContext>['ctx']) {
  // Let the old connector finish so the assertions see its requests and the spine's bookings.
  // Legacy accounting does not contribute to the fake HTTP's spendRecords.
  return { ...ctx, recordSpend: async () => {} };
}

async function syncArchive() {
  const author = PEOPLE[0]!;
  const folder = X_FOLDERS[0]!;
  const archive = {
    user: { id: ownerId, username: author.xHandle, name: author.name },
    folder,
    bookmark: { id: '910000000000000001', text: PLANTED_FACTS.xFresh1MinFact, author_id: ownerId },
    folderOnly: { id: '910000000000000002', text: PLANTED_FACTS.xRecentUrl, author_id: ownerId },
    unavailableId: '910000000000000003',
  };
  return withTempDir('olympus-x-a34-', async (dir) => {
    const fixturePath = join(dir, 'x-bookmarks.json');
    await writeFile(fixturePath, JSON.stringify(archive));
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as typeof archive;
    const replies = new Map<string, { kind: CallKind; body: Reply }>([
      [mePath, { kind: 'user_read', body: { data: fixture.user } }],
      [foldersPath, { kind: 'owned_read', body: { data: [fixture.folder] } }],
      [
        `${foldersPath}/${fixture.folder.id}`,
        {
          kind: 'owned_read',
          body: { data: [{ id: fixture.folderOnly.id }, { id: fixture.unavailableId }] },
        },
      ],
      [bookmarksPath, { kind: 'owned_read', body: { data: [fixture.bookmark] } }],
    ]);
    const exchanges: { req: ConnectorHttpRequest; answer: OkResponse; units: number }[] = [];
    let answeredCost = 0;
    const run = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: signedHttp,
      initialCursor: { lookup_ids: [fixture.folderOnly.id, fixture.unavailableId] },
      httpHandler: (req) => {
        const path = new URL(req.url).pathname;
        const reply =
          path === lookupPath
            ? {
                kind: 'post_lookup' as const,
                body: {
                  data: postIds(req).includes(fixture.folderOnly.id) ? [fixture.folderOnly] : [],
                  errors: postIds(req).includes(fixture.unavailableId)
                    ? [{ resource_id: fixture.unavailableId, title: 'Not Found Error' }]
                    : [],
                },
              }
            : replies.get(path);
        if (!reply) throw new Error(`Unexpected fixture request: ${req.url}`);

        const answer = okJson(reply.body);
        const units = Array.isArray(reply.body.data) ? reply.body.data.length : 1;
        answeredCost += units * X.X_COST_MICROUSD_BY_CALL[reply.kind];
        exchanges.push({ req, answer, units });
        return answer;
      },
    });
    const result = await X.createXConnector({ pageSize }).sync(allowLegacyConnector(run.ctx));
    expect(result.outcome).toBe('ok');
    expect(run.emittedBatches.at(-1)?.done).toBe(true);
    return { exchanges, answeredCost, spendRecords: run.spendRecords };
  });
}

let sync: Awaited<ReturnType<typeof syncArchive>>;
beforeAll(async () => {
  sync = await syncArchive();
});

const paidCalls = [
  { name: 'users/me', path: mePath, price: user_read, maxUnits: () => 1 },
  { name: 'a bookmarks page', path: bookmarksPath, price: owned_read, maxUnits: () => pageSize },
  { name: 'a folders page', path: foldersPath, price: owned_read, maxUnits: () => pageSize },
  {
    name: 'a lookup',
    path: lookupPath,
    price: post_lookup,
    maxUnits: (req: ConnectorHttpRequest) => postIds(req).length,
  },
];

for (const { name, path, price, maxUnits } of paidCalls) {
  test(`A34: ${name} declares its maximum and bills returned resources`, () => {
    const calls = sync.exchanges.filter(({ req }) => new URL(req.url).pathname === path);
    expect(calls.length).toBeGreaterThan(0);
    for (const { req, answer, units } of calls) {
      expect(req.spend?.max_cost_microusd).toBe(maxUnits(req) * price);
      expect(req.spend?.billed?.(answer)).toEqual({ units, cost_microusd: units * price });
      if (price === owned_read) {
        expect(new URL(req.url).searchParams.get('max_results')).toBe(String(pageSize));
        expect(req.spend?.billed?.(okJson({ data: [] }))).toEqual({ units: 0, cost_microusd: 0 });
      }
    }
  });
}

test('A34: a successful lookup with no returned posts bills zero', () => {
  const lookup = sync.exchanges.find(({ req }) => new URL(req.url).pathname === lookupPath);
  expect(lookup).toBeDefined();
  const unavailable = postIds(lookup!.req).map((id) => ({
    resource_id: id,
    title: 'Not Found Error',
  }));
  const answer = okJson({ data: [], errors: unavailable });
  expect(lookup!.req.spend?.billed?.(answer)).toEqual({ units: 0, cost_microusd: 0 });
});

test('A34: lookup batches obey the named limit and reserve at most $0.05', async () => {
  const dailyCap = DEFAULT_LIMITS.X_BOOKMARKS_DAILY_CAP_MICROUSD;
  // The brief says a small part of the day cap. Use one tenth of the $0.50 cap.
  const maxLookupCost = dailyCap / 10;
  const lookupIds = Array.from({ length: dailyCap / post_lookup + 1 }, (_, i) => String(i + 1));
  const run = createScriptedConnectorContext('x', {
    partId: 'bookmarks',
    http: signedHttp,
    initialCursor: { user_id: ownerId, phase: 'lookups', lookup_ids: lookupIds },
    httpHandler: () => okJson({ data: [] }),
  });
  const result = await X.xConnector.sync(allowLegacyConnector(run.ctx));
  expect(result.outcome).toBe('ok');
  expect(run.httpCalls.every((req) => new URL(req.url).pathname === lookupPath)).toBe(true);
  const batches = run.httpCalls.map(postIds);
  expect(batches.flat()).toEqual(lookupIds);
  expect(Math.max(...batches.map((ids) => ids.length * post_lookup))).toBeLessThanOrEqual(
    maxLookupCost,
  );

  // The dedicated constant is introduced by the connector fix. A namespace import
  // lets this test run on the old head, where the export is absent.
  const batchSize = 'X_LOOKUP_BATCH_SIZE' in X ? X.X_LOOKUP_BATCH_SIZE : undefined;
  if (typeof batchSize !== 'number')
    throw new Error('Export X_LOOKUP_BATCH_SIZE from the connector');
  expect(Number.isInteger(batchSize) && batchSize > 0).toBe(true);
  expect(batchSize * post_lookup).toBeLessThanOrEqual(maxLookupCost);
  for (const ids of batches) expect(ids.length).toBeLessThanOrEqual(batchSize);
});

test('A34: total spend booked by HTTP equals the resources returned over a whole sync', () => {
  const total = sync.spendRecords.reduce((sum, entry) => sum + entry.cost_microusd, 0);
  expect(total).toBe(sync.answeredCost);
});

test('A21: the X descriptor signs only https://api.x.com', () => {
  expect(X.xConnector.descriptor.http).toEqual(signedHttp);
});

test('A34: the X descriptor omits estimated_microusd_per_item', () => {
  const bookmarks = X.xConnector.descriptor.parts.find(({ partId }) => partId === 'bookmarks');
  expect(bookmarks?.costModel.kind).toBe('metered');
  expect('estimated_microusd_per_item' in bookmarks!.costModel).toBe(false);
});
