// X Connector: bookmarks part (Plan section 9, P7, R3, R34, R42, Amendments 34 & 38).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).
import type * as Core from '@olympus/memory-core';
import * as N from './normalize.ts';

const PART = 'bookmarks';
const POSTS_PART = 'posts';
const X_API_MAX_RESULTS = 100; // number-ok: X API v2 max_results and /2/tweets ids cap (1-100)
export const X_LOOKUP_BATCH_SIZE = 10; // number-ok: caps /2/tweets hold at $0.05 (1/10 of $0.50 cap)
export const X_LOOKUP_MAX_IDS = 200; // number-ok: bounds explicit lookup_ids retained in memory/cursor
export const X_COST_MICROUSD_BY_CALL = Object.freeze({
  owned_read: 1_000, // number-ok: X API v2 owned-account read price ($0.001/resource)
  post_lookup: 5_000, // number-ok: X API v2 post-read price ($0.005/post)
  user_read: 10_000, // number-ok: X API v2 user-read price ($0.010/user)
} as const);
const RICH_QUERY = {
  'tweet.fields':
    'id,text,author_id,created_at,lang,attachments,entities,note_tweet,referenced_tweets,conversation_id',
  expansions:
    'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id,referenced_tweets.id.attachments.media_keys',
  'user.fields': 'id,name,username',
  'media.fields': 'media_key,type,url,preview_image_url,alt_text',
};
export const X_SOURCE_DESCRIPTOR: Core.SourceDescriptor = Object.freeze<Core.SourceDescriptor>({
  sourceId: 'x',
  displayName: 'X',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
    '<path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 ' +
    '7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 ' +
    '3.24H4.298Z"/></svg>',
  auth: {
    kind: 'oauth2',
    pkce: true,
    clientAuth: 'header',
    authUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    revocationUrl: 'https://api.x.com/2/oauth2/revoke',
    scopes: ['tweet.read', 'users.read', 'bookmark.read', 'offline.access'],
  },
  http: { signed: ['https://api.x.com'], open: ['https://pbs.twimg.com'] },
  capabilities: {
    folders: true,
    conversations: false,
    labels: false,
    senders: true,
    media: true,
    children: true,
  },
  ruleGroupings: ['source', 'account', 'folder', 'person', 'item'],
  parts: [
    {
      partId: PART,
      displayName: 'Bookmarks',
      recordKind: 'bookmark',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      costModel: {
        kind: 'metered',
        bucket: 'x.bookmarks',
        daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
      },
    },
    {
      partId: POSTS_PART,
      displayName: 'Posts',
      recordKind: 'text',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      costModel: {
        kind: 'metered',
        bucket: 'x.posts',
        daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
      },
    },
  ],
});
export type XConnectorOptions = {
  readonly apiBaseUrl?: string;
  readonly mediaBaseUrl?: string;
  readonly pageSize?: number;
};
type Ctx = Core.ConnectorContext;
type Spend = Core.ConnectorRequestSpend;
type Batch = Omit<Core.NormalizedBatch, 'cursor' | 'done'>;
type Phase = 'bookmarks' | 'folders' | 'lookups' | null;
type HttpFail = Exclude<Core.ConnectorHttpResponse, { readonly outcome: 'ok' }>;
const FAIL = Symbol('x-sync-fail');
type FailBox = { readonly [FAIL]: HttpFail };
const isFail = (e: unknown): e is FailBox => Boolean(e && typeof e === 'object' && FAIL in e);
const bad = (message: string, status = 0): FailBox => ({
  [FAIL]: { outcome: 'item_bad', status, message },
});
type Kind = keyof typeof X_COST_MICROUSD_BY_CALL;
function spendFor(kind: Kind, max: number, count?: (p: N.Rec) => number): Spend {
  const price = X_COST_MICROUSD_BY_CALL[kind];
  return {
    max_cost_microusd: max * price,
    billed: (res) => {
      const p = N.parseJson(res.bodyText);
      if (!p) throw new Error('Invalid JSON');
      const units = count ? count(p) : N.asRecs(p.data).length;
      return { units, cost_microusd: units * price };
    },
  };
}
function chunkMembers(fid: string, ids: string[], listing: string, last: boolean, max: number) {
  const out: Core.NormalizedFolderMembers[] = [];
  for (let i = 0; i < Math.max(1, ids.length); i += max) {
    const [item_external_ids, fin] = [ids.slice(i, i + max), last && i + max >= ids.length];
    out.push({ folder_external_id: fid, part: PART, item_external_ids, listing, last: fin });
  }
  return out;
}
export function createXConnector(options: XConnectorOptions = {}): Core.Connector {
  const base = (options.apiBaseUrl ?? 'https://api.x.com/2').replace(/\/?$/, '/');
  const origin = new URL(base).origin;
  const mediaOrigin = options.mediaBaseUrl ? new URL(options.mediaBaseUrl).origin : undefined;
  const http: Core.SourceHttpSpec = Object.freeze({
    signed: Object.freeze([origin]),
    ...(mediaOrigin ? { open: Object.freeze([mediaOrigin]) } : {}),
  });
  const descriptor =
    origin === X_SOURCE_DESCRIPTOR.http?.signed[0] && !mediaOrigin
      ? X_SOURCE_DESCRIPTOR
      : Object.freeze({ ...X_SOURCE_DESCRIPTOR, http });
  const rawSz = Math.floor(options.pageSize ?? X_API_MAX_RESULTS);
  const pageSize = Math.max(1, Math.min(rawSz, X_API_MAX_RESULTS));
  const sz = String(pageSize);
  const pq = (t?: string) => ({ max_results: sz, ...(t ? { pagination_token: t } : {}) });
  async function getJson(ctx: Ctx, path: string, q: Record<string, string>, spend: Spend) {
    if (ctx.signal.aborted)
      throw { [FAIL]: { outcome: 'transient', status: null, message: 'Aborted' } } as FailBox;
    const u = new URL(path.replace(/^\//, ''), base);
    u.search = new URLSearchParams(q).toString();
    const res = await ctx.http({ method: 'GET', url: u.toString(), signal: ctx.signal, spend });
    if (res.outcome !== 'ok') throw { [FAIL]: res } as FailBox;
    const p = N.parseJson(res.bodyText);
    if (!p) throw bad('Bad JSON', res.status);
    return p;
  }
  async function fetchMe(ctx: Ctx) {
    const sp = spendFor('user_read', 1, (p) => (N.parseUser(p) ? 1 : 0));
    const p = await getJson(ctx, 'users/me', { 'user.fields': 'id,name,username' }, sp);
    const id = N.parseUser(p);
    if (!id) throw bad('No user id');
    return id;
  }
  const identify = (ctx: Ctx) =>
    fetchMe(ctx).catch((e) => {
      if (!isFail(e)) throw e;
      throw new Error(`X identify failed (${e[FAIL].outcome}): ${e[FAIL].message}`);
    });
  async function sync(ctx: Core.ConnectorContext): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== PART && ctx.partId !== POSTS_PART)
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    const isPosts = ctx.partId === POSTS_PART;
    let total = 0;
    const owned = spendFor('owned_read', pageSize);
    const fPage = async (path: string, tok?: string) => {
      const p = await getJson(ctx, path, pq(tok), owned);
      const e = N.asRec(Array.isArray(p.errors) ? p.errors[0] : null);
      if (e && !Array.isArray(p.data)) {
        throw bad(N.str(e.detail) ?? N.str(e.title) ?? N.str(e.type) ?? 'X folder error');
      }
      return p;
    };
    try {
      const [cur, now] = [await ctx.getCursor(), ctx.nowMs()];
      if (Array.isArray(cur.lookup_ids) && cur.lookup_ids.length > X_LOOKUP_MAX_IDS)
        throw bad(`Explicit lookup exceeds X_LOOKUP_MAX_IDS (${X_LOOKUP_MAX_IDS})`);
      const userId = N.idStr(cur.user_id) ?? (await fetchMe(ctx)).external_account_id;
      const uid = encodeURIComponent(userId);
      const [phase, prevHW] = [N.str(cur.phase), N.num(cur.high_water_ms)];
      let [foldersAt, knownF] = [N.num(cur.folders_synced_at), N.asIds(cur.known_folder_ids)];
      let [lookups, nextToken] = [N.asIds(cur.lookup_ids), N.str(cur.next_token)];
      const [resBm, resF] = [phase === 'bookmarks' && !!nextToken, phase === 'folders'];
      const resL = phase === 'lookups' && lookups.length > 0;
      const res = resBm || resF || resL;
      const minA =
        prevHW !== null ? prevHW + Math.max(1, ctx.limits.ON_ASK_FRESHNESS_MIN_AGE_MS) : now;
      const anchor = (res ? N.num(cur.walk_anchor_ms) : null) ?? Math.max(now, minA);
      let offset = res ? (N.num(cur.walk_offset) ?? 0) : 0;
      let consec = resBm ? (N.num(cur.consecutive_known) ?? 0) : 0;
      let emitted = res && cur.emitted_in_walk === true;
      const stale =
        !isPosts && (foldersAt === null || now - foldersAt >= ctx.limits.SYNC_INTERVAL_DAILY_MS);
      const due = !isPosts && (resF || (!resL && stale));
      const nextTs = () => ((emitted = true), anchor - offset++);
      const afterF = (): Phase => (lookups.length ? 'lookups' : null);
      const save = async (batch: Batch, next: Phase, extra: N.Rec = {}) => {
        const hw = emitted ? Math.max(prevHW ?? 0, anchor) : prevHW;
        const c: Record<string, unknown> = { user_id: userId };
        if (hw !== null) c.high_water_ms = hw;
        if (foldersAt !== null) c.folders_synced_at = foldersAt;
        if (knownF.length) c.known_folder_ids = knownF;
        if (next) {
          Object.assign(c, { phase: next }, extra);
          if (next !== 'folders' || lookups.length) {
            const w = { walk_anchor_ms: anchor, walk_offset: offset, emitted_in_walk: emitted };
            Object.assign(c, w, lookups.length ? { lookup_ids: lookups } : {});
          }
        }
        await ctx.emit({ ...batch, cursor: N.compact(c), done: next === null });
        total += batch.items.length;
      };
      const maxB = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
      const saveItems = async (items: Core.NormalizedItem[], next: Phase, extra: N.Rec = {}) => {
        if (items.length <= maxB) {
          await save({ items }, next, extra);
          return;
        }
        for (let i = 0; i < items.length; i += maxB) {
          const slice = items.slice(i, i + maxB);
          if (i + maxB >= items.length) {
            await save({ items: slice }, next, extra);
          } else {
            await ctx.emit({ items: slice, done: false });
            total += slice.length;
          }
        }
      };
      if (!resF && !resL) {
        const listPath = isPosts ? `users/${uid}/tweets` : `users/${uid}/bookmarks`;
        for (;;) {
          const q = { ...pq(nextToken), ...RICH_QUERY };
          const page = N.parsePostsPage(await getJson(ctx, listPath, q, owned));
          const items: Core.NormalizedItem[] = [];
          nextToken = page.nextToken;
          const itemPart: 'bookmarks' | 'posts' = isPosts ? POSTS_PART : PART;
          const overlapStop =
            cur.force_full_crawl === true
              ? Number.POSITIVE_INFINITY
              : ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS;
          for (const raw of page.posts) {
            const known = await ctx.isKnownExternalId(N.idStr(raw.id)!);
            consec = known ? consec + 1 : 0;
            const emittedItems = N.normalizePostItems(
              raw,
              page,
              userId,
              anchor - offset,
              itemPart,
              descriptor.http,
            );
            const primary = emittedItems[0]!;
            if (!known || primary.status === 'deleted') {
              nextTs();
              items.push(...emittedItems);
            }
            if (consec >= overlapStop) {
              nextToken = undefined;
              break;
            }
          }
          for (const id of page.deletedIds)
            items.push(N.makeTombstone(id, nextTs(), 'not_found', itemPart));
          const ex = nextToken
            ? {
                next_token: nextToken,
                consecutive_known: consec,
                ...(cur.force_full_crawl === true ? { force_full_crawl: true } : {}),
              }
            : {};
          await saveItems(items, nextToken ? 'bookmarks' : due ? 'folders' : afterF(), ex);
          if (!nextToken) break;
        }
      }
      if (due) {
        const fBase = `users/${uid}/bookmarks/folders`;
        let [listing, fTok] = resF ? [N.str(cur.folder_listing), N.str(cur.folder_token)] : [];
        let nextIds = listing ? N.asIds(cur.next_folder_ids) : [];
        let fIdx = listing ? (N.num(cur.folder_index) ?? 0) : 0;
        let emitF: Core.NormalizedFolder[] | undefined;
        if (!listing) {
          emitF = [];
          for (let tok: string | undefined; ; ) {
            const p = await fPage(fBase, tok);
            for (const r of N.asRecs(p.data)) {
              const [external_id, name] = [N.idStr(r.id), N.str(r.name)];
              if (external_id && name) emitF.push({ external_id, grouping_kind: 'folder', name });
            }
            if (!(tok = N.nextTok(p))) break;
          }
          [nextIds, listing] = [emitF.map((f) => f.external_id), crypto.randomUUID()];
        }
        if (emitF && emitF.length > maxB) {
          for (let i = 0; i < emitF.length; i += maxB) {
            await ctx.emit({ folders: emitF.slice(i, i + maxB), items: [], done: false });
          }
          emitF = undefined;
        }
        do {
          const members: Core.NormalizedFolderMembers[] = [];
          if (fIdx < nextIds.length) {
            const fid = nextIds[fIdx]!;
            const p = await fPage(`${fBase}/${encodeURIComponent(fid)}`, fTok);
            const nt = N.nextTok(p);
            const ids = N.asIds(N.asRecs(p.data).map((r) => r.id));
            members.push(...chunkMembers(fid, ids, listing, !nt, maxB));
            [fIdx, fTok] = [fIdx + (nt ? 0 : 1), nt];
          }
          const fDone = fIdx >= nextIds.length;
          if (fDone) {
            const keep = new Set(nextIds);
            for (const id of knownF)
              if (!keep.has(id)) members.push(...chunkMembers(id, [], listing, true, maxB));
            [foldersAt, knownF] = [ctx.nowMs(), nextIds];
          }
          const ex: N.Rec = fDone
            ? {}
            : {
                next_folder_ids: nextIds,
                folder_index: fIdx,
                folder_token: fTok,
                folder_listing: listing,
              };
          if (members.length > maxB) {
            if (emitF?.length) {
              await ctx.emit({ folders: emitF, items: [], done: false });
              emitF = undefined;
            }
            for (let i = 0; i < members.length; i += maxB) {
              const slice = members.slice(i, i + maxB);
              const isTail = i + maxB >= members.length;
              if (isTail) {
                await save({ items: [], folder_members: slice }, fDone ? afterF() : 'folders', ex);
              } else {
                await ctx.emit({ items: [], folder_members: slice, done: false });
              }
            }
          } else {
            const batch: Batch = { items: [], ...(emitF?.length ? { folders: emitF } : {}) };
            if (members.length) Object.assign(batch, { folder_members: members });
            await save(batch, fDone ? afterF() : 'folders', ex);
            emitF = undefined;
          }
        } while (fIdx < nextIds.length);
      }
      const lSize = Math.min(pageSize, X_LOOKUP_BATCH_SIZE);
      while (lookups.length) {
        const [chunk, rest] = [lookups.slice(0, lSize), lookups.slice(lSize)];
        lookups = rest;
        const sp = spendFor('post_lookup', chunk.length);
        const q = { ids: chunk.join(','), ...RICH_QUERY };
        const lp = N.parsePostsPage(await getJson(ctx, 'tweets', q, sp));
        const got = new Set([...lp.posts.map((r) => N.idStr(r.id)!), ...lp.deletedIds]);
        const itemPart: 'bookmarks' | 'posts' = isPosts ? POSTS_PART : PART;
        const tomb = (r: string) => (id: string) => N.makeTombstone(id, nextTs(), r, itemPart);
        const items = [
          ...lp.posts.flatMap((raw) =>
            N.normalizePostItems(raw, lp, userId, nextTs(), itemPart, descriptor.http),
          ),
          ...lp.deletedIds.map(tomb('not_found')),
          ...chunk.filter((c) => !got.has(c)).map(tomb('unavailable')),
        ];
        await saveItems(items, afterF());
      }
      return { outcome: 'ok', items_emitted: total };
    } catch (e) {
      if (!isFail(e)) throw e;
      const { outcome, message } = e[FAIL];
      const retry = outcome === 'rate_limited' ? { retry_after_ms: e[FAIL].retryAfterMs } : {};
      return { outcome, items_emitted: total, message, ...retry };
    }
  }
  return { descriptor, sync, identify };
}
export const xConnector: Core.Connector = createXConnector();
