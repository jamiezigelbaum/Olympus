// X Connector: bookmarks part (Plan section 9, P7, R3, R34, R42).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).

import type * as Core from '@olympus/memory-core';
import * as D from './descriptor.ts';
import * as N from './normalize.ts';

export { X_COST_MICROUSD_BY_CALL, X_SOURCE_DESCRIPTOR } from './descriptor.ts';

const X_API_MAX_RESULTS = 100; // number-ok: X API v2 max_results and /2/tweets ids cap (1-100)
export const X_LOOKUP_BATCH_SIZE = 10; // number-ok: caps /2/tweets hold at $0.05 (1/10 of $0.50 cap)

export type XConnectorOptions = { readonly apiBaseUrl?: string; readonly pageSize?: number };
type HttpFail = Exclude<Core.ConnectorHttpResponse, { readonly outcome: 'ok' }>;
type Res<T = Record<never, never>> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly response: HttpFail };

const fail = (response: HttpFail) => ({ ok: false as const, response });
const itemBad = (status: number, message: string) => fail({ outcome: 'item_bad', status, message });
const buildUrl = (base: string, path: string, query?: Readonly<Record<string, string>>): string => {
  const url = new URL(path.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`);
  url.search = query ? new URLSearchParams(query).toString() : '';
  return url.toString();
};
const failSync = (res: HttpFail, items_emitted: number): Core.ConnectorSyncResult => ({
  outcome: res.outcome,
  items_emitted,
  message: res.message,
  ...(res.outcome === 'rate_limited' ? { retry_after_ms: res.retryAfterMs } : {}),
});
const spendFor = (
  kind: D.XCallKind,
  maxUnits: number,
  count: (p: N.JsonRec) => number = (p) => N.asRecs(p.data).length,
): Core.ConnectorRequestSpend => {
  const price = D.X_COST_MICROUSD_BY_CALL[kind];
  return {
    max_cost_microusd: maxUnits * price,
    billed: (res) => {
      const p = N.parseJsonRecord(res.bodyText);
      if (!p) throw new Error('Invalid JSON');
      const units = count(p);
      return { units, cost_microusd: units * price };
    },
  };
};
function readMap<T>(raw: unknown, parse: (v: unknown) => T | null): Map<string, T> {
  const out = new Map<string, T>();
  for (const [id, val] of Object.entries(N.asRec(raw) ?? {})) {
    const parsed = parse(val);
    if (parsed !== null) out.set(id, parsed);
  }
  return out;
}
const readFolderMap = (raw: unknown, allowEmpty = false): Map<string, string[]> =>
  readMap(raw, (v) => {
    const ids = Array.isArray(v) ? N.asIds(v) : null;
    return ids && (allowEmpty || ids.length > 0) ? ids : null;
  });
function diffFolderMaps(prev: ReadonlyMap<string, string[]>, next: ReadonlyMap<string, string[]>) {
  const diff = new Map<string, string[]>();
  for (const id of new Set([...prev.keys(), ...next.keys()])) {
    const a = prev.get(id) ?? [];
    const b = next.get(id) ?? [];
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) diff.set(id, [...b]);
  }
  return diff;
}
const toObj = <T>(m?: ReadonlyMap<string, T>) =>
  m && m.size > 0 ? Object.fromEntries(m) : undefined;

export function createXConnector(options: XConnectorOptions = {}): Core.Connector {
  const apiBaseUrl = options.apiBaseUrl ?? D.X_API_BASE_URL;
  const rawSize = Math.floor(options.pageSize ?? X_API_MAX_RESULTS);
  const pageSize = Math.max(1, Math.min(rawSize, X_API_MAX_RESULTS));

  async function fetchJson(
    ctx: Core.ConnectorContext,
    path: string,
    query: Readonly<Record<string, string>> | undefined,
    spend: Core.ConnectorRequestSpend,
  ): Promise<Res<{ readonly status: number; readonly payload: N.JsonRec }>> {
    if (ctx.signal.aborted) return fail({ outcome: 'transient', status: null, message: 'Aborted' });
    const url = buildUrl(apiBaseUrl, path, query);
    const res = await ctx.http({ method: 'GET', url, signal: ctx.signal, spend });
    if (res.outcome !== 'ok') return fail(res);
    const payload = N.parseJsonRecord(res.bodyText);
    return payload ? { ok: true, status: res.status, payload } : itemBad(res.status, 'Bad JSON');
  }

  async function fetchMe(ctx: Core.ConnectorContext) {
    const spend = spendFor('user_read', 1, (p) => (N.parseUserIdentity(p) ? 1 : 0));
    const res = await fetchJson(ctx, 'users/me', { 'user.fields': 'id,name,username' }, spend);
    if (!res.ok) return res;
    const identity = N.parseUserIdentity(res.payload);
    return identity ? { ok: true as const, identity } : itemBad(res.status, 'No user id');
  }

  async function identify(ctx: Core.ConnectorContext): Promise<Core.ConnectorAccountIdentity> {
    const res = await fetchMe(ctx);
    if (!res.ok)
      throw new Error(`X identify failed (${res.response.outcome}): ${res.response.message}`);
    return res.identity;
  }

  async function readFolderPages(
    ctx: Core.ConnectorContext,
    path: string,
    maxResults: number | undefined,
    onRows: (rows: readonly N.JsonRec[]) => void,
  ): Promise<Res> {
    const baseQuery: Record<string, string> =
      maxResults !== undefined ? { max_results: String(maxResults) } : {};
    const spend = spendFor('owned_read', maxResults ?? X_API_MAX_RESULTS);
    let token: string | undefined;
    do {
      const q = token ? { ...baseQuery, pagination_token: token } : baseQuery;
      const res = await fetchJson(ctx, path, Object.keys(q).length > 0 ? q : undefined, spend);
      if (!res.ok) return res;
      const errMsg = N.folderPayloadError(res.payload);
      if (errMsg) return itemBad(res.status, errMsg);
      onRows(N.asRecs(res.payload.data));
      token = N.nextTokenOf(res.payload);
    } while (token);
    return { ok: true };
  }

  async function syncFolders(ctx: Core.ConnectorContext, userId: string) {
    const folders: Core.NormalizedFolder[] = [];
    const uid = encodeURIComponent(userId);
    const listRes = await readFolderPages(
      ctx,
      `users/${uid}/bookmarks/folders`,
      pageSize,
      (rows) => {
        for (const r of rows) {
          const external_id = N.idStr(r.id);
          const name = N.str(r.name);
          if (external_id && name) folders.push({ external_id, grouping_kind: 'folder', name });
        }
      },
    );
    if (!listRes.ok) return listRes;
    const folderMap = new Map<string, string[]>();
    for (const folder of folders) {
      const path = `users/${uid}/bookmarks/folders/${encodeURIComponent(folder.external_id)}`;
      const memRes = await readFolderPages(ctx, path, undefined, (rows) => {
        for (const pid of N.asIds(rows.map((r) => r.id))) {
          const prev = folderMap.get(pid) ?? [];
          if (!prev.includes(folder.external_id))
            folderMap.set(pid, [...prev, folder.external_id].sort());
        }
      });
      if (!memRes.ok) return memRes;
    }
    return { ok: true as const, folders, folderMap };
  }

  async function sync(ctx: Core.ConnectorContext): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== D.X_PART_BOOKMARKS)
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    const cursor = await ctx.getCursor();
    let userId = N.idStr(cursor.user_id);
    if (!userId) {
      const me = await fetchMe(ctx);
      if (!me.ok) return failSync(me.response, 0);
      userId = me.identity.external_account_id;
    }
    const prevHighWater = N.num(cursor.high_water_ms);
    const prevFoldersAt = N.num(cursor.folders_synced_at);
    const prevFolderMap = readFolderMap(cursor.known_folder_map);
    const knownSavedAt = readMap(cursor.known_saved_at, N.num);
    let nextToken = N.str(cursor.next_token);
    const explicitLookups = N.asIds(cursor.lookup_ids);
    const resumingLookups = N.str(cursor.phase) === 'lookups' && explicitLookups.length > 0;
    const resuming = nextToken !== undefined || resumingLookups;
    const now = ctx.nowMs();
    const minAnchor =
      prevHighWater !== null
        ? prevHighWater + Math.max(1, ctx.limits.ON_ASK_FRESHNESS_MIN_AGE_MS)
        : now;
    const walkAnchor = (resuming ? N.num(cursor.walk_anchor_ms) : null) ?? Math.max(now, minAnchor);
    let walkOffset = resuming ? (N.num(cursor.walk_offset) ?? 0) : 0;
    let consecutiveKnown = resuming ? (N.num(cursor.consecutive_known) ?? 0) : 0;
    let emittedInWalk = resuming && cursor.emitted_in_walk === true;
    let foldersRefreshed = resuming && cursor.folders_refreshed === true;
    let foldersToEmit: Core.NormalizedFolder[] | undefined;
    let pendingFolderChanges = resuming
      ? readFolderMap(cursor.pending_folder_changes, true)
      : new Map<string, string[]>();
    let nextFolderMap =
      resuming && foldersRefreshed ? readFolderMap(cursor.next_folder_map) : undefined;
    if (
      !resuming &&
      (prevFoldersAt === null || now - prevFoldersAt >= ctx.limits.SYNC_INTERVAL_DAILY_MS)
    ) {
      const fRes = await syncFolders(ctx, userId);
      if (!fRes.ok) return failSync(fRes.response, 0);
      foldersToEmit = fRes.folders;
      nextFolderMap = fRes.folderMap;
      pendingFolderChanges = diffFolderMaps(prevFolderMap, nextFolderMap);
      foldersRefreshed = true;
    }
    const takeFolders = (id: string): { changed: boolean; folders?: readonly string[] } => {
      if (pendingFolderChanges.has(id)) {
        const folders = pendingFolderChanges.get(id)!;
        pendingFolderChanges.delete(id);
        return { changed: true, folders };
      }
      const cur = nextFolderMap?.get(id);
      return { changed: false, folders: cur && cur.length > 0 ? cur : undefined };
    };
    const savedAtOf = (postId: string, known: boolean): number | undefined => {
      if (known) return knownSavedAt.get(postId);
      const ts = walkAnchor - walkOffset++;
      emittedInWalk = true;
      knownSavedAt.set(postId, ts);
      return ts;
    };
    const resolveTs = async (id: string) => savedAtOf(id, await ctx.isKnownExternalId(id));
    const tomb = async (id: string, reason: string) =>
      N.makeTombstone(id, await resolveTs(id), takeFolders(id).folders, reason);

    let totalEmitted = 0;
    let stoppedOnOverlap = false;
    const makeCursor = (token: string | undefined, lookups: readonly string[]): N.JsonRec => {
      const doneAll = token === undefined && lookups.length === 0;
      const commitFolders = doneAll && foldersRefreshed;
      const highWater = emittedInWalk ? Math.max(prevHighWater ?? 0, walkAnchor) : prevHighWater;
      return N.compact({
        user_id: userId,
        high_water_ms: highWater ?? undefined,
        folders_synced_at: (commitFolders ? ctx.nowMs() : prevFoldersAt) ?? undefined,
        known_folder_map: toObj(commitFolders ? nextFolderMap : prevFolderMap),
        known_saved_at: toObj(knownSavedAt),
        ...(doneAll
          ? {}
          : {
              phase: token !== undefined ? 'bookmarks' : 'lookups',
              walk_anchor_ms: walkAnchor,
              walk_offset: walkOffset,
              emitted_in_walk: emittedInWalk,
              folders_refreshed: foldersRefreshed,
              next_token: token,
              consecutive_known: token !== undefined ? consecutiveKnown : undefined,
              lookup_ids: lookups.length > 0 ? [...lookups] : undefined,
              pending_folder_changes: toObj(pendingFolderChanges),
              next_folder_map: foldersRefreshed ? toObj(nextFolderMap) : undefined,
            }),
      });
    };

    const lookups: string[] = [...explicitLookups];
    if (!resumingLookups) {
      const bmPath = `users/${encodeURIComponent(userId)}/bookmarks`;
      const bmSpend = spendFor('owned_read', pageSize);
      for (;;) {
        const q = {
          max_results: String(pageSize),
          ...(nextToken ? { pagination_token: nextToken } : {}),
          ...D.X_RICH_TWEET_QUERY,
        };
        const pageRes = await fetchJson(ctx, bmPath, q, bmSpend);
        if (!pageRes.ok) return failSync(pageRes.response, totalEmitted);
        const page = N.parsePostsPage(pageRes.payload);
        const batchItems: Core.NormalizedItem[] = [];
        for (const raw of page.posts) {
          const postId = N.idStr(raw.id)!;
          const { changed, folders } = takeFolders(postId);
          if (!(await ctx.isKnownExternalId(postId))) {
            consecutiveKnown = 0;
            batchItems.push(
              N.normalizeBookmarkPost(raw, page, userId, savedAtOf(postId, false), folders),
            );
            continue;
          }
          consecutiveKnown += 1;
          const item = N.normalizeBookmarkPost(raw, page, userId, savedAtOf(postId, true), folders);
          if (item.status === 'deleted' || changed) batchItems.push(item);
          if (consecutiveKnown >= ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS) {
            stoppedOnOverlap = true;
            break;
          }
        }
        for (const id of page.deletedIds) batchItems.push(await tomb(id, 'not_found'));
        nextToken = stoppedOnOverlap ? undefined : page.nextToken;
        const walkDone = nextToken === undefined;
        if (walkDone)
          lookups.push(...[...pendingFolderChanges.keys()].filter((id) => !lookups.includes(id)));
        await ctx.emit({
          ...(foldersToEmit ? { folders: foldersToEmit } : {}),
          items: batchItems,
          cursor: makeCursor(nextToken, walkDone ? lookups : explicitLookups),
          done: walkDone && lookups.length === 0,
        });
        foldersToEmit = undefined;
        totalEmitted += batchItems.length;
        if (walkDone) break;
      }
    }

    const lookupSize = Math.min(pageSize, X_LOOKUP_BATCH_SIZE);
    for (let i = 0; i < lookups.length; i += lookupSize) {
      const chunk = lookups.slice(i, i + lookupSize);
      const rest = lookups.slice(i + lookupSize);
      const q = { ids: chunk.join(','), ...D.X_RICH_TWEET_QUERY };
      const lRes = await fetchJson(ctx, 'tweets', q, spendFor('post_lookup', chunk.length));
      if (!lRes.ok) return failSync(lRes.response, totalEmitted);
      const lPage = N.parsePostsPage(lRes.payload);
      const items: Core.NormalizedItem[] = [];
      const returned = new Set(lPage.posts.map((r) => N.idStr(r.id)!));
      for (const raw of lPage.posts) {
        const id = N.idStr(raw.id)!;
        items.push(
          N.normalizeBookmarkPost(raw, lPage, userId, await resolveTs(id), takeFolders(id).folders),
        );
      }
      for (const id of lPage.deletedIds) items.push(await tomb(id, 'not_found'));
      for (const id of chunk.filter((c) => !returned.has(c) && !lPage.deletedIds.includes(c)))
        items.push(await tomb(id, 'unavailable'));
      await ctx.emit({ items, cursor: makeCursor(undefined, rest), done: rest.length === 0 });
      totalEmitted += items.length;
    }
    return { outcome: 'ok', items_emitted: totalEmitted };
  }

  return { descriptor: D.X_SOURCE_DESCRIPTOR, sync, identify };
}

export const xConnector: Core.Connector = createXConnector();
