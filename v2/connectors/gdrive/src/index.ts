// Google Drive Connector: docs part (Drive API v3, declarative OAuth 2.0 + PKCE).
// Never handles credentials, never calls global fetch, never reads process.env.
import * as Core from '@olympus/memory-core';
import * as N from './normalize.ts';

const GDRIVE_DEFAULT_API_BASE = 'https://www.googleapis.com/drive/v3';
const GDRIVE_API_MAX_PAGE_SIZE = 1000;
const GDRIVE_DEFAULT_PAGE_SIZE = 100;
const FILE_FIELDS =
  'id,name,mimeType,parents,modifiedTime,createdTime,size,trashed,webViewLink,md5Checksum,version,owners(displayName,emailAddress)';
const FILES_LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`;
const CHANGES_LIST_FIELDS = `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`;

export const GDRIVE_SOURCE_DESCRIPTOR: Core.SourceDescriptor = Object.freeze<Core.SourceDescriptor>(
  {
    sourceId: 'gdrive',
    displayName: 'Google Drive',
    logoSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M7.71 3.5 1.15 15l3.43 5.95L11.14 9.5 7.71 3.5zm1.14 0 6.57 11.5h6.86L15.71 3.5H8.85zm6.01 12.5H8.29l-3.43 5.95h13.71L22 16h-7.14z"/>' +
      '</svg>',
    auth: {
      kind: 'oauth2',
      pkce: true,
      clientAuth: 'body',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      revocationUrl: 'https://oauth2.googleapis.com/revoke',
      scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid'],
      extraAuthParams: { access_type: 'offline', prompt: 'consent' },
      defaultClientId: '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com',
      defaultClientSecret: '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',
    },
    http: {
      signed: ['https://www.googleapis.com'],
      open: ['https://oauth2.googleapis.com'],
    },
    capabilities: {
      folders: true,
      conversations: false,
      labels: false,
      senders: true,
      media: true,
      children: false,
    },
    ruleGroupings: ['source', 'account', 'folder', 'person', 'item'],
    parts: [
      {
        partId: N.PART,
        displayName: 'Documents',
        recordKind: 'document',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ],
  },
);

export type GDriveConnectorOptions = { readonly apiBaseUrl?: string; readonly pageSize?: number };
type Ctx = Core.ConnectorContext;
type HttpFail = Exclude<Core.ConnectorHttpResponse, { readonly outcome: 'ok' }>;
const FAIL = Symbol('gdrive-sync-fail');
type FailBox = { readonly [FAIL]: HttpFail };
const isFail = (e: unknown): e is FailBox => Boolean(e && typeof e === 'object' && FAIL in e);
const bad = (message: string, status = 0): FailBox => ({
  [FAIL]: { outcome: 'item_bad', status, message },
});
function isExpiredPageToken(e: unknown): boolean {
  if (!isFail(e)) return false;
  const f = e[FAIL];
  if (f.status === 410) return true;
  if (f.status === 400) {
    const lower = f.message.toLowerCase();
    return (
      lower.includes('pagetoken') ||
      lower.includes('page token') ||
      lower.includes('invalid value') ||
      lower.includes('invalidstartpagetoken')
    );
  }
  return false;
}

export function createGDriveConnector(options: GDriveConnectorOptions = {}): Core.Connector {
  const apiBase = (options.apiBaseUrl ?? GDRIVE_DEFAULT_API_BASE).replace(/\/+$/, '');
  const origin = new URL(`${apiBase}/`).origin;
  const http = Object.freeze({ signed: Object.freeze([origin]) });
  const descriptor =
    origin === GDRIVE_SOURCE_DESCRIPTOR.http?.signed[0]
      ? GDRIVE_SOURCE_DESCRIPTOR
      : Object.freeze({ ...GDRIVE_SOURCE_DESCRIPTOR, http });
  const configuredPageSize = Math.max(
    1,
    Math.min(Math.floor(options.pageSize ?? GDRIVE_DEFAULT_PAGE_SIZE), GDRIVE_API_MAX_PAGE_SIZE),
  );

  async function request(ctx: Ctx, url: string): Promise<Core.ConnectorHttpResponse> {
    if (ctx.signal.aborted) {
      throw { [FAIL]: { outcome: 'transient', status: null, message: 'Aborted' } } as FailBox;
    }
    return await ctx.http({ method: 'GET', url, signal: ctx.signal });
  }

  async function getJson(ctx: Ctx, path: string, query: Readonly<Record<string, string>>) {
    const u = new URL(`${apiBase}/${path.replace(/^\/+/, '')}`);
    const qs = new URLSearchParams(query).toString();
    if (qs) u.search = qs;
    const res = await request(ctx, u.toString());
    if (res.outcome !== 'ok') throw { [FAIL]: res } as FailBox;
    const parsed = N.parseJson(res.bodyText);
    if (!parsed) throw bad('Invalid JSON response', res.status);
    return parsed;
  }

  async function fetchFileContent(ctx: Ctx, file: N.Rec) {
    const id = encodeURIComponent(N.str(file.id)!);
    const mime = N.normalizeMime(N.str(file.mimeType));
    const exportMime = N.exportMimeFor(mime);
    const sizeBytes = N.parseSize(file.size);
    const url = exportMime
      ? `${apiBase}/files/${id}/export?mimeType=${encodeURIComponent(exportMime)}`
      : !mime.startsWith(N.WORKSPACE_MIME_PREFIX) &&
          N.isPlainTextMime(mime) &&
          (sizeBytes === undefined || sizeBytes <= N.PLAIN_TEXT_MAX_BYTES)
        ? `${apiBase}/files/${id}?alt=media`
        : null;
    if (!url) return {};
    const res = await request(ctx, url);
    if (res.outcome === 'ok') return { bodyText: res.bodyText };
    if (res.outcome === 'item_bad') {
      const kind = exportMime ? 'export' : 'download';
      return { bodyText: null, skipNote: `${kind}_${res.status}: ${res.message}` };
    }
    throw { [FAIL]: res } as FailBox;
  }

  async function identify(ctx: Ctx): Promise<Core.ConnectorAccountIdentity> {
    try {
      const payload = await getJson(ctx, 'about', {
        fields: 'user(emailAddress,displayName,permissionId)',
      });
      const identity = N.parseAboutUser(payload);
      if (!identity) throw bad('Missing user emailAddress or permissionId');
      return identity;
    } catch (e) {
      if (!isFail(e)) throw e;
      throw new Error(`Google Drive identify failed (${e[FAIL].outcome}): ${e[FAIL].message}`);
    }
  }

  async function sync(ctx: Ctx): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== N.PART) {
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    }
    let [total, skipped] = [0, 0];
    const pageSz = Math.max(1, Math.min(configuredPageSize, ctx.limits.PUSH_BATCH_MAX_ITEMS));
    const extractMaxBytes = ctx.limits.EXTRACT_MAX_FILE_BYTES;
    const resolveParentsSyncMode = async (file: N.Rec): Promise<Core.SyncMode | null> => {
      if (!ctx.getFolderSyncMode) return null;
      const parents = N.asStrings(file.parents);
      if (parents.length === 0) return null;
      const modes: (Core.SyncMode | null)[] = [];
      for (const pid of parents) modes.push(await ctx.getFolderSyncMode(pid));
      return Core.resolveEffectiveSyncMode(modes);
    };
    const toItem = async (file: N.Rec, ownerEmail?: string, namesOnly = false) =>
      N.buildFileItem({
        file,
        apiBase,
        nowMs: ctx.nowMs(),
        extractMaxBytes,
        ownerEmail,
        namesOnly,
        ...(namesOnly ? {} : await fetchFileContent(ctx, file)),
      });

    try {
      const cur = await ctx.getCursor();
      const ownerEmail = N.str(cur.owner_email)?.toLowerCase();
      const baseCursor = ownerEmail ? { owner_email: ownerEmail } : {};
      let pageToken = N.str(cur.pageToken);
      let didReset = cur.did_reset === true || cur.force_full_crawl === true;

      if (pageToken) {
        let tokenExpired = false;
        for (;;) {
          let payload: N.Rec;
          try {
            payload = await getJson(ctx, 'changes', {
              pageToken,
              includeRemoved: 'true',
              spaces: 'drive',
              pageSize: String(pageSz),
              fields: CHANGES_LIST_FIELDS,
            });
          } catch (e) {
            if (isExpiredPageToken(e) && !didReset) {
              tokenExpired = true;
              didReset = true;
              pageToken = undefined;
              break;
            }
            throw e;
          }
          const [folders, items]: [Core.NormalizedFolder[], Core.NormalizedItem[]] = [[], []];
          for (const ch of N.asRecs(payload.changes)) {
            const file = N.asRec(ch.file);
            const fileId = N.str(ch.fileId) ?? N.str(file?.id);
            if (!fileId) continue;
            const mime = N.normalizeMime(N.str(file?.mimeType));
            if (ch.removed === true || file?.trashed === true) {
              if (mime !== N.FOLDER_MIME) items.push(N.makeTombstone(fileId, ctx.nowMs()));
            } else if (file && mime === N.FOLDER_MIME) {
              const f = N.normalizeFolder(file);
              if (f) folders.push(f);
            } else if (file && mime === N.SHORTCUT_MIME) {
              skipped += 1;
            } else if (file) {
              const folderMode = await resolveParentsSyncMode(file);
              if (folderMode === 'skip') {
                skipped += 1;
                continue;
              }
              items.push(await toItem(file, ownerEmail, folderMode === 'names_only'));
            }
          }
          const nextToken = N.str(payload.nextPageToken);
          const savedToken = nextToken ?? N.str(payload.newStartPageToken) ?? pageToken;
          await ctx.emit({
            ...(folders.length ? { folders } : {}),
            items,
            cursor: { ...baseCursor, pageToken: savedToken },
            done: !nextToken,
          });
          total += items.length;
          if (!nextToken) break;
          pageToken = nextToken;
        }
        if (tokenExpired) {
          // Fall through to full files bootstrap crawl below.
        }
      }
      if (!pageToken) {
        const overlapStop = ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS;
        let startPageToken = didReset ? undefined : N.str(cur.pendingStartPageToken);
        if (!startPageToken) {
          startPageToken = N.str((await getJson(ctx, 'changes/startPageToken', {})).startPageToken);
          if (!startPageToken) throw bad('Missing startPageToken from Drive API');
        }
        let filesToken = didReset ? undefined : N.str(cur.filesPageToken);
        let consec = didReset ? 0 : (N.num(cur.consecutiveKnown) ?? 0);

        for (;;) {
          const payload = await getJson(ctx, 'files', {
            q: 'trashed=false',
            orderBy: 'modifiedTime desc',
            pageSize: String(pageSz),
            fields: FILES_LIST_FIELDS,
            ...(filesToken ? { pageToken: filesToken } : {}),
          });
          let nextFilesToken = N.str(payload.nextPageToken);
          const [folders, items]: [Core.NormalizedFolder[], Core.NormalizedItem[]] = [[], []];

          for (const file of N.asRecs(payload.files)) {
            const fileId = N.str(file.id);
            if (!fileId) continue;
            const mime = N.normalizeMime(N.str(file.mimeType));
            if (mime === N.FOLDER_MIME) {
              const f = N.normalizeFolder(file);
              if (f) folders.push(f);
              continue;
            }
            if (mime === N.SHORTCUT_MIME) {
              skipped += 1;
              continue;
            }
            if (!didReset && (await ctx.isKnownExternalId(fileId))) {
              consec += 1;
              skipped += 1;
              if (consec >= overlapStop) {
                nextFilesToken = undefined;
                break;
              }
              continue;
            }
            consec = 0;
            const folderMode = await resolveParentsSyncMode(file);
            if (folderMode === 'skip') {
              skipped += 1;
              continue;
            }
            items.push(await toItem(file, ownerEmail, folderMode === 'names_only'));
          }

          const done = !nextFilesToken;
          const cursor = done
            ? { ...baseCursor, pageToken: startPageToken }
            : {
                ...baseCursor,
                pendingStartPageToken: startPageToken,
                filesPageToken: nextFilesToken,
                consecutiveKnown: consec,
                ...(didReset ? { did_reset: true } : {}),
              };
          await ctx.emit({ ...(folders.length ? { folders } : {}), items, cursor, done });
          total += items.length;
          if (done) break;
          filesToken = nextFilesToken;
        }
      }

      return {
        outcome: 'ok',
        items_emitted: total,
        ...(skipped > 0 ? { items_skipped: skipped } : {}),
      };
    } catch (e) {
      if (!isFail(e)) throw e;
      const { outcome, message } = e[FAIL];
      const retry = outcome === 'rate_limited' ? { retry_after_ms: e[FAIL].retryAfterMs } : {};
      return {
        outcome,
        items_emitted: total,
        ...(skipped > 0 ? { items_skipped: skipped } : {}),
        message,
        ...retry,
      };
    }
  }

  async function fetchOriginal(
    ctx: Ctx,
    target: Core.ConnectorOriginalTarget,
  ): Promise<Core.ConnectorFetchedOriginal | null> {
    if (ctx.signal.aborted) return null;
    const id = encodeURIComponent(target.external_id);
    const metaRes = await request(ctx, `${apiBase}/files/${id}?fields=name,mimeType`);
    if (metaRes.outcome !== 'ok') return null;
    const meta = N.parseJson(metaRes.bodyText);
    const name = (N.str(meta?.name) ?? target.title ?? target.external_id).trim();
    const mime = N.normalizeMime(N.str(meta?.mimeType));
    const isWorkspace = mime.startsWith(N.WORKSPACE_MIME_PREFIX);
    const dlUrl = isWorkspace
      ? `${apiBase}/files/${id}/export?mimeType=${encodeURIComponent('application/pdf')}`
      : `${apiBase}/files/${id}?alt=media`;
    const dlRes = await request(ctx, dlUrl);
    if (dlRes.outcome !== 'ok') return null;
    const bytes = dlRes.bodyBytes ?? new Uint8Array(Buffer.from(dlRes.bodyText, 'utf8'));
    const outMime = isWorkspace
      ? 'application/pdf'
      : mime || dlRes.headers['content-type']?.split(';')[0]?.trim() || 'application/octet-stream';
    const filename = isWorkspace && !name.toLowerCase().endsWith('.pdf') ? `${name}.pdf` : name;
    return { bytes, mime_type: outMime, filename };
  }

  return { descriptor, sync, identify, fetchOriginal };
}

export const gdriveConnector: Core.Connector = createGDriveConnector();
