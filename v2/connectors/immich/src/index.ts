// Immich Photo Library Connector (push over /v1/ingest OR direct HTTP pull via ctx.http).
// Zero ambient host access: never imports node:fs/node:child_process, never calls fetch(), never reads process.env.

import type * as Core from '@olympus/memory-core';
import { buildImmichBatch, type ImmichAlbumRow, type ImmichAssetRow } from './normalize.ts';

export * from './normalize.ts';

const PART = 'photos';
const PAGE_SIZE = 100; // number-ok: Immich metadata search page size bounded well below PUSH_BATCH_MAX_ITEMS

export const IMMICH_SOURCE_DESCRIPTOR: Core.SourceDescriptor = Object.freeze<Core.SourceDescriptor>(
  {
    sourceId: 'immich',
    displayName: 'Immich',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M12 2a4 4 0 0 1 3.46 2h.04a4 4 0 0 1 3.96 4.53 4 4 0 0 1 1.54 5.47 4 4 0 0 1-3.5 6' +
      ' 4 4 0 0 1-5.5 1.46A4 4 0 0 1 6.5 20a4 4 0 0 1-3.5-6 4 4 0 0 1 1.54-5.47A4 4 0 0 1 8.5 4h.04A4 4 0 0 1 12 2Z"/></svg>',
    auth: { kind: 'none' },
    capabilities: {
      folders: true,
      conversations: false,
      labels: true,
      senders: false,
      media: true,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'folder', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Photos & Albums',
        recordKind: 'image',
        freshness: { mode: 'push', localScheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  },
);

export interface ImmichConnectorOptions {
  /** Optional direct Immich API base URL (e.g. http://127.0.0.1:2283/api) for pull mode. */
  readonly apiBaseUrl?: string;
}

interface ImmichSearchResponse {
  readonly assets?: {
    readonly items?: readonly ImmichAssetRow[];
    readonly nextPage?: string | number | null;
  };
}

export function createImmichConnector(options: ImmichConnectorOptions = {}): Core.Connector {
  const base = options.apiBaseUrl ? options.apiBaseUrl.replace(/\/?$/, '/') : null;
  const descriptor: Core.SourceDescriptor = base
    ? Object.freeze<Core.SourceDescriptor>({
        ...IMMICH_SOURCE_DESCRIPTOR,
        auth: {
          kind: 'api_key',
          label: 'Immich API Key',
          placement: { in: 'header', name: 'x-api-key' },
        },
        http: Object.freeze({ signed: Object.freeze([new URL(base).origin]) }),
      })
    : IMMICH_SOURCE_DESCRIPTOR;

  return {
    descriptor,
    async identify(ctx) {
      if (!base) {
        return { external_account_id: ctx.accountId, display_name: 'Immich' };
      }
      const res = await ctx.http({
        method: 'GET',
        url: new URL('server/ping', base).toString(),
        signal: ctx.signal,
      });
      if (res.outcome !== 'ok') {
        throw new Error(`Immich ping failed (${res.outcome}): ${res.message}`);
      }
      return { external_account_id: `immich:${new URL(base).host}`, display_name: 'Immich' };
    },
    async sync(ctx): Promise<Core.ConnectorSyncResult> {
      if (ctx.partId && ctx.partId !== PART) {
        return {
          outcome: 'item_bad',
          items_emitted: 0,
          message: `Unsupported part: ${ctx.partId}`,
        };
      }
      if (!base) {
        return {
          outcome: 'ok',
          items_emitted: 0,
          message: 'Immich push mode ready (push from Immich host via /v1/ingest).',
        };
      }
      if (ctx.signal.aborted) {
        return { outcome: 'transient', items_emitted: 0, message: 'Aborted' };
      }

      const cur = await ctx.getCursor();
      const updatedAfter = typeof cur.updated_after === 'string' ? cur.updated_after : undefined;

      const albumsRes = await ctx.http({
        method: 'GET',
        url: new URL('albums', base).toString(),
        signal: ctx.signal,
      });
      if (albumsRes.outcome !== 'ok') {
        return { outcome: albumsRes.outcome, items_emitted: 0, message: albumsRes.message };
      }
      const albums = JSON.parse(albumsRes.bodyText) as ImmichAlbumRow[];
      const syncedAtMs = Date.now();
      let page = 1;
      let maxUpdatedAt = updatedAfter ?? '';
      let emitted = 0;

      for (;;) {
        if (ctx.signal.aborted) {
          return { outcome: 'transient', items_emitted: emitted, message: 'Aborted' };
        }
        const searchBody: Record<string, unknown> = {
          page,
          size: Math.min(PAGE_SIZE, ctx.limits.PUSH_BATCH_MAX_ITEMS),
          type: 'IMAGE',
          withExif: true,
          order: 'asc',
          ...(updatedAfter ? { updatedAfter } : {}),
        };
        const searchRes = await ctx.http({
          method: 'POST',
          url: new URL('search/metadata', base).toString(),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(searchBody),
          signal: ctx.signal,
        });
        if (searchRes.outcome !== 'ok') {
          return { outcome: searchRes.outcome, items_emitted: emitted, message: searchRes.message };
        }
        const parsed = JSON.parse(searchRes.bodyText) as ImmichSearchResponse;
        const rawItems = parsed.assets?.items ?? [];
        const withThumbUrls: ImmichAssetRow[] = rawItems.map((asset) => {
          if (asset.updatedAt && asset.updatedAt > maxUpdatedAt) {
            maxUpdatedAt = asset.updatedAt;
          }
          return {
            ...asset,
            thumbnail_url: new URL(
              `assets/${encodeURIComponent(asset.id)}/thumbnail?size=thumbnail`,
              base,
            ).toString(),
            thumbnail_mime_type: 'image/webp',
          };
        });
        const hasNext =
          parsed.assets?.nextPage !== null &&
          parsed.assets?.nextPage !== undefined &&
          rawItems.length > 0;
        const batch = buildImmichBatch({
          ...(page === 1 ? { albums } : {}),
          assets: withThumbUrls,
          synced_at_ms: syncedAtMs,
          cursor: maxUpdatedAt ? { updated_after: maxUpdatedAt } : cur,
          done: !hasNext,
        });
        await ctx.emit(batch);
        emitted += batch.items.length;
        if (!hasNext) break;
        page += 1;
      }
      return { outcome: 'ok', items_emitted: emitted };
    },
  };
}

export const immichConnector: Core.Connector = createImmichConnector();
