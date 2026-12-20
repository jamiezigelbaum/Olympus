// Dropbox Connector: files part (OAuth 2.0 + PKCE, recursive list_folder cursors, 409 reset recovery).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).
import * as Core from '@olympus/memory-core';
import * as N from './normalize.ts';

export { encodeDropboxApiArg, TEXT_INLINE_MAX_BYTES } from './normalize.ts';

const PART = 'files';
const API_BASE = 'https://api.dropboxapi.com/2';
const CONTENT_BASE = 'https://content.dropboxapi.com/2';
const DEFAULT_PAGE_SIZE = 2_000;
const LIST_MAX_LIMIT = 2_000;

export const DROPBOX_SOURCE_DESCRIPTOR: Core.SourceDescriptor =
  Object.freeze<Core.SourceDescriptor>({
    sourceId: 'dropbox',
    displayName: 'Dropbox',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M6 2 0 6l6 4 6-4-6-4zm12 0-6 4 6 4 6-4-6-4zM0 14l6 4 6-4-6-4-6 4zm' +
      '18-4-6 4 6 4 6-4-6-4zM6 19.2l6 3.8 6-3.8-6-3.8-6 3.8z"/></svg>',
    auth: {
      kind: 'oauth2',
      pkce: true,
      clientAuth: 'body',
      authUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      revocationUrl: 'https://api.dropboxapi.com/2/auth/token/revoke',
      scopes: ['files.metadata.read', 'files.content.read', 'sharing.read', 'account_info.read'],
      extraAuthParams: { token_access_type: 'offline' },
      defaultClientId: '1y1l05nqd24xaaw',
      callbackRelayUrl: 'https://auth.olympusplugin.ai/oauth/callback/',
    },
    http: { signed: ['https://api.dropboxapi.com', 'https://content.dropboxapi.com'] },
    capabilities: {
      folders: true,
      conversations: false,
      labels: false,
      senders: false,
      media: true,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'folder', 'item'],
    parts: [
      {
        partId: PART,
        displayName: 'Files',
        recordKind: 'document',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ],
  });

export type DropboxConnectorOptions = {
  readonly apiBaseUrl?: string;
  readonly contentBaseUrl?: string;
  readonly pageSize?: number;
};
type Ctx = Core.ConnectorContext;
type HttpFail = Exclude<Core.ConnectorHttpResponse, { readonly outcome: 'ok' }>;
const FAIL = Symbol('dropbox-sync-fail');
type FailBox = { readonly [FAIL]: HttpFail };
const isFail = (e: unknown): e is FailBox => Boolean(e && typeof e === 'object' && FAIL in e);
const bad = (message: string, status = 0): FailBox => ({
  [FAIL]: { outcome: 'item_bad', status, message },
});
const aborted = (): FailBox => ({
  [FAIL]: { outcome: 'transient', status: null, message: 'Aborted' },
});
function isCursorReset(res: Core.ConnectorHttpResponse): boolean {
  if (res.status !== 409) return false;
  if (res.outcome === 'ok') return res.bodyText.toLowerCase().includes('reset');
  if (res.outcome !== 'item_bad') return false;
  const msg = res.message.trim();
  return msg.toLowerCase().includes('reset') || /^request rejected \(409\)$/i.test(msg);
}
export function createDropboxConnector(options: DropboxConnectorOptions = {}): Core.Connector {
  const apiBase = (options.apiBaseUrl ?? API_BASE).replace(/\/+$/, '');
  const contentBase = (options.contentBaseUrl ?? CONTENT_BASE).replace(/\/+$/, '');
  const [apiOrigin, contentOrigin] = [new URL(apiBase).origin, new URL(contentBase).origin];
  const signed = apiOrigin === contentOrigin ? [apiOrigin] : [apiOrigin, contentOrigin];
  const def = DROPBOX_SOURCE_DESCRIPTOR.http?.signed;
  const descriptor: Core.SourceDescriptor =
    signed.length === 2 && signed[0] === def?.[0] && signed[1] === def?.[1]
      ? DROPBOX_SOURCE_DESCRIPTOR
      : Object.freeze({
          ...DROPBOX_SOURCE_DESCRIPTOR,
          http: Object.freeze({ signed: Object.freeze(signed) }),
        });
  const pageSize = Math.max(
    1,
    Math.min(Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE), LIST_MAX_LIMIT),
  );
  async function postApi(ctx: Ctx, path: string, body: string) {
    if (ctx.signal.aborted) throw aborted();
    return ctx.http({
      method: 'POST',
      url: `${apiBase}/${path}`,
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: ctx.signal,
    });
  }
  async function identify(ctx: Ctx): Promise<Core.ConnectorAccountIdentity> {
    try {
      const res = await postApi(ctx, 'users/get_current_account', 'null');
      if (res.outcome !== 'ok') throw { [FAIL]: res } as FailBox;
      const payload = N.parseJson(res.bodyText);
      const account = payload ? N.parseAccount(payload) : null;
      if (!account) throw bad('Invalid Dropbox account response', res.status);
      return account;
    } catch (e) {
      if (!isFail(e)) throw e;
      throw new Error(`Dropbox identify failed (${e[FAIL].outcome}): ${e[FAIL].message}`);
    }
  }
  async function downloadText(ctx: Ctx, fileId: string): Promise<string | undefined> {
    if (ctx.signal.aborted) throw aborted();
    const res = await ctx.http({
      method: 'POST',
      url: `${contentBase}/files/download`,
      headers: { 'Dropbox-API-Arg': N.encodeDropboxApiArg({ path: fileId }) },
      signal: ctx.signal,
    });
    if (res.outcome === 'ok') return res.bodyText;
    if (res.outcome === 'item_bad') return undefined;
    throw { [FAIL]: res } as FailBox;
  }
  async function sync(ctx: Ctx): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== PART) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    const maxExtractBytes = ctx.limits.EXTRACT_MAX_FILE_BYTES;
    const maxBatch = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
    const listLimit = Math.max(1, Math.min(pageSize, LIST_MAX_LIMIT));
    let [total, skipped] = [0, 0];
    try {
      const savedCursor = await ctx.getCursor();
      let dropboxCursor = N.str(savedCursor.dropbox_cursor);
      let bootstrapDone = savedCursor.bootstrap_done === true;
      let didReset = savedCursor.did_reset === true || savedCursor.force_full_crawl === true;
      for (;;) {
        const isBootstrap = !bootstrapDone;
        const body = dropboxCursor
          ? JSON.stringify({ cursor: dropboxCursor })
          : JSON.stringify({ path: '', recursive: true, include_deleted: true, limit: listLimit });
        const path = dropboxCursor ? 'files/list_folder/continue' : 'files/list_folder';
        const res = await postApi(ctx, path, body);
        if (dropboxCursor && isCursorReset(res) && !didReset) {
          didReset = true;
          dropboxCursor = undefined;
          bootstrapDone = false;
          continue;
        }
        if (res.outcome !== 'ok') throw { [FAIL]: res } as FailBox;
        const payload = N.parseJson(res.bodyText);
        const page = payload ? N.parseListPage(payload) : null;
        if (!page) throw bad('Invalid Dropbox list_folder response', res.status);
        const folders = new Map<string, Core.NormalizedFolder>();
        const items: Core.NormalizedItem[] = [];
        for (const entry of page.entries) {
          const tag = N.str(entry['.tag']);
          if (tag === 'folder') {
            const folderPath = N.entryPath(entry);
            if (folderPath && Core.isJunkFilePath(folderPath, { isDirectory: true })) {
              skipped += 1;
              continue;
            }
            N.normalizeFolderEntry(entry, folders);
          } else if (tag === 'file') {
            const [id, name, size] = [N.str(entry.id), N.str(entry.name), N.nonNegInt(entry.size)];
            if (!id || !name) {
              skipped += 1;
              continue;
            }
            const filePath = N.entryPath(entry);
            if (Core.isJunkFilePath(filePath || name)) {
              skipped += 1;
              continue;
            }
            if (isBootstrap && !didReset && (await ctx.isKnownExternalId(id))) {
              skipped += 1;
              continue;
            }
            const parentPath = N.parentPathOf(filePath);
            const folderMode =
              parentPath && ctx.getFolderSyncMode ? await ctx.getFolderSyncMode(parentPath) : null;
            if (folderMode === 'skip') {
              skipped += 1;
              continue;
            }
            const namesOnly = folderMode === 'names_only';
            const bodyText =
              !namesOnly && entry.is_downloadable !== false && N.isInlineTextFile(name, size)
                ? await downloadText(ctx, id)
                : undefined;
            const item = N.buildFileItem(
              entry,
              PART,
              contentBase,
              maxExtractBytes,
              ctx.nowMs(),
              folders,
              bodyText,
              namesOnly ? { namesOnly: true } : undefined,
            );
            if (item) items.push(item);
            else skipped += 1;
          } else if (tag === 'deleted') {
            const tomb = N.buildDeletedItem(entry, PART, ctx.nowMs());
            if (tomb) items.push(tomb);
            else skipped += 1;
          }
        }
        const folderList = [...folders.values()];
        for (let i = 0; i + maxBatch < folderList.length; i += maxBatch) {
          await ctx.emit({ folders: folderList.slice(i, i + maxBatch), items: [], done: false });
        }
        const remFolders =
          folderList.length > maxBatch
            ? folderList.slice(folderList.length - (folderList.length % maxBatch || maxBatch))
            : folderList;
        const nextBootstrapDone = bootstrapDone || !page.hasMore;
        for (let i = 0; i + maxBatch < items.length; i += maxBatch) {
          await ctx.emit({
            ...(i === 0 && remFolders.length > 0 ? { folders: remFolders } : {}),
            items: items.slice(i, i + maxBatch),
            done: false,
          });
        }
        const remItems =
          items.length > maxBatch
            ? items.slice(items.length - (items.length % maxBatch || maxBatch))
            : items;
        await ctx.emit({
          ...(items.length <= maxBatch && remFolders.length > 0 ? { folders: remFolders } : {}),
          items: remItems,
          cursor: {
            dropbox_cursor: page.cursor,
            bootstrap_done: nextBootstrapDone,
            ...(didReset && page.hasMore ? { did_reset: true } : {}),
          },
          done: !page.hasMore,
        });
        total += items.length;
        dropboxCursor = page.cursor;
        bootstrapDone = nextBootstrapDone;
        if (!page.hasMore) {
          didReset = false;
          break;
        }
      }
      return {
        outcome: 'ok',
        items_emitted: total,
        ...(skipped ? { items_skipped: skipped } : {}),
      };
    } catch (e) {
      if (!isFail(e)) throw e;
      const { outcome, message } = e[FAIL];
      const retry = outcome === 'rate_limited' ? { retry_after_ms: e[FAIL].retryAfterMs } : {};
      return {
        outcome,
        items_emitted: total,
        ...(skipped ? { items_skipped: skipped } : {}),
        message,
        ...retry,
      };
    }
  }
  const MIME_BY_EXT: Readonly<Record<string, string>> = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    json: 'application/json',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    heic: 'image/heic',
    eml: 'message/rfc822',
  };

  async function fetchOriginal(
    ctx: Ctx,
    target: Core.ConnectorOriginalTarget,
  ): Promise<Core.ConnectorFetchedOriginal | null> {
    if (ctx.signal.aborted) return null;
    const res = await ctx.http({
      method: 'POST',
      url: `${contentBase}/files/download`,
      headers: { 'Dropbox-API-Arg': N.encodeDropboxApiArg({ path: target.external_id }) },
      signal: ctx.signal,
    });
    if (res.outcome !== 'ok') return null;
    const bytes = res.bodyBytes ?? new Uint8Array(Buffer.from(res.bodyText, 'utf8'));
    const apiResult = N.parseJson(res.headers['dropbox-api-result'] ?? '');
    const apiName =
      typeof apiResult?.name === 'string' && apiResult.name.trim() ? apiResult.name.trim() : null;
    const filename = apiName ?? target.title?.trim() ?? target.external_id;
    const ext = filename.includes('.')
      ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase()
      : '';
    const mime_type =
      MIME_BY_EXT[ext] ??
      res.headers['content-type']?.split(';')[0]?.trim() ??
      'application/octet-stream';
    return { bytes, mime_type, filename };
  }

  return { descriptor, sync, identify, fetchOriginal };
}
export const dropboxConnector: Core.Connector = createDropboxConnector();
