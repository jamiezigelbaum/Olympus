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
import {
  X_COST_MICROUSD_BY_CALL,
  X_LOOKUP_BATCH_SIZE,
  X_SOURCE_DESCRIPTOR,
  createXConnector,
  xConnector,
} from '../src/index.ts';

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

function okJson(body: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

const SPEECH_PROGRAM = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';

function loadGeneratedLhXFixture(): LhXFixture {
  const parentDir = mkdtempSync(join(tmpdir(), 'olympus-l6-lh-'));
  const outDir = join(parentDir, 'archive');
  const here = dirname(fileURLToPath(import.meta.url));
  const script = resolve(here, '../../../proving-ground/archive/generate.ts');
  try {
    const args = [
      script,
      '--seed',
      '42',
      '--out',
      outDir,
      '--speech-program',
      SPEECH_PROGRAM,
      '--scale',
      'small',
    ];
    const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`LH generator failed (${String(res.status)}): ${res.stderr || res.stdout}`);
    }
    const raw = readFileSync(join(outDir, 'connectors', 'x-bookmarks.json'), 'utf8');
    return JSON.parse(raw) as LhXFixture;
  } finally {
    rmSync(parentDir, { recursive: true, force: true });
  }
}

function makeLhReplayHandler(
  fixture: LhXFixture,
  opts: {
    readonly includeRateLimitOnFirstPage2?: boolean;
    readonly extraFolderMembers?: Readonly<Record<string, readonly string[]>>;
  } = {},
): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  const attempts = new Map<string, number>();
  const owner = PEOPLE[0]!;

  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/2/users/me') {
      return okJson({
        data: { id: fixture.user_id, name: owner.name, username: owner.xHandle },
      });
    }

    const folderMatch = /^\/2\/users\/[^/]+\/bookmarks\/folders\/([^/]+)$/.exec(path);
    if (folderMatch && opts.extraFolderMembers?.[folderMatch[1]!]) {
      const ids = opts.extraFolderMembers[folderMatch[1]!]!;
      return okJson({ data: ids.map((id) => ({ id })), meta: { result_count: ids.length } });
    }

    const matches = fixture.exchanges.filter((ex) => {
      if (ex.request.method !== req.method || ex.request.path !== path) {
        return false;
      }
      const expectedQ = ex.request.query ?? {};
      for (const [k, v] of Object.entries(expectedQ)) {
        const got = url.searchParams.get(k);
        if (got === v) continue;
        if (
          got &&
          (k === 'expansions' ||
            k === 'tweet.fields' ||
            k === 'user.fields' ||
            k === 'media.fields')
        ) {
          const gotSet = new Set(got.split(','));
          if (v.split(',').every((token) => gotSet.has(token))) continue;
        }
        return false;
      }
      if (!('pagination_token' in expectedQ) && url.searchParams.has('pagination_token')) {
        return false;
      }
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
      return okJson({ data: [], meta: { result_count: 0 } });
    }

    return {
      outcome: 'item_bad',
      status: 404,
      message: `No scripted exchange for ${req.method} ${url.pathname}${url.search}`,
    };
  };
}

const lhFixture: LhXFixture = loadGeneratedLhXFixture();

// 1. Official L0 Connector conformance suite (happy path, tombstone, auth/429, A8 limits).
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
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({
        partId: 'bookmarks',
        initialCursor: {
          user_id: 'u-owner-1',
          high_water_ms: Date.UTC(2026, 0, 9),
          folders_synced_at: Date.UTC(2026, 0, 10),
        },
        knownExternalIds: new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']),
        httpHandler: (req) => {
          const url = new URL(req.url);
          if (url.searchParams.get('pagination_token') === 'p2') {
            return okJson({
              data: [
                { id: 'new-2', text: 'Page 2 new post', author_id: 'xu-1' },
                { id: 'k-3', text: 'Known 3', author_id: 'xu-1' },
                { id: 'k-4', text: 'Known 4', author_id: 'xu-1' },
                { id: 'k-5', text: 'Known 5', author_id: 'xu-1' },
              ],
              meta: { result_count: 4 },
            });
          }
          return okJson({
            data: [
              { id: 'new-1', text: 'Page 1 new post', author_id: 'xu-1' },
              { id: 'k-1', text: 'Known 1', author_id: 'xu-1' },
              { id: 'k-2', text: 'Known 2', author_id: 'xu-1' },
            ],
            meta: { result_count: 3, next_token: 'p2' },
          });
        },
      }),
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(1);
        expect(overridden.handle.httpCalls).toHaveLength(1);
        expect(baseline.result.outcome).toBe('ok');
        expect(baseline.result.items_emitted).toBe(2);
        expect(baseline.handle.httpCalls).toHaveLength(2);
      },
    },
  }),
  'X bookmarks connector',
);

describe('L6 X bookmarks connector against LH fixtures', () => {
  test('descriptor registers cleanly with OAuth 2.0 PKCE, v1 scopes, and metered cost', () => {
    const registry = createConnectorRegistry([xConnector.descriptor]);
    expect(registry.find('x')).toBe(X_SOURCE_DESCRIPTOR);
    expect(xConnector.session).toBeUndefined();
    expect(X_SOURCE_DESCRIPTOR.auth.kind).toBe('oauth2');
    if (X_SOURCE_DESCRIPTOR.auth.kind === 'oauth2') {
      expect(X_SOURCE_DESCRIPTOR.auth.pkce).toBe(true);
      expect(X_SOURCE_DESCRIPTOR.auth.scopes).toEqual([
        'tweet.read',
        'users.read',
        'bookmark.read',
        'offline.access',
      ]);
    }
    expect(X_SOURCE_DESCRIPTOR.parts).toHaveLength(2);
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.partId).toBe('bookmarks');
    expect(X_SOURCE_DESCRIPTOR.parts[1]!.partId).toBe('posts');
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.freshness).toEqual({
      mode: 'on_ask',
      scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS',
    });
    expect(X_SOURCE_DESCRIPTOR.http).toEqual({
      signed: ['https://api.x.com'],
      open: ['https://pbs.twimg.com'],
    });
    expect(X_SOURCE_DESCRIPTOR.capabilities.children).toBe(true);
    expect(X_SOURCE_DESCRIPTOR.parts[1]!.recordKind).toBe('text');
    expect(X_SOURCE_DESCRIPTOR.parts[0]!.costModel).toEqual({
      kind: 'metered',
      bucket: 'x.bookmarks',
      daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
    });
    expect(X_SOURCE_DESCRIPTOR.parts[1]!.costModel).toEqual({
      kind: 'metered',
      bucket: 'x.posts',
      daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
    });
  });

  test('replays LH x-bookmarks.json with folders, 429 resume, rich fields, and spend', async () => {
    expect(lhFixture.source_shape_ref).toContain('x-bookmarks');
    expect(lhFixture.exchanges.length).toBeGreaterThanOrEqual(7);

    const connector = createXConnector({ pageSize: 2 });
    const handler = makeLhReplayHandler(lhFixture, { includeRateLimitOnFirstPage2: true });

    // Pass 1: fetches /users/me and bookmarks page 1, then hits 429 on page 2.
    const run1 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: handler,
    });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.items_emitted).toBe(2);
    expect(res1.retry_after_ms).toBe(DEFAULT_LIMITS.WORK_RETRY_BASE_MS);
    expect(run1.emittedBatches).toHaveLength(1);
    expect(run1.emittedBatches[0]!.done).toBe(false);

    const pausedCursor = await run1.ctx.getCursor();
    expect(pausedCursor.next_token).toBe('bm-p2');
    expect(pausedCursor.user_id).toBe(lhFixture.user_id);

    // Pass 2: resumes bookmarks page 2 without re-fetching /users/me, then runs the folder pass.
    const run2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: pausedCursor,
      httpHandler: handler,
    });
    const res2 = await connector.sync(run2.ctx);
    expect(res2.outcome).toBe('ok');
    expect(res2.items_emitted).toBe(2);
    expect(new URL(run2.httpCalls[0]!.url).pathname).toBe(
      `/2/users/${lhFixture.user_id}/bookmarks`,
    );
    expect(new URL(run2.httpCalls[0]!.url).searchParams.get('pagination_token')).toBe('bm-p2');
    expect(run2.httpCalls.some((c) => new URL(c.url).pathname === '/2/users/me')).toBe(false);
    const emittedFolders = run2.emittedBatches.flatMap((b) => b.folders ?? []);
    expect(emittedFolders).toHaveLength(3);
    expect(emittedFolders.map((f) => f.name)).toEqual(X_FOLDERS.map((f) => f.name));

    const finalCursor = await run2.ctx.getCursor();
    expect(finalCursor.next_token).toBeUndefined();
    expect(finalCursor.known_folder_map).toBeUndefined();
    expect(finalCursor.known_saved_at).toBeUndefined();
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

    // Monotonic save order preserved across pages AND across 429 resume (all estimated).
    expect(fresh.saved_at).toBeGreaterThan(recent.saved_at);
    expect(recent.saved_at).toBeGreaterThan(mayaChen.saved_at);
    expect(mayaChen.saved_at).toBeGreaterThan(mayaPatel.saved_at);
    for (const item of allItems) {
      expect(item.saved_at_estimated).toBe(true);
      expect(item.folder_external_ids).toBeUndefined();
      expect(item.status).toBe('live');
      expect(item.body_text).not.toContain(FIXTURE_CFG.shortUrlBase);
    }

    // Full note_tweet text, expanded links, media metadata.
    expect(fresh.body_text).toContain('drops monopole resonance by 14 Hz');
    expect(fresh.body_text).toContain(
      'https://luthier-bench.synthetic.example/notes/spruce-tap-tuning',
    );
    expect(JSON.stringify(fresh.metadata)).toContain('Spruce soundboard resonance plot');

    // Quoted post + quoted links + quoted_author + folder membership through folder_members door.
    expect(recent.body_text).toContain(PLANTED_FACTS.xRecentUrl);
    expect(recent.body_text).toContain('across four 1260 C firings');
    expect(recent.body_text).toContain(PLANTED_FACTS.xRecentQuoteUrl);
    expect(recent.sender?.quoted_author).toBe(`@${PEOPLE[3]!.xHandle}`);
    const xf101Members = run2.emittedBatches
      .flatMap((b) => b.folder_members ?? [])
      .filter((m) => m.folder_external_id === 'xf-101')
      .flatMap((m) => m.item_external_ids);
    expect(xf101Members).toContain(recent.external_id);
    expect(xf101Members).toContain(mayaChen.external_id);

    // Page-2 item author identity preserved across 429 resume.
    expect(mayaChen.body_text).toContain('alpha-case embrittlement');
    expect(mayaChen.sender?.is_from_me).toBe(false);
    expect(mayaChen.sender?.identities.map((i) => i.kind)).toEqual(['handle', 'provider_id']);
    expect(mayaChen.sender?.identities[0]!.value_norm).toBe(
      `@${PEOPLE[5]!.xHandle!.toLowerCase()}`,
    );
    expect(mayaChen.sender?.identities[0]!.display_name).toBe(PEOPLE[5]!.name);

    // /2/users/me bills at user_read (10_000 microUSD); owned reads bill at 1_000 microUSD/item.
    const spendTotal = [...run1.spendRecords, ...run2.spendRecords];
    expect(spendTotal.length).toBeGreaterThanOrEqual(6);
    expect(spendTotal[0]).toEqual({
      units: 1,
      cost_microusd: X_COST_MICROUSD_BY_CALL.user_read,
    });
    for (const entry of spendTotal.slice(1)) {
      expect(entry.cost_microusd).toBe(entry.units * X_COST_MICROUSD_BY_CALL.owned_read);
    }
  });

  test('incremental sync stops on overlap, skips folders, expands t.co, is_from_me', async () => {
    const connector = createXConnector({ pageSize: 10 });
    const prevHighWater = Date.UTC(2026, 0, 10);
    const knownIds = new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']);
    let page2Called = false;

    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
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
        return okJson({
          data: [
            {
              id: 'new-bm-1',
              text: 'Self-bookmarked note https://t.co/abc123',
              author_id: 'u-owner-1',
              created_at: '2026-01-10T01:00:00Z',
              entities: {
                urls: [
                  {
                    url: 'https://t.co/abc123',
                    expanded_url: 'https://example.org/spec',
                    unwound_url: 'https://example.org/spec/full',
                  },
                ],
              },
            },
            ...[...knownIds].map((id) => ({ id, text: `Known ${id}`, author_id: 'xu-1' })),
          ],
          includes: {
            users: [
              { id: 'u-owner-1', name: 'Nadia Okafor', username: 'nadia_o' },
              { id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' },
            ],
          },
          meta: { result_count: 6, next_token: 'should-not-fetch' },
        });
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
    expect(handle.spendRecords).toEqual([{ units: 6, cost_microusd: 6_000 }]);
  });

  test('daily folder refresh runs again once SYNC_INTERVAL_DAILY_MS has elapsed', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const staleAt = Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS;
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: {
        user_id: lhFixture.user_id,
        high_water_ms: staleAt,
        folders_synced_at: staleAt,
      },
      httpHandler: makeLhReplayHandler(lhFixture),
    });
    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    const fetchedFolders = handle.httpCalls.some((c) =>
      new URL(c.url).pathname.endsWith('/bookmarks/folders'),
    );
    expect(fetchedFolders).toBe(true);
    expect(handle.emittedBatches.flatMap((b) => b.folders ?? [])).toHaveLength(3);
  });

  test('deleted post via /2/tweets and dead stub emit tombstones; expansion skip', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const lhHandler = makeLhReplayHandler(lhFixture);

    // 1. Explicit lookup for deleted ID 700000000000000000 -> /2/tweets lookup emits tombstone.
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: { user_id: lhFixture.user_id, lookup_ids: ['700000000000000000'] },
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return okJson({
            data: [{ id: '910000000000000002' }, { id: '700000000000000000' }],
            meta: { result_count: 2 },
          });
        }
        if (url.pathname === '/2/tweets' && url.searchParams.get('ids') === '700000000000000000') {
          const lhTweetsEx = lhFixture.exchanges.find((e) => e.request.path === '/2/tweets')!;
          return okJson({ data: [], errors: lhTweetsEx.response.body.errors });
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
    expect(tombstone!.saved_at_estimated).toBe(true);
    const xf101 = handle.emittedBatches
      .flatMap((b) => b.folder_members ?? [])
      .filter((m) => m.folder_external_id === 'xf-101')
      .flatMap((m) => m.item_external_ids);
    expect(xf101).toContain('700000000000000000');

    // 2. Empty dead-stub row emits tombstone; referenced_tweets.id expansion error does not.
    const stubHandle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: { user_id: 'u-owner-1', folders_synced_at: Date.UTC(2026, 0, 10) },
      httpHandler: () =>
        okJson({
          data: [
            { id: '700000000000000001' },
            {
              id: '910000000000000099',
              text: 'Post quoting a deleted tweet',
              referenced_tweets: [{ type: 'quoted', id: '99999' }],
            },
          ],
          errors: [
            {
              resource_id: '99999',
              parameter: 'referenced_tweets.id',
              title: 'Not Found Error',
              type: 'https://api.x.com/2/problems/resource-not-found',
            },
          ],
          meta: { result_count: 2 },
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
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'OAuth token expired' }),
    });
    const res = await xConnector.sync(handle.ctx);
    expect(res.outcome).toBe('auth_expired');
    expect(res.items_emitted).toBe(0);
    expect(handle.emittedBatches).toHaveLength(0);
    expect(handle.spendRecords).toHaveLength(0);
  });

  test('B5/A8: override CONNECTOR_OVERLAP_STOP_ITEMS=1 stops after one known item', async () => {
    const connector = createXConnector({ pageSize: 10 });
    const now = Date.UTC(2026, 0, 10);
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      limits: Object.freeze({ ...DEFAULT_LIMITS, CONNECTOR_OVERLAP_STOP_ITEMS: 1 }),
      initialCursor: {
        user_id: 'u-owner-1',
        high_water_ms: now - DEFAULT_LIMITS.ON_ASK_FRESHNESS_MIN_AGE_MS,
        folders_synced_at: now,
      },
      knownExternalIds: new Set(['k-1']),
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.searchParams.get('pagination_token') === 'unreached-p2') {
          return okJson({ data: [], meta: { result_count: 0 } });
        }
        return okJson({
          data: [
            { id: 'new-1', text: 'Before known', author_id: 'xu-1' },
            { id: 'k-1', text: 'Already known', author_id: 'xu-1' },
            { id: 'new-2', text: 'After first known', author_id: 'xu-1' },
          ],
          meta: { result_count: 3, next_token: 'unreached-p2' },
        });
      },
    });

    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(1);
    expect(handle.httpCalls).toHaveLength(1);
    const emittedIds = handle.emittedBatches.flatMap((b) => b.items).map((i) => i.external_id);
    expect(emittedIds).toEqual(['new-1']);

    let folderFetched = false;
    const folderHandle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      limits: Object.freeze({ ...DEFAULT_LIMITS, SYNC_INTERVAL_DAILY_MS: 1_000 }),
      initialCursor: {
        user_id: lhFixture.user_id,
        high_water_ms: now - 2_000,
        folders_synced_at: now - 2_000,
      },
      httpHandler: (req) => {
        if (new URL(req.url).pathname.endsWith('/bookmarks/folders')) {
          folderFetched = true;
        }
        return makeLhReplayHandler(lhFixture)(req);
      },
    });
    const folderRes = await createXConnector({ pageSize: 2 }).sync(folderHandle.ctx);
    expect(folderRes.outcome).toBe('ok');
    expect(folderFetched).toBe(true);
  });

  test('B3: prices 100-post /2/tweets lookup at post-read price times 100', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `lookup-${String(i + 1)}`);
    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: {
        user_id: 'u-owner-1',
        phase: 'lookups',
        walk_anchor_ms: Date.UTC(2026, 0, 10),
        walk_offset: 0,
        folders_synced_at: Date.UTC(2026, 0, 10),
        lookup_ids: ids,
      },
      httpHandler: (req) => {
        const url = new URL(req.url);
        expect(url.pathname).toBe('/2/tweets');
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return okJson({
          data: reqIds.map((id) => ({ id, text: `Post ${id}`, author_id: 'xu-1' })),
        });
      },
    });

    const res = await xConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(100);
    expect(handle.spendRecords).toHaveLength(100 / X_LOOKUP_BATCH_SIZE);
    expect(handle.spendRecords.reduce((sum, e) => sum + e.units, 0)).toBe(100);
    expect(handle.spendRecords.reduce((sum, e) => sum + e.cost_microusd, 0)).toBe(
      X_COST_MICROUSD_BY_CALL.post_lookup * 100,
    );
    for (const entry of handle.spendRecords) {
      expect(entry.units).toBe(X_LOOKUP_BATCH_SIZE);
      expect(entry.cost_microusd).toBe(X_COST_MICROUSD_BY_CALL.post_lookup * X_LOOKUP_BATCH_SIZE);
    }
  });

  test('B4: caps bookmarks/folders max_results and /2/tweets chunks at X max (100)', async () => {
    const requestedMaxResults: string[] = [];
    const lookupChunkSizes: number[] = [];
    const lookupIds = Array.from({ length: 105 }, (_, i) => `cap-${String(i + 1)}`);

    const handle = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: { user_id: 'u-owner-1', lookup_ids: lookupIds },
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (
          url.pathname === '/2/users/u-owner-1/bookmarks/folders' ||
          url.pathname === '/2/users/u-owner-1/bookmarks'
        ) {
          requestedMaxResults.push(url.searchParams.get('max_results') ?? '');
          return okJson({ data: [], meta: { result_count: 0 } });
        }
        if (url.pathname === '/2/tweets') {
          const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
          lookupChunkSizes.push(ids.length);
          return okJson({ data: ids.map((id) => ({ id, text: `Post ${id}`, author_id: 'xu-1' })) });
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected path' };
      },
    });

    const overMaxConnector = createXConnector({ pageSize: 250 });
    const res = await overMaxConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(requestedMaxResults).toEqual(['100', '100']);
    const expectedChunks = [
      ...Array.from({ length: Math.floor(105 / X_LOOKUP_BATCH_SIZE) }, () => X_LOOKUP_BATCH_SIZE),
      ...(105 % X_LOOKUP_BATCH_SIZE > 0 ? [105 % X_LOOKUP_BATCH_SIZE] : []),
    ];
    expect(lookupChunkSizes).toEqual(expectedChunks);
  });

  test('B8: older known bookmark added to folder stays behind newer unchanged', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);

    const day1 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: baseHandler,
    });
    const day1Res = await connector.sync(day1.ctx);
    expect(day1Res.outcome).toBe('ok');
    const day1ById = new Map(
      day1.emittedBatches.flatMap((b) => b.items).map((i) => [i.external_id, i]),
    );
    const freshSavedAt = day1ById.get('910000000000000001')!.saved_at;
    const recentSavedAt = day1ById.get('910000000000000002')!.saved_at;
    const mayaPatelSavedAt = day1ById.get('910000000000003100')!.saved_at;
    expect(freshSavedAt).toBeGreaterThan(recentSavedAt);
    expect(recentSavedAt).toBeGreaterThan(mayaPatelSavedAt);

    const day1Cursor = await day1.ctx.getCursor();
    const knownAll = new Set([
      '910000000000000001',
      '910000000000000002',
      '910000000000003000',
      '910000000000003100',
      'k-old-1',
      'k-old-2',
      'k-old-3',
    ]);
    const day2Time = Date.UTC(2026, 0, 11);
    const day2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: day1Cursor,
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return okJson({
            data: [
              { id: '910000000000000002' },
              { id: '910000000000003000' },
              { id: '910000000000003100' },
            ],
            meta: { result_count: 3 },
          });
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-102`) {
          return okJson({ data: [{ id: '910000000000000002' }], meta: { result_count: 1 } });
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks`) {
          return okJson({
            data: [
              { id: '910000000000000001', text: 'Fresh spruce note', author_id: 'xu-1' },
              { id: '910000000000000002', text: 'Recent kiln note', author_id: 'xu-2' },
              { id: 'k-old-1', text: 'Old 1', author_id: 'xu-1' },
              { id: 'k-old-2', text: 'Old 2', author_id: 'xu-1' },
              { id: 'k-old-3', text: 'Old 3', author_id: 'xu-1' },
            ],
            meta: { result_count: 5 },
          });
        }
        if (url.pathname === '/2/tweets') {
          const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
          return okJson({
            data: ids.map((id) => ({ id, text: `Resolved ${id}`, author_id: 'xu-1' })),
          });
        }
        return baseHandler(req);
      },
    });
    const day2Res = await connector.sync({ ...day2.ctx, nowMs: () => day2Time });
    expect(day2Res.outcome).toBe('ok');
    expect(day2Res.items_emitted).toBe(0);
    expect(day2.httpCalls.some((c) => new URL(c.url).pathname === '/2/tweets')).toBe(false);

    const day2Members = day2.emittedBatches.flatMap((b) => b.folder_members ?? []);
    const xf101 = day2Members.find((m) => m.folder_external_id === 'xf-101' && m.last);
    const xf102 = day2Members.find((m) => m.folder_external_id === 'xf-102' && m.last);
    expect(xf101?.item_external_ids).toEqual([
      '910000000000000002',
      '910000000000003000',
      '910000000000003100',
    ]);
    expect(xf102?.item_external_ids).toEqual(['910000000000000002']);
    expect(day1ById.get('910000000000003100')!.saved_at_estimated).toBe(true);
    expect(mayaPatelSavedAt).toBeLessThan(recentSavedAt);
    expect(recentSavedAt).toBeLessThan(freshSavedAt);
  });

  test('B9: HTTP 400 (item_bad) on folder page reports error and keeps memberships', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);

    const day1 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: baseHandler,
    });
    const day1Res = await connector.sync(day1.ctx);
    expect(day1Res.outcome).toBe('ok');
    const day1Cursor = await day1.ctx.getCursor();
    const staleCursor = {
      ...day1Cursor,
      folders_synced_at: Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS,
    };
    const knownAll = new Set([
      '910000000000000001',
      '910000000000000002',
      '910000000000003000',
      '910000000000003100',
    ]);

    // Case 1: HTTP 400 on page 1 of folder xf-101.
    const day2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: staleCursor,
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return { outcome: 'item_bad', status: 400, message: 'Bad Request on folder page' };
        }
        return baseHandler(req);
      },
    });
    const day2Res = await connector.sync(day2.ctx);
    expect(day2Res.outcome).toBe('item_bad');
    expect(day2Res.items_emitted).toBe(0);
    expect(day2.emittedBatches.some((b) => b.done)).toBe(false);
    expect(
      day2.emittedBatches
        .flatMap((b) => b.folder_members ?? [])
        .some((m) => m.folder_external_id === 'xf-101' && m.last),
    ).toBe(false);
    expect((await day2.ctx.getCursor()).folders_synced_at).toBe(staleCursor.folders_synced_at);

    // Case 2: Page 1 of folder xf-101 returns 200 with next_token, page 2 returns HTTP 400.
    const day2Page2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: staleCursor,
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          if (url.searchParams.get('pagination_token') === 'fp-2') {
            return { outcome: 'item_bad', status: 400, message: 'Bad Request on folder page 2' };
          }
          return okJson({
            data: [{ id: '910000000000000002' }],
            meta: { result_count: 1, next_token: 'fp-2' },
          });
        }
        return baseHandler(req);
      },
    });
    const page2Res = await connector.sync(day2Page2.ctx);
    expect(page2Res.outcome).toBe('item_bad');
    expect(page2Res.items_emitted).toBe(0);
    expect(day2Page2.emittedBatches.some((b) => b.done)).toBe(false);
    const xf101Entries = day2Page2.emittedBatches
      .flatMap((b) => b.folder_members ?? [])
      .filter((m) => m.folder_external_id === 'xf-101');
    expect(xf101Entries).toHaveLength(1);
    expect(xf101Entries[0]!.last).toBe(false);
    expect((await day2Page2.ctx.getCursor()).folders_synced_at).toBe(staleCursor.folders_synced_at);
  });

  test('B1: daily folder refresh reconciles additions/removals, skips unchanged', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);

    const day1 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: baseHandler,
    });
    const day1Res = await connector.sync(day1.ctx);
    expect(day1Res.outcome).toBe('ok');
    const day1Cursor = await day1.ctx.getCursor();
    const knownAll = new Set([
      '910000000000000001',
      '910000000000000002',
      '910000000000003000',
      '910000000000003100',
      'k-old-1',
      'k-old-2',
      'k-old-3',
      'k-old-4',
      'k-old-5',
      'k-deep-ai',
    ]);

    // Day 2: add known fresh (in-walk) & k-deep-ai (beyond stop) to xf-101; remove mayaChen.
    const staleCursor = {
      ...day1Cursor,
      folders_synced_at: Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS,
    };
    let page2Fetched = false;
    const day2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: staleCursor,
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return okJson({
            data: [{ id: '910000000000000001' }, { id: '910000000000000002' }, { id: 'k-deep-ai' }],
            meta: { result_count: 3 },
          });
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks`) {
          if (url.searchParams.has('pagination_token')) {
            page2Fetched = true;
          }
          return okJson({
            data: [
              { id: '910000000000000001', text: 'Fresh spruce note', author_id: 'xu-1' },
              { id: '910000000000000002', text: 'Recent kiln note', author_id: 'xu-2' },
              { id: 'k-old-1', text: 'Old 1', author_id: 'xu-1' },
              { id: 'k-old-2', text: 'Old 2', author_id: 'xu-1' },
              { id: 'k-old-3', text: 'Old 3', author_id: 'xu-1' },
            ],
            includes: {
              users: [
                { id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' },
                { id: 'xu-2', name: 'Zoë Laurent', username: 'zoe_l' },
              ],
            },
            meta: { result_count: 5, next_token: 'unreached-page-2' },
          });
        }
        if (url.pathname === '/2/tweets') {
          throw new Error('Must not call /2/tweets for folder membership reconciliation');
        }
        return baseHandler(req);
      },
    });
    const day2Res = await connector.sync(day2.ctx);
    expect(day2Res.outcome).toBe('ok');
    expect(day2Res.items_emitted).toBe(0);
    expect(page2Fetched).toBe(false);
    const day2Xf101 = day2.emittedBatches
      .flatMap((b) => b.folder_members ?? [])
      .find((m) => m.folder_external_id === 'xf-101' && m.last);
    expect(day2Xf101?.item_external_ids).toEqual([
      '910000000000000001',
      '910000000000000002',
      'k-deep-ai',
    ]);

    // Day 3: daily refresh with no folder changes emits 0 items and makes 0 /2/tweets calls.
    const day2Cursor = await day2.ctx.getCursor();
    const day3 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: {
        ...day2Cursor,
        folders_synced_at: Date.UTC(2026, 0, 10) - DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS,
      },
      knownExternalIds: knownAll,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks/folders/xf-101`) {
          return okJson({
            data: [{ id: '910000000000000001' }, { id: '910000000000000002' }, { id: 'k-deep-ai' }],
            meta: { result_count: 3 },
          });
        }
        if (url.pathname === `/2/users/${lhFixture.user_id}/bookmarks`) {
          const walkIds = [
            '910000000000000001',
            '910000000000000002',
            'k-old-1',
            'k-old-2',
            'k-old-3',
          ];
          return okJson({
            data: walkIds.map((id) => ({ id, text: `Known ${id}`, author_id: 'xu-1' })),
            meta: { result_count: 5 },
          });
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

  test('B2: /2/tweets 429 retry resumes lookups and preserves monotonic saved_at', async () => {
    const connector = createXConnector({ pageSize: 2 });
    const baseHandler = makeLhReplayHandler(lhFixture);
    let tweetsAttempt = 0;

    // Explicit lookup for 3 posts (2 chunks of 2); each chunk hits 429 once.
    const handler = (req: ConnectorHttpRequest): ConnectorHttpResponse => {
      const url = new URL(req.url);
      if (url.pathname === '/2/tweets') {
        tweetsAttempt += 1;
        const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        if (tweetsAttempt === 1 || tweetsAttempt === 3) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
            message: 'Too Many Requests on /2/tweets',
          };
        }
        return okJson({
          data: ids.map((id) => ({ id, text: `Lookup post ${id}`, author_id: 'xu-1' })),
          includes: { users: [{ id: 'xu-1', name: 'José Álvarez', username: 'jose_alvarez' }] },
        });
      }
      return baseHandler(req);
    };

    // Pass 1: completes bookmark walk (4 items) and folders, then hits 429 on /2/tweets chunk 1.
    const run1 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      initialCursor: { lookup_ids: ['fold-only-1', 'fold-only-2', 'fold-only-3'] },
      httpHandler: handler,
    });
    const res1 = await connector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.items_emitted).toBe(4);
    const lastWalkItem = run1.emittedBatches.flatMap((b) => b.items).at(-1)!;

    // Pass 2: resumes straight into /2/tweets chunk 1, then hits 429 on chunk 2.
    const run2 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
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

    // Pass 3: resumes straight into /2/tweets chunk 2 and finishes with decreasing saved_at.
    const run3 = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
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
    const doneCursor = await run3.ctx.getCursor();
    expect(doneCursor.lookup_ids).toBeUndefined();
    expect(doneCursor.phase).toBeUndefined();
    expect(typeof doneCursor.folders_synced_at).toBe('number');
  });

  test('posts part emits part="posts", folder partial p.errors does not abort, and large folder lists chunk cleanly', async () => {
    const connector = createXConnector({ pageSize: 2 });

    // 1. posts part emits items with part='posts' (not hardcoded 'bookmarks')
    const postsRun = createScriptedConnectorContext('x', {
      partId: 'posts',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/users/me') {
          return okJson({ data: { id: 'u1', name: 'Owner', username: 'owner' } });
        }
        if (url.pathname === '/2/users/u1/tweets') {
          return okJson({
            data: [
              {
                id: 'p1',
                text: 'My own post',
                author_id: 'u1',
                created_at: '2026-01-01T00:00:00Z',
              },
            ],
            includes: { users: [{ id: 'u1', name: 'Owner', username: 'owner' }] },
            meta: { result_count: 1 },
          });
        }
        return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
      },
    });
    const postsRes = await connector.sync(postsRun.ctx);
    expect(postsRes.outcome).toBe('ok');
    expect(postsRun.emittedBatches.flatMap((b) => b.items).map((i) => i.part)).toEqual(['posts']);

    // 2. Folder page with partial p.errors alongside p.data succeeds + chunks folders > PUSH_BATCH_MAX_ITEMS
    const foldersRun = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: X_SOURCE_DESCRIPTOR.http,
      limits: { ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 2 },
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/users/me') {
          return okJson({ data: { id: 'u1', name: 'Owner', username: 'owner' } });
        }
        if (url.pathname === '/2/users/u1/bookmarks') {
          return okJson({ data: [], meta: { result_count: 0 } });
        }
        if (url.pathname === '/2/users/u1/bookmarks/folders') {
          return okJson({
            data: [
              { id: 'f1', name: 'Folder 1' },
              { id: 'f2', name: 'Folder 2' },
              { id: 'f3', name: 'Folder 3' },
            ],
            meta: { result_count: 3 },
          });
        }
        if (url.pathname.startsWith('/2/users/u1/bookmarks/folders/')) {
          return okJson({
            data: [{ id: 't1' }],
            errors: [
              { detail: 'Could not find tweet with id [deleted-99].', title: 'Not Found Error' },
            ],
            meta: { result_count: 1 },
          });
        }
        return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
      },
    });
    const foldersRes = await connector.sync(foldersRun.ctx);
    expect(foldersRes.outcome).toBe('ok');
    for (const batch of foldersRun.emittedBatches) {
      expect((batch.folders ?? []).length).toBeLessThanOrEqual(2);
      expect((batch.folder_members ?? []).length).toBeLessThanOrEqual(2);
    }
    const allFolders = foldersRun.emittedBatches.flatMap((b) => b.folders ?? []);
    expect(allFolders.map((f) => f.external_id)).toEqual(['f1', 'f2', 'f3']);
  });

  test('identify includes @username, posts classify repost/reply/quote, and pbs.twimg.com emits child image attachments', async () => {
    const connector = createXConnector({ pageSize: 10 });
    const run = createScriptedConnectorContext('x', {
      partId: 'posts',
      http: X_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/2/users/me') {
          return okJson({ data: { id: 'u1', name: 'Jamie Test', username: 'jamietest' } });
        }
        if (url.pathname === '/2/users/u1/tweets') {
          expect(url.searchParams.get('media.fields')).toContain('preview_image_url');
          expect(url.searchParams.get('expansions')).toContain(
            'referenced_tweets.id.attachments.media_keys',
          );
          return okJson({
            data: [
              {
                id: 'p-orig',
                text: 'Original photo post',
                author_id: 'u1',
                created_at: '2026-12-20T12:00:00Z',
                attachments: { media_keys: ['3_img1', '13_vid1'] },
              },
              {
                id: 'p-repost',
                text: 'RT @alice: truncated...',
                author_id: 'u1',
                created_at: '2026-12-21T12:00:00Z',
                referenced_tweets: [{ type: 'retweeted', id: 'orig-99' }],
              },
              {
                id: 'p-reply',
                text: 'Totally agree with this point.',
                author_id: 'u1',
                created_at: '2026-12-22T12:00:00Z',
                referenced_tweets: [{ type: 'replied_to', id: 'parent-77' }],
              },
            ],
            includes: {
              users: [
                { id: 'u1', name: 'Jamie Test', username: 'jamietest' },
                { id: 'u2', name: 'Alice', username: 'alice' },
                { id: 'u3', name: 'Bob', username: 'bob' },
              ],
              tweets: [
                {
                  id: 'orig-99',
                  text: 'Full un-truncated reposted essay text.',
                  author_id: 'u2',
                  attachments: { media_keys: ['3_rt_img'] },
                },
                {
                  id: 'parent-77',
                  text: 'Parent claim being replied to.',
                  author_id: 'u3',
                },
              ],
              media: [
                {
                  media_key: '3_img1',
                  type: 'photo',
                  url: 'https://pbs.twimg.com/media/abc123.png',
                  alt_text: 'Diagram of suspension buoy',
                },
                {
                  media_key: '13_vid1',
                  type: 'video',
                  preview_image_url: 'https://pbs.twimg.com/amplify_video_thumb/vid1/img/thumb.jpg',
                },
                {
                  media_key: '3_rt_img',
                  type: 'photo',
                  url: 'https://pbs.twimg.com/media/rt456.jpg',
                },
              ],
            },
            meta: { result_count: 3 },
          });
        }
        return { outcome: 'item_bad', status: 404, message: `Unexpected ${url.pathname}` };
      },
    });

    const identified = await connector.identify!(run.ctx);
    expect(identified).toEqual({
      external_account_id: 'u1',
      display_name: 'Jamie Test (@jamietest)',
    });

    const res = await connector.sync(run.ctx);
    expect(res.outcome).toBe('ok');
    const items = run.emittedBatches.flatMap((b) => b.items);

    const orig = items.find((i) => i.external_id === 'p-orig')!;
    expect(orig.part).toBe('posts');
    expect(orig.media_kind).toBe('text');
    expect(orig.saved_at).toBe(Date.parse('2026-12-20T12:00:00Z'));
    expect(orig.saved_at_estimated).toBe(false);
    expect(orig.body_text).toContain('[Image alt text: Diagram of suspension buoy]');
    expect(orig.metadata?.post_kind).toBe('post');

    const imgChild = items.find((i) => i.external_id === 'p-orig:media:3_img1')!;
    expect(imgChild.parent_external_id).toBe('p-orig');
    expect(imgChild.media_kind).toBe('image');
    expect(imgChild.attachment_ref).toEqual({
      url: 'https://pbs.twimg.com/media/abc123.png',
      mime_type: 'image/png',
      filename: '3_img1.png',
    });
    expect(imgChild.body_text).toBe('Diagram of suspension buoy');

    const vidChild = items.find((i) => i.external_id === 'p-orig:media:13_vid1')!;
    expect(vidChild.parent_external_id).toBe('p-orig');
    expect(vidChild.media_kind).toBe('image');
    expect(vidChild.attachment_ref?.url).toBe(
      'https://pbs.twimg.com/amplify_video_thumb/vid1/img/thumb.jpg',
    );

    const repost = items.find((i) => i.external_id === 'p-repost')!;
    expect(repost.metadata?.post_kind).toBe('repost');
    expect(repost.sender?.forwarded_from).toBe('@alice');
    expect(repost.body_text).toContain(
      'Reposted from @alice: Full un-truncated reposted essay text.',
    );
    const rtImgChild = items.find((i) => i.external_id === 'p-repost:media:3_rt_img')!;
    expect(rtImgChild.parent_external_id).toBe('p-repost');

    const reply = items.find((i) => i.external_id === 'p-reply')!;
    expect(reply.metadata?.post_kind).toBe('reply');
    expect(reply.body_text).toContain('In reply to @bob: Parent claim being replied to.');
  });
});
