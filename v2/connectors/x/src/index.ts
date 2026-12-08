// X Connector: bookmarks part (Plan section 9, P7, R3, R34, R42).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).

import type {
  Connector, ConnectorAccountIdentity, ConnectorContext, ConnectorHttpResponse,
  ConnectorSyncResult, NormalizedFolder, NormalizedItem,
} from '@olympus/memory-core';
import {
  X_API_BASE_URL, X_COST_MICROUSD_BY_CALL, X_PART_BOOKMARKS, X_RICH_TWEET_QUERY,
  X_SOURCE_DESCRIPTOR, X_SPEND_BUCKET, type XCallKind,
} from './descriptor.ts';
import {
  asRec, idStr, makeTombstone, normalizeBookmarkPost, num, parseFolderPostIdsPage,
  parseFoldersPage, parseJsonRecord, parsePostsPage, parseUserIdentity, str,
  type JsonRec, type ParsedPostsPage,
} from './normalize.ts';

export { X_COST_MICROUSD_BY_CALL, X_SOURCE_DESCRIPTOR } from './descriptor.ts';

const X_API_MAX_RESULTS = 100; // number-ok: X API v2 max_results and /2/tweets ids cap (1-100)

export interface XConnectorOptions { readonly apiBaseUrl?: string; readonly pageSize?: number; }
type HttpFail = Exclude<ConnectorHttpResponse, { readonly outcome: 'ok' }>;
type Res<T = Record<never, never>> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly response: HttpFail };

const buildUrl = (base: string, path: string, query?: Readonly<Record<string, string>>): string => {
  const url = new URL(path.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`);
  url.search = query ? new URLSearchParams(query).toString() : '';
  return url.toString();
};
const failSync = (res: HttpFail, itemsEmitted: number): ConnectorSyncResult => ({
  outcome: res.outcome, items_emitted: itemsEmitted, message: res.message,
  ...(res.outcome === 'rate_limited' ? { retry_after_ms: res.retryAfterMs } : {}),
});
async function recordPaid(ctx: ConnectorContext, kind: XCallKind, units: number): Promise<void> {
  if (units > 0) {
    await ctx.recordSpend({
      bucket: X_SPEND_BUCKET, units, cost_microusd: units * X_COST_MICROUSD_BY_CALL[kind],
    });
  }
}
const readFolderMap = (raw: unknown, allowEmpty = false): Map<string, string[]> =>
  new Map(Object.entries(asRec(raw) ?? {}).flatMap(([id, val]): [string, string[]][] => {
    const ids = Array.isArray(val)
      ? val.map(str).filter((v): v is string => v !== undefined) : null;
    return ids && (allowEmpty || ids.length > 0) ? [[id, ids]] : [];
  }));
const readSavedAtMap = (raw: unknown): Map<string, number> =>
  new Map(Object.entries(asRec(raw) ?? {}).flatMap(([id, val]): [string, number][] =>
    num(val) !== null ? [[id, num(val)!]] : []));
const diffFolderMaps = (
  prev: ReadonlyMap<string, string[]>, next: ReadonlyMap<string, string[]>,
): Map<string, string[]> =>
  new Map([...new Set([...prev.keys(), ...next.keys()])].flatMap((id): [string, string[]][] => {
    const a = prev.get(id) ?? [];
    const b = next.get(id) ?? [];
    return a.length !== b.length || a.some((v, i) => v !== b[i]) ? [[id, [...b]]] : [];
  }));
const mapEntry = <T>(key: string, map?: ReadonlyMap<string, T>): JsonRec =>
  map && map.size > 0 ? { [key]: Object.fromEntries(map) } : {};

export function createXConnector(options: XConnectorOptions = {}): Connector {
  const apiBaseUrl = options.apiBaseUrl ?? X_API_BASE_URL;
  const pageSize = Math.max(
    1, Math.min(Math.floor(options.pageSize ?? X_API_MAX_RESULTS), X_API_MAX_RESULTS),
  );

  async function fetchJson(
    ctx: ConnectorContext, path: string, query?: Readonly<Record<string, string>>,
  ): Promise<Res<{ readonly payload: JsonRec }>> {
    if (ctx.signal.aborted) {
      return { ok: false, response: { outcome: 'transient', status: null, message: 'Aborted' } };
    }
    const res = await ctx.http({
      method: 'GET', url: buildUrl(apiBaseUrl, path, query), signal: ctx.signal,
    });
    if (res.outcome !== 'ok') {
      return { ok: false, response: res };
    }
    const payload = parseJsonRecord(res.bodyText);
    return payload
      ? { ok: true, payload }
      : { ok: false, response: { outcome: 'item_bad', status: res.status, message: 'Bad JSON' } };
  }

  async function fetchMe(
    ctx: ConnectorContext,
  ): Promise<Res<{ identity: ConnectorAccountIdentity }>> {
    const res = await fetchJson(ctx, 'users/me', { 'user.fields': 'id,name,username' });
    if (!res.ok) {
      return res;
    }
    const identity = parseUserIdentity(res.payload);
    if (!identity) {
      return { ok: false, response: { outcome: 'item_bad', status: 200, message: 'No user id' } };
    }
    await recordPaid(ctx, 'owned_read', 1);
    return { ok: true, identity };
  }

  async function identify(ctx: ConnectorContext): Promise<ConnectorAccountIdentity> {
    const res = await fetchMe(ctx);
    if (!res.ok) {
      throw new Error(`X identify failed (${res.response.outcome}): ${res.response.message}`);
    }
    return res.identity;
  }

  async function paginate(
    ctx: ConnectorContext, path: string, baseQuery: Readonly<Record<string, string>>,
    onPage: (payload: JsonRec) => Promise<string | undefined>,
  ): Promise<Res> {
    let token: string | undefined;
    do {
      const q = token ? { ...baseQuery, pagination_token: token } : baseQuery;
      const res = await fetchJson(ctx, path, Object.keys(q).length > 0 ? q : undefined);
      if (!res.ok) {
        return res;
      }
      token = await onPage(res.payload);
    } while (token);
    return { ok: true };
  }

  async function syncFolders(
    ctx: ConnectorContext, userId: string,
  ): Promise<Res<{ folders: NormalizedFolder[]; folderMap: Map<string, string[]> }>> {
    const folders: NormalizedFolder[] = [];
    const uid = encodeURIComponent(userId);
    const listRes = await paginate(
      ctx, `users/${uid}/bookmarks/folders`, { max_results: String(pageSize) },
      async (payload) => {
        const page = parseFoldersPage(payload);
        await recordPaid(ctx, 'owned_read', page.folders.length);
        folders.push(...page.folders);
        return page.nextToken;
      },
    );
    if (!listRes.ok) {
      return listRes;
    }
    const folderMap = new Map<string, string[]>();
    for (const folder of folders) {
      const path = `users/${uid}/bookmarks/folders/${encodeURIComponent(folder.external_id)}`;
      const memRes = await paginate(ctx, path, {}, async (payload) => {
        const page = parseFolderPostIdsPage(payload);
        await recordPaid(ctx, 'owned_read', page.postIds.length);
        for (const postId of page.postIds) {
          const merged = [...new Set([...(folderMap.get(postId) ?? []), folder.external_id])];
          folderMap.set(postId, merged.sort());
        }
        return page.nextToken;
      });
      if (!memRes.ok) {
        return memRes;
      }
    }
    return { ok: true, folders, folderMap };
  }

  async function sync(ctx: ConnectorContext): Promise<ConnectorSyncResult> {
    if (ctx.partId !== X_PART_BOOKMARKS) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    const cursor = await ctx.getCursor();
    let userId = idStr(cursor.user_id);
    if (!userId) {
      const me = await fetchMe(ctx);
      if (!me.ok) {
        return failSync(me.response, 0);
      }
      userId = me.identity.external_account_id;
    }
    const prevHighWater = num(cursor.high_water_ms);
    let lowWater = num(cursor.low_water_ms);
    const prevFoldersAt = num(cursor.folders_synced_at);
    const prevFolderMap = readFolderMap(cursor.known_folder_map);
    const knownSavedAt = readSavedAtMap(cursor.known_saved_at);
    let nextToken = str(cursor.next_token);
    const explicitLookups = Array.isArray(cursor.lookup_ids)
      ? cursor.lookup_ids.map(idStr).filter((v): v is string => v !== undefined) : [];
    const resumingLookups = str(cursor.phase) === 'lookups' && explicitLookups.length > 0;
    const resuming = nextToken !== undefined || resumingLookups;
    const minAnchor = prevHighWater !== null
      ? prevHighWater + Math.max(1, ctx.limits.ON_ASK_FRESHNESS_MIN_AGE_MS) : ctx.nowMs();
    const walkAnchor =
      (resuming ? num(cursor.walk_anchor_ms) : null) ?? Math.max(ctx.nowMs(), minAnchor);
    let walkOffset = resuming ? (num(cursor.walk_offset) ?? 0) : 0;
    let consecutiveKnown = resuming ? (num(cursor.consecutive_known) ?? 0) : 0;
    let emittedInWalk = resuming && cursor.emitted_in_walk === true;
    let foldersRefreshed = resuming && cursor.folders_refreshed === true;
    let foldersToEmit: NormalizedFolder[] | undefined;
    let pendingFolderChanges = resuming
      ? readFolderMap(cursor.pending_folder_changes, true) : new Map<string, string[]>();
    let nextFolderMap =
      resuming && foldersRefreshed ? readFolderMap(cursor.next_folder_map) : undefined;
    if (
      !resuming &&
      (prevFoldersAt === null || ctx.nowMs() - prevFoldersAt >= ctx.limits.SYNC_INTERVAL_DAILY_MS)
    ) {
      const fRes = await syncFolders(ctx, userId);
      if (!fRes.ok) {
        return failSync(fRes.response, 0);
      }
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
    const savedAtOf = (postId: string, known: boolean): number => {
      if (known && knownSavedAt.has(postId)) {
        return knownSavedAt.get(postId)!;
      }
      const floor = lowWater ?? prevHighWater;
      const ts = known
        ? (floor !== null ? Math.max(0, floor - 1) : 0) : walkAnchor - walkOffset;
      if (!known) {
        walkOffset += 1;
        emittedInWalk = true;
      }
      knownSavedAt.set(postId, ts);
      lowWater = lowWater === null ? ts : Math.min(lowWater, ts);
      return ts;
    };
    const resolveTs = async (id: string): Promise<number> =>
      savedAtOf(id, await ctx.isKnownExternalId(id));
    const norm = (r: JsonRec, p: ParsedPostsPage, ts: number, f?: readonly string[]) =>
      normalizeBookmarkPost(r, p, userId, ts, f);
    const tomb = async (id: string, reason: string): Promise<NormalizedItem> =>
      makeTombstone(id, await resolveTs(id), takeFolders(id).folders, reason);

    let totalEmitted = 0;
    let stoppedOnOverlap = false;
    const makeCursor = (token: string | undefined, lookups: readonly string[]): JsonRec => {
      const highWater = emittedInWalk ? Math.max(prevHighWater ?? 0, walkAnchor) : prevHighWater;
      const doneAll = token === undefined && lookups.length === 0;
      const commitFolders = doneAll && foldersRefreshed;
      const foldersSyncedAt = commitFolders ? ctx.nowMs() : prevFoldersAt;
      return {
        user_id: userId,
        ...(highWater !== null ? { high_water_ms: highWater } : {}),
        ...(lowWater !== null ? { low_water_ms: lowWater } : {}),
        ...(foldersSyncedAt !== null ? { folders_synced_at: foldersSyncedAt } : {}),
        ...mapEntry('known_folder_map', commitFolders ? nextFolderMap : prevFolderMap),
        ...mapEntry('known_saved_at', knownSavedAt),
        ...(!doneAll ? {
          phase: token !== undefined ? 'bookmarks' : 'lookups',
          walk_anchor_ms: walkAnchor, walk_offset: walkOffset,
          emitted_in_walk: emittedInWalk, folders_refreshed: foldersRefreshed,
          ...(token !== undefined
            ? { next_token: token, consecutive_known: consecutiveKnown } : {}),
          ...(lookups.length > 0 ? { lookup_ids: [...lookups] } : {}),
          ...mapEntry('pending_folder_changes', pendingFolderChanges),
          ...(foldersRefreshed ? mapEntry('next_folder_map', nextFolderMap) : {}),
        } : {}),
      };
    };

    const lookups: string[] = [...explicitLookups];
    if (!resumingLookups) {
      for (;;) {
        const pageRes = await fetchJson(ctx, `users/${encodeURIComponent(userId)}/bookmarks`, {
          max_results: String(pageSize), ...(nextToken ? { pagination_token: nextToken } : {}),
          ...X_RICH_TWEET_QUERY,
        });
        if (!pageRes.ok) {
          return failSync(pageRes.response, totalEmitted);
        }
        const page = parsePostsPage(pageRes.payload);
        await recordPaid(ctx, 'owned_read', page.posts.length);
        const batchItems: NormalizedItem[] = [];
        for (const raw of page.posts) {
          const postId = idStr(raw.id)!;
          const { changed, folders } = takeFolders(postId);
          if (!(await ctx.isKnownExternalId(postId))) {
            consecutiveKnown = 0;
            batchItems.push(norm(raw, page, savedAtOf(postId, false), folders));
            continue;
          }
          consecutiveKnown += 1;
          const item = norm(raw, page, knownSavedAt.get(postId) ?? 0, folders);
          if (item.status === 'deleted' || changed) {
            batchItems.push({ ...item, saved_at: savedAtOf(postId, true) });
          }
          if (consecutiveKnown >= ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS) {
            stoppedOnOverlap = true;
            break;
          }
        }
        for (const id of page.deletedIds) {
          batchItems.push(await tomb(id, 'not_found'));
        }
        nextToken = stoppedOnOverlap ? undefined : page.nextToken;
        const walkDone = nextToken === undefined;
        if (walkDone) {
          lookups.push(...[...pendingFolderChanges.keys()].filter((id) => !lookups.includes(id)));
        }
        await ctx.emit({
          ...(foldersToEmit ? { folders: foldersToEmit } : {}), items: batchItems,
          cursor: makeCursor(nextToken, walkDone ? lookups : explicitLookups),
          done: walkDone && lookups.length === 0,
        });
        foldersToEmit = undefined;
        totalEmitted += batchItems.length;
        if (walkDone) {
          break;
        }
      }
    }

    for (let i = 0; i < lookups.length; i += pageSize) {
      const chunk = lookups.slice(i, i + pageSize);
      const rest = lookups.slice(i + pageSize);
      const lRes = await fetchJson(ctx, 'tweets', { ids: chunk.join(','), ...X_RICH_TWEET_QUERY });
      if (!lRes.ok) {
        return failSync(lRes.response, totalEmitted);
      }
      const lPage = parsePostsPage(lRes.payload);
      await recordPaid(ctx, 'post_lookup', lPage.posts.length);
      const items: NormalizedItem[] = [];
      const returned = new Set(lPage.posts.map((r) => idStr(r.id)!));
      for (const raw of lPage.posts) {
        const id = idStr(raw.id)!;
        items.push(norm(raw, lPage, await resolveTs(id), takeFolders(id).folders));
      }
      for (const id of lPage.deletedIds) {
        items.push(await tomb(id, 'not_found'));
      }
      for (const id of chunk.filter((c) => !returned.has(c) && !lPage.deletedIds.includes(c))) {
        items.push(await tomb(id, 'unavailable'));
      }
      await ctx.emit({ items, cursor: makeCursor(undefined, rest), done: rest.length === 0 });
      totalEmitted += items.length;
    }
    return { outcome: 'ok', items_emitted: totalEmitted };
  }

  return { descriptor: X_SOURCE_DESCRIPTOR, sync, identify };
}

export const xConnector: Connector = createXConnector();
