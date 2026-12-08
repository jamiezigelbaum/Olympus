// L6 X bookmarks connector tests: L0 conformance suite + LH x-bookmarks.json fixture replay.
// Runs on both Bun and Node through v2/testkit.ts (zero network calls).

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
import { FIXTURE_CFG, isoOffset } from '../../../proving-ground/archive/formats.ts';
import {
  PEOPLE,
  PLANTED_FACTS,
  X_FOLDERS,
  type XBookmarkSummary,
  type XLongPostFixture,
} from '../../../proving-ground/archive/world.ts';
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
  readonly user_id: string;
  readonly exchanges: readonly LhExchange[];
}

function buildLhApiSamples(): XBookmarkSummary['apiSamples'] {
  const [, jose, , lukasz] = PEOPLE;
  const sh = FIXTURE_CFG.shortUrlBase;
  const fresh: XLongPostFixture = {
    id: '910000000000000001',
    authorIdx: 1,
    createdMin: -3,
    url: 'https://luthier-bench.synthetic.example/notes/spruce-tap-tuning',
    urlTitle: 'Sitka Plate Acoustic Curves',
    shortText: `Fresh bench note on ${PLANTED_FACTS.xFresh1MinFact}… ${sh}/synth01`,
    fullText: `Fresh bench note on ${PLANTED_FACTS.xFresh1MinFact} for thin Sitka plates: shaving the lower bout by 0.25mm drops monopole resonance by 14 Hz. Table: https://luthier-bench.synthetic.example/notes/spruce-tap-tuning.`,
  };
  const recent: XLongPostFixture = {
    id: '910000000000000002',
    authorIdx: 2,
    createdMin: -45,
    url: PLANTED_FACTS.xRecentUrl,
    urlTitle: 'Non-Contact Piezoelectric Kiln Pyrometry',
    quotedId: '910000000000009001',
    quotedAuthorIdx: 3,
    quotedText: `Bench telemetry from Krakow Lab: drift under 1.2 C across four 1260 C firings. Firmware: ${PLANTED_FACTS.xRecentQuoteUrl}`,
    shortText: `Long breakdown of a new non-contact piezoelectric acoustic pyrometer… ${sh}/synth02`,
    fullText: `Long breakdown of a new non-contact piezoelectric acoustic pyrometer for ceramic kilns: dual ceramic transducers measure standing-wave shift. Whitepaper: ${PLANTED_FACTS.xRecentUrl} | Quoted from @${lukasz!.xHandle}: Bench telemetry from Krakow Lab: drift under 1.2 C. Open firmware: ${PLANTED_FACTS.xRecentQuoteUrl}`,
  };
  const mayaChen: XLongPostFixture = {
    id: '910000000000003000',
    authorIdx: 5,
    createdMin: -80,
    url: PLANTED_FACTS.xMayaLugUrl,
    urlTitle: 'Silver-Brazed Titanium Frame Lug Flux Ratios',
    quotedId: '910000000000009002',
    quotedAuthorIdx: 1,
    quotedText: 'Purge gas flow at 6 L/min argon prevented alpha-case embrittlement.',
    shortText: `Deep dive on brazed titanium bicycle frame lugs… ${sh}/synth03`,
    fullText: `Deep dive on brazed titanium bicycle frame lugs using silver-alloy fillet joints. Guide: ${PLANTED_FACTS.xMayaLugUrl} | Quoted from @${jose!.xHandle}: Purge gas flow at 6 L/min argon prevented embrittlement.`,
  };
  const mayaPatel: XLongPostFixture = {
    id: '910000000000003100',
    authorIdx: 6,
    createdMin: -90,
    url: 'https://harbor-ops.synthetic.example/cranes/wind-interlocks',
    urlTitle: 'Port Gantry Crane Wind Interlocks',
    shortText: `Checklist for port gantry crane wind interlocks… ${sh}/synth04`,
    fullText: 'Checklist for port gantry crane wind interlocks: dual ultrasonic sensors lock rail clamps at 20 m/s gusts. Spec: https://harbor-ops.synthetic.example/cranes/wind-interlocks.',
  };
  return { fresh, recent, mayaChen, mayaPatel };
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

function buildLhXFixture(): LhXFixture {
  const [, jose, zoe, lukasz, , mayaC, mayaP] = PEOPLE;
  const { fresh, recent, mayaChen, mayaPatel } = buildLhApiSamples();
  const sh = FIXTURE_CFG.shortUrlBase;
  const richQuery: Readonly<Record<string, string>> = {
    'tweet.fields': 'id,text,author_id,created_at,lang,attachments,entities,note_tweet,referenced_tweets,conversation_id',
    expansions: 'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id',
    'user.fields': 'id,name,username',
    'media.fields': 'media_key,type,url,alt_text',
  };
  const xUser = (p: typeof PEOPLE[number]) => ({ id: `xu-${p.id}`, name: p.name, username: p.xHandle });
  const xTweetObj = (p: XLongPostFixture, shortUrl: string, mediaKeys?: string[]) => {
    const au = PEOPLE[p.authorIdx]!;
    const uStart = Math.max(0, p.fullText.indexOf(p.url));
    const urlEnt = {
      start: uStart,
      end: uStart + p.url.length,
      url: shortUrl,
      expanded_url: p.url,
      unwound_url: p.url,
      display_url: p.url.replace(/^https?:\/\//, '').slice(0, 36),
      title: p.urlTitle,
    };
    return {
      id: p.id,
      text: p.shortText,
      author_id: `xu-${au.id}`,
      created_at: isoOffset(p.createdMin),
      lang: 'en',
      note_tweet: { text: p.fullText, entities: { urls: [urlEnt] } },
      entities: { urls: [urlEnt] },
      ...(p.quotedId ? { referenced_tweets: [{ type: 'quoted', id: p.quotedId }] } : {}),
      ...(mediaKeys ? { attachments: { media_keys: mediaKeys } } : {}),
    };
  };

  // Exact exchange sequence of v2/proving-ground/archive/connector-fixtures.ts (x-bookmarks.json).
  return {
    user_id: 'u-owner-1',
    exchanges: [
      {
        request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2' } },
        response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' }, body: { data: X_FOLDERS.slice(0, 2), meta: { result_count: 2, next_token: 'fold-p2' } } },
      },
      {
        request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2', pagination_token: 'fold-p2' } },
        response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '178' }, body: { data: X_FOLDERS.slice(2), meta: { result_count: 1 } } },
      },
      {
        request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', ...richQuery } },
        response: {
          status: 200,
          headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '177' },
          body: {
            data: [xTweetObj(fresh, `${sh}/synth01`, ['3_910001']), xTweetObj(recent, `${sh}/synth02`)],
            includes: {
              users: [xUser(jose!), xUser(zoe!), xUser(lukasz!)],
              tweets: [{
                id: recent.quotedId,
                text: recent.quotedText,
                author_id: `xu-${lukasz!.id}`,
                created_at: isoOffset(-90),
                entities: { urls: [{ url: `${sh}/synth02q`, expanded_url: PLANTED_FACTS.xRecentQuoteUrl, unwound_url: PLANTED_FACTS.xRecentQuoteUrl, display_url: 'code.synthetic.example/meridian-open/...' }] },
              }],
              media: [{ media_key: '3_910001', type: 'photo', url: `${FIXTURE_CFG.mediaBaseUrl}/spruce.jpg`, alt_text: 'Spruce soundboard resonance plot' }],
            },
            meta: { result_count: 2, next_token: 'bm-p2' },
          },
        },
      },
      {
        request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2', ...richQuery }, attempt: 1 },
        response: { status: 429, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(Math.floor(Date.parse(isoOffset(15)) / 1000)) }, body: { title: 'Too Many Requests', type: 'about:blank', status: 429 } },
      },
      {
        request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2', ...richQuery }, attempt: 2 },
        response: {
          status: 200,
          headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' },
          body: {
            data: [xTweetObj(mayaChen, `${sh}/synth03`), xTweetObj(mayaPatel, `${sh}/synth04`)],
            includes: {
              users: [xUser(mayaC!), xUser(mayaP!), xUser(jose!)],
              tweets: [{ id: mayaChen.quotedId, text: mayaChen.quotedText, author_id: `xu-${jose!.id}`, created_at: isoOffset(-110) }],
            },
            meta: { result_count: 2 },
          },
        },
      },
      {
        request: { method: 'GET', path: `/2/users/u-owner-1/bookmarks/folders/${X_FOLDERS[0]!.id}` },
        response: { status: 200, headers: {}, body: { data: [{ id: recent.id }, { id: mayaChen.id }], meta: { result_count: 2 } } },
      },
      {
        request: { method: 'GET', path: '/2/tweets', query: { ids: `${fresh.id},700000000000000000`, ...richQuery } },
        response: {
          status: 200,
          headers: {},
          body: {
            data: [xTweetObj(fresh, `${sh}/synth01`)],
            includes: { users: [xUser(jose!)] },
            errors: [{ resource_id: '700000000000000000', parameter: 'ids', title: 'Not Found Error', type: `${FIXTURE_CFG.problemBaseUrl}/resource-not-found` }],
          },
        },
      },
    ],
  };
}

const lhFixture: LhXFixture = buildLhXFixture();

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
});
