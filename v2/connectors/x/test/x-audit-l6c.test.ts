import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnectorHttpRequest, ConnectorHttpResponse } from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { FIXTURE_CFG } from '../../../proving-ground/archive/formats.ts';
import { generateArchive } from '../../../proving-ground/archive/generate.ts';
import { PEOPLE, X_FOLDERS } from '../../../proving-ground/archive/world.ts';
import { beforeAll, expect, test, withTempDir } from '../../../testkit.ts';
import { createXConnector } from '../src/index.ts';

type ArchiveReplay = {
  user_id: string;
  exchanges: {
    request: { method: string; path: string; query?: { pagination_token?: string } };
    response: { status: number; headers: Record<string, string>; body: unknown };
  }[];
};

const OK = 200; // number-ok: HTTP success
const source = createXConnector({ pageSize: 2 });
const firstFolder = X_FOLDERS[0]!;
const secondFolder = X_FOLDERS[1]!;
const SPEECH_PROGRAM = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';
let archive: ArchiveReplay;

beforeAll(async () => {
  archive = await withTempDir('olympus-l6c-', (dir) => {
    const outDir = join(dir, 'archive');
    generateArchive({ seed: 1, outDir, scale: 'small', speechProgram: SPEECH_PROGRAM });
    const raw = readFileSync(join(outDir, 'connectors', 'x-bookmarks.json'), 'utf8');
    return JSON.parse(raw) as ArchiveReplay;
  });
});

function jsonResponse(body: unknown, headers = {}): ConnectorHttpResponse {
  return { outcome: 'ok', status: OK, headers, bodyText: JSON.stringify(body) };
}

function folderPath(id: string): string {
  return `/2/users/${archive.user_id}/bookmarks/folders/${id}`;
}

function replay(req: ConnectorHttpRequest): ConnectorHttpResponse {
  const url = new URL(req.url);
  if (url.pathname === '/2/users/me') {
    const owner = PEOPLE[0]!;
    return jsonResponse({
      data: { id: archive.user_id, name: owner.name, username: owner.xHandle },
    });
  }
  const exchange = archive.exchanges.find(
    ({ request, response }) =>
      response.status === OK &&
      request.method === req.method &&
      request.path === url.pathname &&
      (request.query?.pagination_token ?? null) === url.searchParams.get('pagination_token'),
  );
  if (exchange) {
    return jsonResponse(exchange.response.body, exchange.response.headers);
  }
  if (X_FOLDERS.slice(1).some(({ id }) => url.pathname === folderPath(id))) {
    return jsonResponse({ data: [], meta: { result_count: 0 } });
  }
  throw new Error(`Unexpected fixture request: ${req.method} ${url.pathname}`);
}

async function firstSync() {
  const run = createScriptedConnectorContext('x', {
    partId: 'bookmarks',
    http: source.descriptor.http,
    httpHandler: replay,
  });
  expect((await source.sync(run.ctx)).outcome).toBe('ok');
  const items = run.emittedBatches.flatMap((batch) => batch.items);
  const firstFolderIds = new Set(
    run.emittedBatches
      .flatMap((batch) => batch.folder_members ?? [])
      .filter((entry) => entry.folder_external_id === firstFolder.id)
      .flatMap((entry) => entry.item_external_ids),
  );
  const bookmark = items.find((item) => firstFolderIds.has(item.external_id));
  if (!bookmark) {
    throw new Error('The archive replay must yield a bookmark in the first folder');
  }
  return {
    bookmark,
    cursor: await run.ctx.getCursor(),
    knownExternalIds: new Set(items.map((item) => item.external_id)),
    refreshAt: run.ctx.nowMs() + run.ctx.limits.SYNC_INTERVAL_DAILY_MS,
  };
}

test('N1: a folder page with HTTP 200 and errors reports failure and keeps membership', async () => {
  const { bookmark, cursor, knownExternalIds, refreshAt } = await firstSync();
  const run = createScriptedConnectorContext('x', {
    partId: 'bookmarks',
    http: source.descriptor.http,
    initialCursor: cursor,
    knownExternalIds,
    httpHandler: (req) => {
      if (new URL(req.url).pathname === folderPath(firstFolder.id)) {
        return jsonResponse({
          errors: [
            {
              type: `${FIXTURE_CFG.problemBaseUrl}/resource-not-found`,
              resource_id: bookmark.external_id,
              title: 'Not Found Error',
            },
          ],
        });
      }
      return replay(req);
    },
  });

  const result = await source.sync({ ...run.ctx, nowMs: () => refreshAt });
  const clearedFirstFolder = run.emittedBatches
    .flatMap((batch) => batch.folder_members ?? [])
    .some((entry) => entry.folder_external_id === firstFolder.id && entry.last);
  expect({
    outcome: result.outcome,
    reportedError: Boolean(result.message),
    clearedFirstFolder,
  }).toEqual({ outcome: 'item_bad', reportedError: true, clearedFirstFolder: false });
});

test('N2: joining a folder keeps the stored save date without item rewrites', async () => {
  const { bookmark, cursor, knownExternalIds, refreshAt } = await firstSync();
  const run = createScriptedConnectorContext('x', {
    partId: 'bookmarks',
    http: source.descriptor.http,
    initialCursor: cursor,
    knownExternalIds,
    httpHandler: (req) => {
      if (new URL(req.url).pathname === folderPath(secondFolder.id)) {
        return jsonResponse({ data: [{ id: bookmark.external_id }], meta: { result_count: 1 } });
      }
      return replay(req);
    },
  });

  expect((await source.sync({ ...run.ctx, nowMs: () => refreshAt })).outcome).toBe('ok');
  const rewritten = run.emittedBatches
    .flatMap((batch) => batch.items)
    .find((item) => item.external_id === bookmark.external_id);
  const joined = run.emittedBatches
    .flatMap((batch) => batch.folder_members ?? [])
    .find((entry) => entry.folder_external_id === secondFolder.id && entry.last);
  expect(rewritten).toBeUndefined();
  expect(joined?.item_external_ids).toContain(bookmark.external_id);
  expect(bookmark.saved_at_estimated).toBe(true);
});

test('N3: GET /2/users/me records spend at the published user-read price', async () => {
  const run = createScriptedConnectorContext('x', {
    partId: 'bookmarks',
    http: source.descriptor.http,
    httpHandler: replay,
  });

  const identity = await source.identify!(run.ctx);
  expect(identity.external_account_id).toBe(archive.user_id);
  // X publishes $0.010 per user resource at https://docs.x.com/x-api/getting-started/pricing.
  const userReadMicrousd = 10_000; // number-ok: published user-read price
  const spend = run.spendRecords.reduce((sum, entry) => sum + entry.cost_microusd, 0);
  expect(spend).toBe(userReadMicrousd);
});
