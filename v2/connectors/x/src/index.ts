// X Connector: bookmarks part (Plan section 9, P7, R3, R34, R42).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).

import {
  DEFAULT_LIMITS,
  type Connector, type ConnectorAccountIdentity, type ConnectorContext,
  type ConnectorHttpResponse, type ConnectorSyncResult, type NormalizedFolder, type NormalizedItem,
} from '@olympus/memory-core';
import {
  X_API_BASE_URL, X_API_PAGE_MAX, X_MICROUSD_PER_ITEM, X_PART_BOOKMARKS,
  X_RICH_TWEET_QUERY, X_SOURCE_DESCRIPTOR, X_SPEND_BUCKET,
} from './descriptor.ts';
import {
  asRec, idStr, makeTombstone, normalizeBookmarkPost, num, parseFolderPostIdsPage,
  parseFoldersPage, parseJsonRecord, parsePostsPage, parseUserIdentity, str, type JsonRec,
} from './normalize.ts';

export { X_SOURCE_DESCRIPTOR } from './descriptor.ts';
export interface XConnectorOptions { readonly apiBaseUrl?: string; readonly pageSize?: number; }

type HttpFail = Exclude<ConnectorHttpResponse, { readonly outcome: 'ok' }>;
type FetchRes = { readonly ok: true; readonly payload: JsonRec } | { readonly ok: false; readonly response: HttpFail };

function buildUrl(baseUrl: string, path: string, query?: Readonly<Record<string, string>>): string {
  const url = new URL(path.startsWith('/') ? path.slice(1) : path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

const failSync = (res: HttpFail, itemsEmitted: number): ConnectorSyncResult => ({
  outcome: res.outcome, items_emitted: itemsEmitted,
  ...(res.outcome === 'rate_limited' ? { retry_after_ms: res.retryAfterMs } : {}), message: res.message,
});
const recordPaid = async (ctx: ConnectorContext, units: number): Promise<void> => {
  if (units > 0) await ctx.recordSpend({ bucket: X_SPEND_BUCKET, units, cost_microusd: units * X_MICROUSD_PER_ITEM });
};
function readFolderMap(raw: unknown, allowEmpty = false): Map<string, string[]> {
  const map = new Map<string, string[]>(), rec = asRec(raw);
  if (rec) for (const [id, val] of Object.entries(rec)) {
    if (!Array.isArray(val)) continue;
    const ids = val.map(str).filter((v): v is string => v !== undefined);
    if (allowEmpty || ids.length > 0) map.set(id, ids);
  }
  return map;
}
function diffFolderMaps(prev: ReadonlyMap<string, string[]>, next: ReadonlyMap<string, string[]>): Map<string, string[]> {
  const delta = new Map<string, string[]>();
  for (const id of new Set([...prev.keys(), ...next.keys()])) {
    const a = prev.get(id) ?? [], b = next.get(id) ?? [];
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) delta.set(id, [...b]);
  }
  return delta;
}

export function createXConnector(options: XConnectorOptions = {}): Connector {
  const apiBaseUrl = options.apiBaseUrl ?? X_API_BASE_URL;
  const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? X_API_PAGE_MAX), X_API_PAGE_MAX));

  async function fetchJson(ctx: ConnectorContext, path: string, query?: Readonly<Record<string, string>>): Promise<FetchRes> {
    if (ctx.signal.aborted) return { ok: false, response: { outcome: 'transient', status: null, message: 'Sync aborted' } };
    const res = await ctx.http({ method: 'GET', url: buildUrl(apiBaseUrl, path, query), signal: ctx.signal });
    if (res.outcome !== 'ok') return { ok: false, response: res };
    const payload = parseJsonRecord(res.bodyText);
    return payload ? { ok: true, payload } : { ok: false, response: { outcome: 'item_bad', status: res.status, message: 'Invalid JSON from X API' } };
  }

  async function fetchMe(ctx: ConnectorContext): Promise<{ ok: true; identity: ConnectorAccountIdentity } | { ok: false; response: HttpFail }> {
    const res = await fetchJson(ctx, 'users/me', { 'user.fields': 'id,name,username' });
    if (!res.ok) return res;
    const identity = parseUserIdentity(res.payload);
    if (!identity) return { ok: false, response: { outcome: 'item_bad', status: 200, message: 'X /2/users/me missing user id' } };
    await recordPaid(ctx, 1);
    return { ok: true, identity };
  }
  async function identify(ctx: ConnectorContext): Promise<ConnectorAccountIdentity> {
    const res = await fetchMe(ctx);
    if (!res.ok) throw new Error(`X identify failed (${res.response.outcome}): ${res.response.message}`);
    return res.identity;
  }
  async function syncFolders(ctx: ConnectorContext, userId: string): Promise<{ ok: true; folders: NormalizedFolder[]; folderMap: Map<string, string[]> } | { ok: false; response: HttpFail }> {
    const folders: NormalizedFolder[] = [], uid = encodeURIComponent(userId);
    for (let token: string | undefined; ; ) {
      const res = await fetchJson(ctx, `users/${uid}/bookmarks/folders`, { max_results: String(pageSize), ...(token ? { pagination_token: token } : {}) });
      if (!res.ok) return res;
      const page = parseFoldersPage(res.payload);
      await recordPaid(ctx, page.folders.length);
      folders.push(...page.folders);
      if (!page.nextToken) break;
      token = page.nextToken;
    }
    const folderMap = new Map<string, string[]>();
    for (const folder of folders) {
      for (let token: string | undefined; ; ) {
        const res = await fetchJson(ctx, `users/${uid}/bookmarks/folders/${encodeURIComponent(folder.external_id)}`, token ? { pagination_token: token } : undefined);
        if (!res.ok) { if (res.response.outcome === 'item_bad') break; return res; }
        const page = parseFolderPostIdsPage(res.payload);
        await recordPaid(ctx, page.postIds.length);
        for (const postId of page.postIds) {
          const list = folderMap.get(postId) ?? [];
          if (!list.includes(folder.external_id)) { list.push(folder.external_id); list.sort(); folderMap.set(postId, list); }
        }
        if (!page.nextToken) break;
        token = page.nextToken;
      }
    }
    return { ok: true, folders, folderMap };
  }

  async function sync(ctx: ConnectorContext): Promise<ConnectorSyncResult> {
    if (ctx.partId !== X_PART_BOOKMARKS) return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported X part: ${ctx.partId}` };
    const cursor = await ctx.getCursor();
    let userId = idStr(cursor.user_id);
    if (!userId) {
      const me = await fetchMe(ctx);
      if (!me.ok) return failSync(me.response, 0);
      userId = me.identity.external_account_id;
    }

    const prevHighWater = num(cursor.high_water_ms), prevFoldersAt = num(cursor.folders_synced_at), prevFolderMap = readFolderMap(cursor.known_folder_map);
    let nextToken = str(cursor.next_token);
    const explicitLookups = Array.isArray(cursor.lookup_ids) ? cursor.lookup_ids.map(idStr).filter((v): v is string => v !== undefined) : [];
    const resumingLookups = str(cursor.phase) === 'lookups' && explicitLookups.length > 0, resuming = nextToken !== undefined || resumingLookups;
    const walkAnchor = (resuming ? num(cursor.walk_anchor_ms) : null) ??
      (prevHighWater !== null ? Math.max(ctx.nowMs(), prevHighWater + DEFAULT_LIMITS.ON_ASK_FRESHNESS_MIN_AGE_MS) : ctx.nowMs());
    let walkOffset = resuming ? (num(cursor.walk_offset) ?? 0) : 0, consecutiveKnown = resuming ? (num(cursor.consecutive_known) ?? 0) : 0;
    let emittedInWalk = resuming && cursor.emitted_in_walk === true, foldersRefreshed = resuming && cursor.folders_refreshed === true;
    let foldersToEmit: NormalizedFolder[] | undefined, pendingFolderChanges = resuming ? readFolderMap(cursor.pending_folder_changes, true) : new Map<string, string[]>();
    let nextFolderMap = resuming && foldersRefreshed ? readFolderMap(cursor.next_folder_map) : undefined;
    if (!resuming && (prevFoldersAt === null || ctx.nowMs() - prevFoldersAt >= DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS)) {
      const fRes = await syncFolders(ctx, userId);
      if (!fRes.ok) return failSync(fRes.response, 0);
      foldersToEmit = fRes.folders; nextFolderMap = fRes.folderMap;
      pendingFolderChanges = diffFolderMaps(prevFolderMap, nextFolderMap); foldersRefreshed = true;
    }
    const takeFolders = (id: string): { readonly changed: boolean; readonly folders: readonly string[] | undefined } => {
      if (pendingFolderChanges.has(id)) { const f = pendingFolderChanges.get(id)!; pendingFolderChanges.delete(id); return { changed: true, folders: f }; }
      const cur = nextFolderMap?.get(id);
      return { changed: false, folders: cur && cur.length > 0 ? cur : undefined };
    };
    const takeSavedAt = (): number => { const ts = walkAnchor - walkOffset; walkOffset += 1; emittedInWalk = true; return ts; };
    let totalEmitted = 0, stoppedOnOverlap = false;
    const makeCursor = (token: string | undefined, lookups: readonly string[]): JsonRec => {
      const highWater = emittedInWalk ? Math.max(prevHighWater ?? 0, walkAnchor) : prevHighWater, doneAll = token === undefined && lookups.length === 0;
      const foldersSyncedAt = doneAll && foldersRefreshed ? ctx.nowMs() : prevFoldersAt, committedFolders = doneAll && foldersRefreshed ? nextFolderMap! : prevFolderMap;
      return {
        user_id: userId, ...(highWater !== null ? { high_water_ms: highWater } : {}), ...(foldersSyncedAt !== null ? { folders_synced_at: foldersSyncedAt } : {}),
        ...(committedFolders.size > 0 ? { known_folder_map: Object.fromEntries(committedFolders) } : {}),
        ...(!doneAll ? {
          phase: token !== undefined ? 'bookmarks' : 'lookups', walk_anchor_ms: walkAnchor, walk_offset: walkOffset, emitted_in_walk: emittedInWalk, folders_refreshed: foldersRefreshed,
          ...(token !== undefined ? { next_token: token, consecutive_known: consecutiveKnown } : {}), ...(lookups.length > 0 ? { lookup_ids: [...lookups] } : {}),
          ...(pendingFolderChanges.size > 0 ? { pending_folder_changes: Object.fromEntries(pendingFolderChanges) } : {}),
          ...(foldersRefreshed && nextFolderMap && nextFolderMap.size > 0 ? { next_folder_map: Object.fromEntries(nextFolderMap) } : {}),
        } : {}),
      };
    };

    const lookups: string[] = [...explicitLookups];
    if (!resumingLookups) {
      for (;;) {
        const pageRes = await fetchJson(ctx, `users/${encodeURIComponent(userId)}/bookmarks`, {
          max_results: String(pageSize), ...(nextToken ? { pagination_token: nextToken } : {}), ...X_RICH_TWEET_QUERY,
        });
        if (!pageRes.ok) return failSync(pageRes.response, totalEmitted);
        const page = parsePostsPage(pageRes.payload);
        await recordPaid(ctx, page.posts.length);

        const batchItems: NormalizedItem[] = [];
        for (const raw of page.posts) {
          const postId = idStr(raw.id)!;
          const { changed, folders } = takeFolders(postId);
          const item = normalizeBookmarkPost(raw, page, userId, walkAnchor - walkOffset, folders);
          if (await ctx.isKnownExternalId(postId)) {
            consecutiveKnown += 1;
            if (item.status === 'deleted' || changed) { takeSavedAt(); batchItems.push(item); }
            if (consecutiveKnown >= DEFAULT_LIMITS.CONNECTOR_OVERLAP_STOP_ITEMS) { stoppedOnOverlap = true; break; }
          } else { consecutiveKnown = 0; takeSavedAt(); batchItems.push(item); }
        }
        for (const id of page.deletedIds) batchItems.push(makeTombstone(id, takeSavedAt(), takeFolders(id).folders, 'not_found'));

        nextToken = stoppedOnOverlap ? undefined : page.nextToken;
        const walkDone = nextToken === undefined;
        if (walkDone) {
          const seen = new Set<string>(lookups);
          for (const id of pendingFolderChanges.keys()) if (!seen.has(id)) { seen.add(id); lookups.push(id); }
        }
        await ctx.emit({ ...(foldersToEmit ? { folders: foldersToEmit } : {}), items: batchItems, cursor: makeCursor(nextToken, walkDone ? lookups : explicitLookups), done: walkDone && lookups.length === 0 });
        foldersToEmit = undefined;
        totalEmitted += batchItems.length;
        if (walkDone) break;
      }
    }

    for (let i = 0; i < lookups.length; i += pageSize) {
      const chunk = lookups.slice(i, i + pageSize), rest = lookups.slice(i + pageSize);
      const lRes = await fetchJson(ctx, 'tweets', { ids: chunk.join(','), ...X_RICH_TWEET_QUERY });
      if (!lRes.ok) return failSync(lRes.response, totalEmitted);
      const lPage = parsePostsPage(lRes.payload);
      await recordPaid(ctx, lPage.posts.length);
      const items: NormalizedItem[] = [], returned = new Set<string>();
      for (const raw of lPage.posts) { const id = idStr(raw.id)!; returned.add(id); items.push(normalizeBookmarkPost(raw, lPage, userId, takeSavedAt(), takeFolders(id).folders)); }
      for (const id of lPage.deletedIds) { returned.add(id); items.push(makeTombstone(id, takeSavedAt(), takeFolders(id).folders, 'not_found')); }
      for (const id of chunk) if (!returned.has(id)) items.push(makeTombstone(id, takeSavedAt(), takeFolders(id).folders, 'unavailable'));
      await ctx.emit({ items, cursor: makeCursor(undefined, rest), done: rest.length === 0 });
      totalEmitted += items.length;
    }
    return { outcome: 'ok', items_emitted: totalEmitted };
  }

  return { descriptor: X_SOURCE_DESCRIPTOR, sync, identify };
}

export const xConnector: Connector = createXConnector();
