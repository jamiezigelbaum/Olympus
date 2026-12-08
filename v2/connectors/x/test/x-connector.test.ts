// L6 X bookmarks connector tests: L0 conformance suite + LH generated x-bookmarks.json replay.
// Runs on Bun through v2/testkit.ts (zero network calls).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  createConnectorRegistry,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
} from '@olympus/memory-core/conformance/connector';
import { FIXTURE_CFG } from '../../../proving-ground/archive/formats.ts';
import { PEOPLE, PLANTED_FACTS, X_FOLDERS } from '../../../proving-ground/archive/world.ts';
import { X_SOURCE_DESCRIPTOR, createXConnector, xConnector } from '../src/index.ts';

interface LhExchange {
  readonly request: {
    readonly method: string;
    readonly path: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly attempt?: number;
  };
  readonly response: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Record<string, unknown>;
  };
}

interface LhXFixture {
  readonly source_shape_ref: string;
  readonly user_id: string;
  readonly exchanges: readonly LhExchange[];
}

function loadGeneratedLhXFixture(): LhXFixture {
  const outDir = mkdtempSync(join(tmpdir(), 'olympus-l6-lh-'));
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../../proving-ground/archive/generate.ts');
  try {
    const res = spawnSync(process.execPath, [script, '--seed', '42', '--out', outDir, '--scale', 'small'], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`LH generator failed (${String(res.status)}): ${res.stderr || res.stdout}`);
    }
    const raw = readFileSync(join(outDir, 'connectors', 'x-bookmarks.json'), 'utf8');
    return JSON.parse(raw) as LhXFixture;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function makeLhReplayHandler(
  fixture: LhXFixture,
  opts: { readonly includeRateLimitOnFirstPage2?: boolean; readonly extraFolderMembers?: Readonly<Record<string, readonly string[]>> } = {},
): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  const attempts = new Map<string, number>();
  const owner = PEOPLE[0]!;

  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/2/users/me') {
      return {
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ data: { id: fixture.user_id, name: owner.name, username: owner.xHandle } }),
      };
    }

    const folderMatch = /^\/2\/users\/[^/]+\/bookmarks\/folders\/([^/]+)$/.exec(path);
    if (folderMatch && opts.extraFolderMembers?.[folderMatch[1]!]) {
      const ids = opts.extraFolderMembers[folderMatch[1]!]!;
      return {
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ data: ids.map((id) => ({ id })), meta: { result_count: ids.length } }),
      };
    }

    const matches = fixture.exchanges.filter((ex) => {
      if (ex.request.method !== req.method || ex.request.path !== path) return false;
      const expectedQ = ex.request.query ?? {};
      for (const [k, v] of Object.entries(expectedQ)) {
        if (url.searchParams.get(k) !== v) return false;
      }
      if (!('pagination_token' in expectedQ) && url.searchParams.has('pagination_token')) return false;
      return true;
    });

    if (matches.length > 0) {
      const key = `${req.method}:${path}:${url.searchParams.get('pagination_token') ?? ''}`;
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);

      let chosen = matches.find((m) => m.request.attempt === count) ?? matches[matches.length - 1]!;
      if (!opts.includeRateLimitOnFirstPage2 && chosen.response.status === 429) {
        chosen = matches.find((m) => m.response.status === 200) ?? chosen;
      }
      if (chosen.response.status === 429) {
        return {
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
          message: 'Too Many Requests',
        };
      }
      return {
        outcome: 'ok',
        status: chosen.response.status,
        headers: chosen.response.headers,
        bodyText: JSON.stringify(chosen.response.body),
      };
    }

    // Folders xf-102 / xf-103 have no memberships recorded in LH's minimal fixture.
    if (folderMatch) {
      return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify({ data: [], meta: { result_count: 0 } }) };
    }

    return { outcome: 'item_bad', status: 404, message: `No scripted exchange for ${req.method} ${url.pathname}${url.search}` };
  };
}

const lhFixture: LhXFixture = loadGeneratedLhXFixture();

// 1. Official L0 Connector conformance suite (happy path + tombstone path + auth_expired + rate_limited).
runConnectorConformance(
  () => ({
    connector: createXConnector({ pageSize: 2 }),
    script: {
      partId: 'bookmarks',
      expectedMinItems: 4,
      httpHandler: (req) => makeLhReplayHandler(lhFixture)(req),
    },
    tombstoneScript: {
      partId: 'bookmarks',
      initialCursor: {
        user_id: lhFixture.user_id,
        lookup_ids: ['910000000000000001', '700000000000000000'],
      },
      httpHandler: (req) => makeLhReplayHandler(lhFixture)(req),
    },
  }),
  'X bookmarks connector',
);

describe('L6 X bookmarks connector against LH fixtures', () => {
  test('descriptor registers cleanly, declares OAuth 2.0 PKCE + v1 scopes, daily + on_ask freshness, and metered cost', () => {
    const registry = createConnectorRegistry([xConnector.descriptor]);
    expect(registry.find('x')).toBe(X_SOURCE_DESCRIPTOR);
    expect(xConnector.session).toBeUndefined();
    expect(X_SOURCE_DESCRIPTOR.auth.kind).toBe('oauth2');
    if (X_SOURCE_DESCRIPTOR.auth.kind === 'oauth2') {
      expect(X_SOURCE_DESCRIPTOR.auth.pkce).toBe(true);
      expect(X_SOURCE_DESCRIPTOR.auth.scopes).toEqual(['tweet.read', 'users.read', 'bookmark.read', 'offline.access']);
    }
    expect(X_SOURCE_DESCRIPTOR.parts).toHaveLength(1);
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.partId).toBe('bookmarks');
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.freshness).toEqual({
      mode: 'on_ask',
      scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS',
    });
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.costModel).toEqual({
      kind: 'metered',
      bucket: 'x.bookmarks',
      estimated_microusd_per_item: 1_000,
      daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
    });
  });

  test('first sync replays LH fixture with folders, 429 pause-and-resume, monotonic saved_at, rich text, quotes, links, authors, and spend', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const handler = makeLhReplayHandler(lhFixture, { includeRateLimitOnFirstPage2: true });

    // Pass 1: fetches /users/me, paginated folders, folder memberships, bookmarks page 1, then hits 429 on page 2.
    const run1 = createScriptedConnectorContext('x', { partId: 'bookmarks', httpHandler: handler });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.items_emitted).toBe(2);
    expect(res1.retry_after_ms).toBe(DEFAULT_LIMITS.WORK_RETRY_BASE_MS);
    expect(run1.emittedBatches).toHaveLength(1);
    expect(run1.emittedBatches[0]!.folders).toHaveLength(3);
    expect(run1.emittedBatches[0]!.folders!.map((f) => f.name)).toEqual(X_FOLDERS.map((f) => f.name));
    expect(run1.emittedBatches[0]!.done).toBe(false);

    const pausedCursor = await run1.ctx.getCursor();
    expect(pausedCursor.next_token).toBe('bm-p2');
    expect(pausedCursor.user_id).toBe(lhFixture.user_id);

    // Pass 2: resumes from committed cursor without re-fetching /users/me or folders; completes page 2.
    const run2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: pausedCursor,
      httpHandler: handler,
    });
    const res2 = await connector.sync(run2.ctx);
    expect(res2.outcome).toBe('ok');
    expect(res2.items_emitted).toBe(2);
    expect(run2.httpCalls).toHaveLength(1);
    expect(new URL(run2.httpCalls[0]!.url).pathname).toBe(`/2/users/${lhFixture.user_id}/bookmarks`);
    expect(new URL(run2.httpCalls[0]!.url).searchParams.get('pagination_token')).toBe('bm-p2');

    const finalCursor = await run2.ctx.getCursor();
    expect(finalCursor.next_token).toBeUndefined();
    expect(finalCursor.pending_folder_map).toBeUndefined();
    expect(typeof finalCursor.folders_synced_at).toBe('number');
    expect(typeof finalCursor.high_water_ms).toBe('number');

    const allItems: NormalizedItem[] = [
      ...run1.emittedBatches.flatMap((b) => b.items),
      ...run2.emittedBatches.flatMap((b) => b.items),
    ];
    expect(allItems).toHaveLength(4);
    const [fresh, recent, mayaChen, mayaPatel] = allItems as [
      NormalizedItem,
      NormalizedItem,
      NormalizedItem,
      NormalizedItem,
    ];

    // Monotonic save order preserved across pages AND across 429 resume.
    expect(fresh.saved_at).toBeGreaterThan(recent.saved_at);
    expect(recent.saved_at).toBeGreaterThan(mayaChen.saved_at);
    expect(mayaChen.saved_at).toBeGreaterThan(mayaPatel.saved_at);
    for (const item of allItems) {
      expect(item.saved_at_estimated).toBe(false);
      expect(item.status).toBe('live');
      expect(item.body_text).not.toContain(FIXTURE_CFG.shortUrlBase);
    }

    // Full note_tweet text, expanded links, media metadata.
    expect(fresh.body_text).toContain('drops monopole resonance by 14 Hz');
    expect(fresh.body_text).toContain('https://luthier-bench.synthetic.example/notes/spruce-tap-tuning');
    expect(JSON.stringify(fresh.metadata)).toContain('Spruce soundboard resonance plot');

    // Quoted post + quoted links + quoted_author + folder membership preserved.
    expect(recent.body_text).toContain(PLANTED_FACTS.xRecentUrl);
    expect(recent.body_text).toContain('across four 1260 C firings');
    expect(recent.body_text).toContain(PLANTED_FACTS.xRecentQuoteUrl);
    expect(recent.sender?.quoted_author).toBe(`@${PEOPLE[3]!.xHandle}`);
    expect(recent.folder_external_ids).toEqual(['xf-101']);

    // Page-2 item keeps folder membership across 429 resume + author identity (display name + handle).
    expect(mayaChen.folder_external_ids).toEqual(['xf-101']);
    expect(mayaChen.body_text).toContain('alpha-case embrittlement');
    expect(mayaChen.sender?.is_from_me).toBe(false);
    expect(mayaChen.sender?.identities.map((i) => i.kind)).toEqual(['handle', 'provider_id']);
    expect(mayaChen.sender?.identities[0]!.value_norm).toBe(`@${PEOPLE[5]!.xHandle!.toLowerCase()}`);
    expect(mayaChen.sender?.identities[0]!.display_name).toBe(PEOPLE[5]!.name);

    // Every paid call recorded spend at 1_000 microUSD per returned item (0 spend on the 429 call).
    const spendTotal = [...run1.spendRecords, ...run2.spendRecords];
    expect(spendTotal.length).toBeGreaterThanOrEqual(6);
    for (const entry of spendTotal) {
      expect(entry.bucket).toBe('x.bookmarks');
      expect(entry.cost_microusd).toBe(entry.units * 1_000);
    }
  });

  test('incremental sync stops on CONNECTOR_OVERLAP_STOP_ITEMS contiguous known IDs, skips folders, expands short-post t.co URLs, sets is_from_me, and advances saved_at', async () => {
    const connector = createXConnector({ pageSize: 10 });
    const prevHighWater = Date.UTC(2026, 0, 10);
    const knownIds = new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']);
    let page2Called = false;

    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: {
        user_id: 'u-owner-1',
        high_water_ms: prevHighWater,
        folders_synced_at: prevHighWater,
      },
      knownExternalIds: knownIds,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.includes('/folders')) {
          throw new Error('Folder endpoints must not run before SYNC_INTERVAL_DAILY_MS');
        }
        if (url.searchParams.get('pagination_token') === 'should-not-fetch') {
          page2Called = true;
        }
        return {
          outcome: 'ok',
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            data: [
              {
                id: 'new-bm-1',
                text: 'Self-bookmarked note https://t.co/abc123',
                author_id: 'u-owner-1',
                created_at: '2026-01-10T01:00:00Z',
                entities: { urls: [{ url: 'https://t.co/abc123', expanded_url: 'https://example.org/spec', unwound_url: 'https://example.org/spec/full' }] },
              },
              ...[...knownIds].map((id) => ({ id, text: `Known ${id}`, author_id: 'xu-1' })),
            ],
            includes: { users: [{ id: 'u-owner-1', name: 'Nadia Okafor', username: 'nadia_o' }, { id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' }] },
            meta: { result_count: 6, next_token: 'should-not-fetch' },
          }),
        };
      },
    });

    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(1);
    expect(page2Called).toBe(false);
    expect(handle.httpCalls).toHaveLength(1);
    const emitted = handle.emittedBatches[0]!.items[0]!;
    expect(emitted.external_id).toBe('new-bm-1');
    expect(emitted.saved_at).toBeGreaterThan(prevHighWater);
    expect(emitted.body_text).toBe('Self-bookmarked note https://example.org/spec/full');
    expect(emitted.sender?.is_from_me).toBe(true);
    expect(handle.spendRecords).toEqual([{ bucket: 'x.bookmarks', units: 6, cost_microusd: 6_000 }]);
  });

  test('daily folder refresh runs again once SYNC_INTERVAL_DAILY_MS has elapsed', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const staleAt = Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS;
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: { user_id: lhFixture.user_id, high_water_ms: staleAt, folders_synced_at: staleAt },
      httpHandler: makeLhReplayHandler(lhFixture),
    });
    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(handle.httpCalls.some((c) => new URL(c.url).pathname.endsWith('/bookmarks/folders'))).toBe(true);
    expect(handle.emittedBatches[0]!.folders).toHaveLength(3);
  });

  test('deleted post via LH /2/tweets lookup and empty dead stub both emit tombstones; expansion errors do not', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const lhHandler = makeLhReplayHandler(lhFixture);

    // 1. Folder references deleted ID 700000000000000000 (not returned in /bookmarks) -> /2/tweets lookup emits tombstone.
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: [{ id: '910000000000000002' }, { id: '700000000000000000' }],
              meta: { result_count: 2 },
            }),
          };
        }
        if (url.pathname === '/2/tweets' && url.searchParams.get('ids') === '700000000000000000') {
          const lhTweetsEx = lhFixture.exchanges.find((e) => e.request.path === '/2/tweets')!;
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({ data: [], errors: lhTweetsEx.response.body.errors }),
          };
        }
        return lhHandler(req);
      },
    });

    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    const items = handle.emittedBatches.flatMap((b) => b.items);
    const tombstone = items.find((i) => i.external_id === '700000000000000000');
    expect(tombstone).toBeDefined();
    expect(tombstone!.status).toBe('deleted');
    expect(tombstone!.body_text).toBeNull();
    expect(tombstone!.folder_external_ids).toEqual(['xf-101']);

    // 2. Empty dead-stub row in /bookmarks data[] emits tombstone; referenced_tweets.id expansion error does not.
    const stubHandle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: { user_id: 'u-owner-1', folders_synced_at: Date.UTC(2026, 0, 10) },
      httpHandler: () => ({
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          data: [
            { id: '700000000000000001' },
            { id: '910000000000000099', text: 'Post quoting a deleted tweet', referenced_tweets: [{ type: 'quoted', id: '99999' }] },
          ],
          errors: [
            { resource_id: '99999', parameter: 'referenced_tweets.id', title: 'Not Found Error', type: 'https://api.x.com/2/problems/resource-not-found' },
          ],
          meta: { result_count: 2 },
        }),
      }),
    });

    const stubRes = await connector.sync(stubHandle.ctx);
    expect(stubRes.outcome).toBe('ok');
    const stubItems = stubHandle.emittedBatches.flatMap((b) => b.items);
    expect(stubItems.map((i) => [i.external_id, i.status])).toEqual([
      ['700000000000000001', 'deleted'],
      ['910000000000000099', 'live'],
    ]);
    expect(stubItems.find((i) => i.external_id === '99999')).toBeUndefined();
  });

  test('expired token propagates auth_expired with zero spend and zero emitted items', async () => {
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'OAuth token expired' }),
    });
    const res = await xConnector.sync(handle.ctx);
    expect(res.outcome).toBe('auth_expired');
    expect(res.items_emitted).toBe(0);
    expect(handle.emittedBatches).toHaveLength(0);
    expect(handle.spendRecords).toHaveLength(0);
  });

  test('B7: replays LH generated connectors/x-bookmarks.json file directly', () => {
    expect(lhFixture.source_shape_ref).toContain('x-bookmarks');
    expect(lhFixture.exchanges.length).toBeGreaterThanOrEqual(7);
  });

  test('B1: daily folder refresh reconciles folder additions (in-walk and beyond overlap), removals, and skips unchanged known items', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);

    // Day 1: initial sync indexes all 4 bookmarks; recent (..002) and mayaChen (..3000) are in xf-101.
    const day1 = createScriptedConnectorContext('x', { partId: 'bookmarks', httpHandler: baseHandler });
    const day1Res = await connector.sync(day1.ctx);
    expect(day1Res.outcome).toBe('ok');
    const day1Cursor = await day1.ctx.getCursor();
    const knownAll = new Set(['910000000000000001', '910000000000000002', '910000000000003000', '910000000000003100', 'k-old-1', 'k-old-2', 'k-old-3', 'k-old-4', 'k-old-5', 'k-deep-ai']);

    // Day 2: owner adds already-known fresh (..001, seen on bookmark walk) AND k-deep-ai (beyond overlap stop)
    // to xf-101, and removes mayaChen (..3000) from xf-101.
    const staleCursor = {
      ...day1Cursor,
      folders_synced_at: Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS,
    };
    let page2Fetched = false;
    const day2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: staleCursor,
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: [{ id: '910000000000000001' }, { id: '910000000000000002' }, { id: 'k-deep-ai' }],
              meta: { result_count: 3 },
            }),
          };
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks`) {
          if (url.searchParams.has('pagination_token')) page2Fetched = true;
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: [
                { id: '910000000000000001', text: 'Fresh spruce note', author_id: 'xu-1' },
                { id: '910000000000000002', text: 'Recent kiln note', author_id: 'xu-2' },
                { id: 'k-old-1', text: 'Old 1', author_id: 'xu-1' },
                { id: 'k-old-2', text: 'Old 2', author_id: 'xu-1' },
                { id: 'k-old-3', text: 'Old 3', author_id: 'xu-1' },
              ],
              includes: { users: [{ id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' }, { id: 'xu-2', name: 'Zoë Laurent', username: 'zoe_l' }] },
              meta: { result_count: 5, next_token: 'unreached-page-2' },
            }),
          };
        }
        if (url.pathname === '/2/tweets') {
          const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: ids.map((id) => ({ id, text: `Resolved ${id}`, author_id: 'xu-1' })),
              includes: { users: [{ id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' }] },
            }),
          };
        }
        return baseHandler(req);
      },
    });
    const day2Res = await connector.sync(day2.ctx);
    expect(day2Res.outcome).toBe('ok');
    expect(page2Fetched).toBe(false);
    const day2Items = day2.emittedBatches.flatMap((b) => b.items);
    const byId = new Map(day2Items.map((i) => [i.external_id, i]));
    // Known bookmark added to AI folder (in-walk) MUST be emitted with ['xf-101'].
    expect(byId.get('910000000000000001')?.folder_external_ids).toEqual(['xf-101']);
    // Known bookmark added to AI folder beyond overlap stop MUST be reconciled via /2/tweets.
    expect(byId.get('k-deep-ai')?.folder_external_ids).toEqual(['xf-101']);
    // Known bookmark removed from AI folder MUST be emitted with [] so the store clears membership.
    expect(byId.get('910000000000003000')?.folder_external_ids).toEqual([]);
    // Unchanged known bookmark (..002) MUST NOT be re-emitted.
    expect(byId.has('910000000000000002')).toBe(false);

    // Day 3: another daily refresh with NO folder changes emits 0 known items and makes 0 /2/tweets calls.
    const day2Cursor = await day2.ctx.getCursor();
    const day3 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: {
        ...day2Cursor,
        folders_synced_at: Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS,
      },
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: [{ id: '910000000000000001' }, { id: '910000000000000002' }, { id: 'k-deep-ai' }],
              meta: { result_count: 3 },
            }),
          };
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks`) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              data: ['910000000000000001', '910000000000000002', 'k-old-1', 'k-old-2', 'k-old-3'].map((id) => ({
                id,
                text: `Known ${id}`,
                author_id: 'xu-1',
              })),
              meta: { result_count: 5 },
            }),
          };
        }
        if (url.pathname === '/2/tweets') {
          throw new Error('Must not call /2/tweets when no folder memberships changed');
        }
        return baseHandler(req);
      },
    });
    const day3Res = await connector.sync(day3.ctx);
    expect(day3Res.outcome).toBe('ok');
    expect(day3Res.items_emitted).toBe(0);
  });

  test('B2: /2/tweets 429 retry resumes lookup phase without restarting walk and preserves monotonic saved_at across single and multi-chunk lookups', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);
    let tweetsAttempt = 0;

    // Folder xf-101 includes 3 folder-only posts (2 chunks with pageSize=2): chunk 1 hits 429 once, chunk 2 hits 429 once.
    const handler = (req: ConnectorHttpRequest): ConnectorHttpResponse => {
      const url = new URL(req.url);
      if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
        return {
          outcome: 'ok',
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            data: [{ id: '910000000000000002' }, { id: 'fold-only-1' }, { id: 'fold-only-2' }, { id: 'fold-only-3' }],
            meta: { result_count: 4 },
          }),
        };
      }
      if (url.pathname === '/2/tweets') {
        tweetsAttempt += 1;
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        // Fail attempt 1 (chunk 1) and attempt 3 (chunk 2) with 429.
        if (tweetsAttempt === 1 || tweetsAttempt === 3) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
            message: 'Too Many Requests on /2/tweets',
          };
        }
        return {
          outcome: 'ok',
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            data: ids.map((id) => ({ id, text: `Folder-only post ${id}`, author_id: 'xu-1' })),
            includes: { users: [{ id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' }] },
          }),
        };
      }
      return baseHandler(req);
    };

    // Pass 1: completes bookmark walk (4 items), then hits 429 on /2/tweets chunk 1.
    const run1 = createScriptedConnectorContext('x', { partId: 'bookmarks', httpHandler: handler });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.items_emitted).toBe(4);
    const lastWalkItem = run1.emittedBatches.flatMap((b) => b.items).at(-1)!;

    // Pass 2: resumes straight into /2/tweets chunk 1 (no /bookmarks or /folders re-fetch), then hits 429 on chunk 2.
    const run2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: await run1.ctx.getCursor(),
      httpHandler: handler,
    });
    const res2 = await connector.sync(run2.ctx);
    expect(res2.outcome).toBe('rate_limited');
    expect(res2.items_emitted).toBe(2);
    expect(run2.httpCalls.every((c) => new URL(c.url).pathname === '/2/tweets')).toBe(true);
    const chunk1Items = run2.emittedBatches.flatMap((b) => b.items);
    expect(chunk1Items.map((i) => i.external_id)).toEqual(['fold-only-1', 'fold-only-2']);
    expect(chunk1Items[0]!.saved_at).toBeLessThan(lastWalkItem.saved_at);
    expect(chunk1Items[1]!.saved_at).toBeLessThan(chunk1Items[0]!.saved_at);
    expect(chunk1Items[0]!.folder_external_ids).toEqual(['xf-101']);

    // Pass 3: resumes straight into /2/tweets chunk 2 and finishes cleanly with strictly decreasing saved_at.
    const run3 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      initialCursor: await run2.ctx.getCursor(),
      httpHandler: handler,
    });
    const res3 = await connector.sync(run3.ctx);
    expect(res3.outcome).toBe('ok');
    expect(res3.items_emitted).toBe(1);
    expect(run3.httpCalls).toHaveLength(1);
    expect(new URL(run3.httpCalls[0]!.url).pathname).toBe('/2/tweets');
    const chunk2Item = run3.emittedBatches.flatMap((b) => b.items)[0]!;
    expect(chunk2Item.external_id).toBe('fold-only-3');
    expect(chunk2Item.saved_at).toBeLessThan(chunk1Items[1]!.saved_at);
    expect(chunk2Item.folder_external_ids).toEqual(['xf-101']);
    const doneCursor = await run3.ctx.getCursor();
    expect(doneCursor.lookup_ids).toBeUndefined();
    expect(doneCursor.phase).toBeUndefined();
    expect(typeof doneCursor.folders_synced_at).toBe('number');
  });
});
