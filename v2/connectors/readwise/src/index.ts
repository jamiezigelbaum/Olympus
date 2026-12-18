// Readwise Connector: highlights, books, and articles (M3, Plan §9, R34).
// Declarative API-key auth; never handles raw credentials or calls fetch directly.

import type * as Core from '@olympus/memory-core';

const PART = 'highlights';

export const READWISE_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'readwise',
    displayName: 'Readwise',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M4 5h16v2H4V5Zm0 6h16v2H4v-2Zm0 6h10v2H4v-2Z"/></svg>',
    auth: {
      kind: 'api_key',
      label: 'Readwise Access Token',
      placement: { in: 'header', name: 'Authorization', prefix: 'Token ' },
      help_url: 'https://readwise.io/access_token',
    },
    http: { signed: ['https://readwise.io'] },
    capabilities: {
      folders: true,
      conversations: false,
      labels: true,
      senders: true,
      media: false,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'folder', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Highlights & Books',
        recordKind: 'bookmark',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  });

interface ReadwiseTag {
  readonly id?: number;
  readonly name?: string;
}

interface ReadwiseHighlight {
  readonly id: number;
  readonly text?: string;
  readonly note?: string | null;
  readonly location?: number | null;
  readonly highlighted_at?: string | null;
  readonly updated_at?: string | null;
  readonly is_deleted?: boolean;
  readonly tags?: readonly ReadwiseTag[];
}

interface ReadwiseBook {
  readonly user_book_id: number;
  readonly title?: string;
  readonly author?: string | null;
  readonly category?: string | null;
  readonly source_url?: string | null;
  readonly readwise_url?: string | null;
  readonly book_tags?: readonly ReadwiseTag[];
  readonly highlights?: readonly ReadwiseHighlight[];
}

interface ReadwiseExportPage {
  readonly count?: number;
  readonly nextPageCursor?: string | null;
  readonly results?: readonly ReadwiseBook[];
}

export interface ReadwiseConnectorOptions {
  readonly apiBaseUrl?: string;
}

function parseIsoMs(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : fallback;
}

export function createReadwiseConnector(options: ReadwiseConnectorOptions = {}): Core.Connector {
  const base = (options.apiBaseUrl ?? 'https://readwise.io/api/v2').replace(/\/?$/, '/');
  const origin = new URL(base).origin;
  const descriptor =
    origin === READWISE_SOURCE_DESCRIPTOR.http?.signed[0]
      ? READWISE_SOURCE_DESCRIPTOR
      : Object.freeze({
          ...READWISE_SOURCE_DESCRIPTOR,
          http: Object.freeze({ signed: Object.freeze([origin]) }),
        });

  async function identify(ctx: Core.ConnectorContext) {
    const res = await ctx.http({
      method: 'GET',
      url: new URL('auth/', base).toString(),
      signal: ctx.signal,
    });
    if (res.outcome !== 'ok') {
      throw new Error(`Readwise auth check failed (${res.outcome}): ${res.message}`);
    }
    return { external_account_id: 'readwise-owner', display_name: 'Readwise' };
  }

  async function sync(ctx: Core.ConnectorContext): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== PART) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    const cur = await ctx.getCursor();
    const updatedAfter = typeof cur.updated_after === 'string' ? cur.updated_after : undefined;
    let pageCursor = typeof cur.page_cursor === 'string' ? cur.page_cursor : undefined;
    let maxUpdatedMs = typeof cur.max_updated_ms === 'number' ? cur.max_updated_ms : 0;
    let total = 0;

    for (;;) {
      if (ctx.signal.aborted) {
        return { outcome: 'transient', items_emitted: total, message: 'Aborted' };
      }
      const u = new URL('export/', base);
      if (updatedAfter) u.searchParams.set('updatedAfter', updatedAfter);
      if (pageCursor) u.searchParams.set('pageCursor', pageCursor);
      const res = await ctx.http({ method: 'GET', url: u.toString(), signal: ctx.signal });
      if (res.outcome !== 'ok') {
        return {
          outcome: res.outcome,
          items_emitted: total,
          message: res.message,
          ...(res.outcome === 'rate_limited' && res.retryAfterMs !== undefined
            ? { retry_after_ms: res.retryAfterMs }
            : {}),
        };
      }
      let page: ReadwiseExportPage;
      try {
        page = JSON.parse(res.bodyText) as ReadwiseExportPage;
      } catch {
        return { outcome: 'item_bad', items_emitted: total, message: 'Invalid Readwise JSON' };
      }

      const now = ctx.nowMs();
      const folders: Core.NormalizedFolder[] = [];
      const seenFolders = new Set<string>();
      const items: Core.NormalizedItem[] = [];

      for (const book of page.results ?? []) {
        const bookTitle = book.title?.trim() || `Book ${book.user_book_id}`;
        const category = book.category?.trim() || 'highlights';
        const folderId = `cat:${category}`;
        if (!seenFolders.has(folderId)) {
          seenFolders.add(folderId);
          folders.push({ external_id: folderId, grouping_kind: 'folder', name: category });
        }
        for (const hl of book.highlights ?? []) {
          if (hl.id === undefined || hl.id === null || String(hl.id).trim() === '') continue;
          const ts = parseIsoMs(hl.updated_at ?? hl.highlighted_at, now);
          if (ts > maxUpdatedMs) maxUpdatedMs = ts;
          const extId = `hl:${hl.id}`;
          if (hl.is_deleted) {
            items.push({
              part: PART,
              external_id: extId,
              media_kind: 'bookmark',
              title: bookTitle,
              body_text: null,
              authored_at: ts,
              saved_at: ts,
              status: 'deleted',
            });
            continue;
          }
          const lines = [hl.text?.trim() ?? ''];
          if (hl.note?.trim()) lines.push(`Note: ${hl.note.trim()}`);
          const tagNames = [...(book.book_tags ?? []), ...(hl.tags ?? [])]
            .map((t) => t.name?.trim())
            .filter((t): t is string => Boolean(t));
          if (tagNames.length > 0) lines.push(`Tags: ${tagNames.join(', ')}`);
          const authorName = book.author?.trim() || null;
          const canonicalUrl = book.source_url?.trim() || book.readwise_url?.trim() || undefined;
          items.push({
            part: PART,
            external_id: extId,
            media_kind: 'bookmark',
            title: authorName ? `${bookTitle} — ${authorName}` : bookTitle,
            body_text: lines.filter(Boolean).join('\n\n'),
            authored_at: parseIsoMs(hl.highlighted_at, ts),
            saved_at: ts,
            ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
            folder_external_ids: [folderId],
            ...(authorName
              ? {
                  sender: {
                    is_from_me: false,
                    identities: [
                      {
                        kind: 'handle',
                        value_norm: authorName.toLowerCase(),
                        display_name: authorName,
                        name_source: 'profile',
                      },
                    ],
                  },
                }
              : {}),
            status: 'live',
          });
        }
      }

      pageCursor = page.nextPageCursor ?? undefined;
      const done = !pageCursor;
      const nextCursor: Record<string, unknown> = done
        ? {
            updated_after: new Date(maxUpdatedMs > 0 ? maxUpdatedMs : now).toISOString(),
            max_updated_ms: maxUpdatedMs > 0 ? maxUpdatedMs : now,
          }
        : {
            ...(updatedAfter ? { updated_after: updatedAfter } : {}),
            page_cursor: pageCursor,
            max_updated_ms: maxUpdatedMs,
          };
      const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
      const folderBatches: Core.NormalizedFolder[][] = [];
      for (let i = 0; i < folders.length; i += maxBatch) {
        folderBatches.push(folders.slice(i, i + maxBatch));
      }
      for (let fi = 0; fi + 1 < folderBatches.length; fi += 1) {
        await ctx.emit({
          items: [],
          folders: folderBatches[fi],
          done: false,
        });
      }
      const tailFolders =
        folderBatches.length > 0 ? folderBatches[folderBatches.length - 1] : undefined;
      if (items.length === 0) {
        await ctx.emit({
          items: [],
          ...(tailFolders?.length ? { folders: tailFolders } : {}),
          cursor: nextCursor,
          done,
        });
      } else {
        for (let i = 0, b = 0; i < items.length; i += maxBatch, b += 1) {
          const slice = items.slice(i, i + maxBatch);
          const isLastSlice = i + maxBatch >= items.length;
          const batchFolders = b === 0 ? tailFolders : undefined;
          await ctx.emit({
            items: slice,
            ...(batchFolders?.length ? { folders: batchFolders } : {}),
            ...(isLastSlice ? { cursor: nextCursor, done } : {}),
          });
        }
      }
      total += items.length;
      if (done) break;
    }

    return { outcome: 'ok', items_emitted: total };
  }

  return { descriptor, sync, identify };
}

export const readwiseConnector: Core.Connector = createReadwiseConnector();
