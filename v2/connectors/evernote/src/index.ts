// Evernote Connector: notebooks & notes with ENML-to-text conversion (M3, Plan §9, R34).
// Declarative token auth; never handles raw credentials or calls fetch directly.

import type * as Core from '@olympus/memory-core';

const PART = 'notes';

export const EVERNOTE_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'evernote',
    displayName: 'Evernote',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/></svg>',
    auth: {
      kind: 'api_key',
      label: 'Evernote Access Token',
      placement: { in: 'header', name: 'Authorization', prefix: 'Bearer ' },
    },
    http: { signed: ['https://www.evernote.com'] },
    capabilities: {
      folders: true,
      conversations: false,
      labels: true,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'notebook', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Notes & Notebooks',
        recordKind: 'document',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  });

export function stripEnmlToText(enml: string): string {
  return enml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<(?:br|div|p|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface EvernoteNotebook {
  readonly guid: string;
  readonly name: string;
}

interface EvernoteNote {
  readonly guid: string;
  readonly title?: string;
  readonly content?: string;
  readonly notebookGuid?: string;
  readonly created?: number;
  readonly updated?: number;
  readonly deleted?: number | null;
  readonly tagNames?: readonly string[];
}

interface EvernoteSyncPage {
  readonly notebooks?: readonly EvernoteNotebook[];
  readonly notes?: readonly EvernoteNote[];
  readonly next_cursor?: string | null;
  readonly high_water_usn?: number;
}

export interface EvernoteConnectorOptions {
  readonly apiBaseUrl?: string;
}

export function createEvernoteConnector(options: EvernoteConnectorOptions = {}): Core.Connector {
  const base = (options.apiBaseUrl ?? 'https://www.evernote.com/api/v1').replace(/\/?$/, '/');
  const origin = new URL(base).origin;
  const descriptor =
    origin === EVERNOTE_SOURCE_DESCRIPTOR.http?.signed[0]
      ? EVERNOTE_SOURCE_DESCRIPTOR
      : Object.freeze({
          ...EVERNOTE_SOURCE_DESCRIPTOR,
          http: Object.freeze({ signed: Object.freeze([origin]) }),
        });

  async function identify(ctx: Core.ConnectorContext) {
    const res = await ctx.http({
      method: 'GET',
      url: new URL('user', base).toString(),
      signal: ctx.signal,
    });
    if (res.outcome !== 'ok') {
      throw new Error(`Evernote identify failed (${res.outcome}): ${res.message}`);
    }
    let parsed: { id?: string | number; username?: string; name?: string };
    try {
      parsed = JSON.parse(res.bodyText) as {
        id?: string | number;
        username?: string;
        name?: string;
      };
    } catch {
      throw new Error('Evernote identify failed (item_bad): Invalid Evernote user JSON');
    }
    return {
      external_account_id: String(parsed.id ?? 'evernote-owner'),
      display_name: parsed.name || parsed.username || 'Evernote',
    };
  }

  async function sync(ctx: Core.ConnectorContext): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== PART) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    const cur = await ctx.getCursor();
    const startUsn = typeof cur.high_water_usn === 'number' ? cur.high_water_usn : 0;
    let pendingUsn =
      typeof cur.pending_high_water_usn === 'number' ? cur.pending_high_water_usn : startUsn;
    let pageCursor = typeof cur.page_cursor === 'string' ? cur.page_cursor : undefined;
    const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
    let total = 0;

    for (;;) {
      if (ctx.signal.aborted) {
        return { outcome: 'transient', items_emitted: total, message: 'Aborted' };
      }
      const u = new URL('sync', base);
      if (startUsn > 0) u.searchParams.set('after_usn', String(startUsn));
      if (pageCursor) u.searchParams.set('cursor', pageCursor);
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
      let page: EvernoteSyncPage;
      try {
        page = JSON.parse(res.bodyText) as EvernoteSyncPage;
      } catch {
        return { outcome: 'item_bad', items_emitted: total, message: 'Invalid Evernote JSON' };
      }

      const now = ctx.nowMs();
      const folders: Core.NormalizedFolder[] = (page.notebooks ?? []).map((nb) => ({
        external_id: nb.guid,
        grouping_kind: 'notebook',
        name: nb.name,
      }));
      const items: Core.NormalizedItem[] = (page.notes ?? []).map((note) => {
        const ts = note.updated ?? note.created ?? now;
        if (note.deleted) {
          return {
            part: PART,
            external_id: note.guid,
            media_kind: 'document',
            title: note.title?.trim() || 'Deleted note',
            body_text: null,
            authored_at: ts,
            saved_at: ts,
            status: 'deleted',
          };
        }
        const text = stripEnmlToText(note.content ?? '');
        const tagLine = note.tagNames?.length ? `\n\nTags: ${note.tagNames.join(', ')}` : '';
        return {
          part: PART,
          external_id: note.guid,
          media_kind: 'document',
          title: note.title?.trim() || 'Untitled note',
          body_text: `${text}${tagLine}`.trim(),
          authored_at: note.created ?? ts,
          saved_at: ts,
          ...(note.notebookGuid ? { folder_external_ids: [note.notebookGuid] } : {}),
          status: 'live',
        };
      });

      if (typeof page.high_water_usn === 'number' && page.high_water_usn > pendingUsn) {
        pendingUsn = page.high_water_usn;
      }
      pageCursor = page.next_cursor ?? undefined;
      const done = !pageCursor;
      const nextCursor: Record<string, unknown> = done
        ? { high_water_usn: pendingUsn }
        : { high_water_usn: startUsn, pending_high_water_usn: pendingUsn, page_cursor: pageCursor };
      const folderBatches: Core.NormalizedFolder[][] = [];
      for (let i = 0; i < folders.length; i += maxBatch) {
        folderBatches.push(folders.slice(i, i + maxBatch));
      }
      for (let fi = 0; fi + 1 < folderBatches.length; fi += 1) {
        await ctx.emit({ items: [], folders: folderBatches[fi], done: false });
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

export const evernoteConnector: Core.Connector = createEvernoteConnector();
