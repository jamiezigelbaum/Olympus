// Gmail Connector: email part (OAuth 2.0 + PKCE, Gmail API v1, historyId + overlap catch-up).
// Declarative OAuth 2.0 + PKCE (no sign-in methods, never handles credentials, never calls fetch).
import * as Core from '@olympus/memory-core';
import * as N from './normalize.ts';

export { GMAIL_INLINE_TEXT_MAX_BYTES, htmlToText } from './normalize.ts';
export const GMAIL_API_MAX_RESULTS = 500; // number-ok: Gmail API v1 maxResults cap (1-500)
export const GMAIL_DEFAULT_PAGE_SIZE = 100; // number-ok: Gmail default list/history page size
export const GMAIL_FETCH_CONCURRENCY = 8; // number-ok: bounded parallel message fetch pool per sync
const HTTP_NOT_FOUND = 404; // number-ok: Gmail expired historyId / missing message status
const H_TYPES = ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'] as const;
const ME = 'gmail/v1/users/me/';
const enc = encodeURIComponent;
export const GMAIL_SOURCE_DESCRIPTOR: Core.SourceDescriptor = Object.freeze<Core.SourceDescriptor>({
  sourceId: 'gmail',
  displayName: 'Gmail',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/></svg>',
  auth: {
    kind: 'oauth2',
    pkce: true,
    clientAuth: 'body',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revocationUrl: 'https://oauth2.googleapis.com/revoke',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'openid'],
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
    defaultClientId: '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com',
    defaultClientSecret: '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',
  },
  http: {
    signed: ['https://gmail.googleapis.com'],
    open: ['https://oauth2.googleapis.com'],
  },
  capabilities: {
    folders: true,
    conversations: true,
    labels: true,
    senders: true,
    media: true,
    children: true,
  },
  ruleGroupings: ['source', 'account', 'folder', 'person', 'item'],
  parts: [
    {
      partId: N.PART,
      displayName: 'Email',
      recordKind: 'email',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
      costModel: { kind: 'free' },
    },
  ],
});
export type GmailConnectorOptions = { readonly apiBaseUrl?: string; readonly pageSize?: number };
type Ctx = Core.ConnectorContext;
type Conv = Core.NormalizedConversation;
type Item = Core.NormalizedItem;
type Folder = Core.NormalizedFolder;
type HttpFail = Exclude<Core.ConnectorHttpResponse, { readonly outcome: 'ok' }>;
const FAIL = Symbol('gmail-sync-fail');
type FailBox = { readonly [FAIL]: HttpFail };
const isFail = (e: unknown): e is FailBox => Boolean(e && typeof e === 'object' && FAIL in e);
const is404 = (e: unknown) =>
  isFail(e) && e[FAIL].outcome === 'item_bad' && e[FAIL].status === HTTP_NOT_FOUND;
const bad = (message: string, status = 0): FailBox => ({
  [FAIL]: { outcome: 'item_bad', status, message },
});
const hIds = (v: unknown) =>
  N.asRecs(v).flatMap((e) => {
    const id = N.idStr(N.asRec(e.message)?.id);
    return id ? [id] : [];
  });
function mergeConv(map: Map<string, Conv>, c: Conv | null) {
  if (!c) return;
  const p = map.get(c.external_id);
  if (!p) return void map.set(c.external_id, c);
  const seen = new Set((p.participants ?? []).map((x) => x.value_norm));
  const rest = (c.participants ?? []).filter((x) => !seen.has(x.value_norm));
  const last_item_at = Math.max(p.last_item_at ?? 0, c.last_item_at ?? 0) || null;
  const title = p.title !== '(no subject)' ? p.title : c.title;
  map.set(c.external_id, {
    ...p,
    title,
    last_item_at,
    participants: [...(p.participants ?? []), ...rest],
  });
}
async function emitChunked(
  ctx: Ctx,
  f: readonly Folder[],
  c: readonly Conv[],
  items: readonly Item[],
  cursor: N.Rec | undefined,
  done: boolean,
) {
  const max = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
  const curOpt = cursor !== undefined ? { cursor } : {};
  if (f.length <= max && c.length <= max && items.length <= max) {
    const opt = { ...(f.length ? { folders: f } : {}), ...(c.length ? { conversations: c } : {}) };
    await ctx.emit({ ...opt, items, ...curOpt, done });
    return items.length;
  }
  for (let i = 0; i < f.length; i += max)
    await ctx.emit({ folders: f.slice(i, i + max), items: [], done: false });
  for (let i = 0; i < c.length; i += max)
    await ctx.emit({ conversations: c.slice(i, i + max), items: [], done: false });
  if (!items.length) return (await ctx.emit({ items: [], ...curOpt, done }), 0);
  for (let i = 0; i < items.length; i += max) {
    const tail = i + max >= items.length ? { ...curOpt, done } : { done: false };
    await ctx.emit({ items: items.slice(i, i + max), ...tail });
  }
  return items.length;
}
export function createGmailConnector(options: GmailConnectorOptions = {}): Core.Connector {
  const base = (options.apiBaseUrl ?? 'https://gmail.googleapis.com')
    .replace(/\/gmail\/v1\/?$/, '')
    .replace(/\/?$/, '/');
  const origin = new URL(base).origin;
  const http = Object.freeze({ signed: Object.freeze([origin]) });
  const descriptor =
    origin === GMAIL_SOURCE_DESCRIPTOR.http?.signed[0]
      ? GMAIL_SOURCE_DESCRIPTOR
      : Object.freeze({ ...GMAIL_SOURCE_DESCRIPTOR, http });
  const rawSz = Math.floor(options.pageSize ?? GMAIL_DEFAULT_PAGE_SIZE);
  const sz = String(Math.max(1, Math.min(rawSz, GMAIL_API_MAX_RESULTS)));
  async function getJson(ctx: Ctx, path: string, params: readonly [string, string][] = []) {
    if (ctx.signal.aborted)
      throw { [FAIL]: { outcome: 'transient', status: null, message: 'Aborted' } } as FailBox;
    const u = new URL(path.replace(/^\//, ''), base);
    for (const [k, v] of params) u.searchParams.append(k, v);
    const res = await ctx.http({ method: 'GET', url: u.toString(), signal: ctx.signal });
    if (res.outcome !== 'ok') throw { [FAIL]: res } as FailBox;
    const p = N.parseJson(res.bodyText);
    if (!p) throw bad('Bad JSON', res.status);
    return p;
  }
  async function fetchProfile(ctx: Ctx) {
    const p = N.parseProfile(await getJson(ctx, `${ME}profile`));
    if (!p) throw bad('Missing emailAddress in Gmail profile');
    return p;
  }
  async function resolveLabelSyncMode(
    ctx: Ctx,
    labelIds: readonly string[],
  ): Promise<Core.SyncMode | null> {
    if (labelIds.length === 0) return null;
    const modes: (Core.SyncMode | null)[] = [];
    for (const lid of labelIds) {
      const explicit = ctx.getFolderSyncMode ? await ctx.getFolderSyncMode(lid) : null;
      modes.push(explicit ?? (N.DEFAULT_SKIP_GMAIL_LABELS.has(lid) ? 'skip' : null));
    }
    return Core.resolveEffectiveSyncMode(modes);
  }
  interface FetchedMsg {
    readonly skipped: boolean;
    readonly items: readonly Item[];
    readonly conversation?: Conv | null;
  }
  async function fetchOneMsg(ctx: Ctx, id: string, owner: string): Promise<FetchedMsg> {
    const eid = enc(id);
    let msg: N.Rec;
    try {
      msg = await getJson(ctx, `${ME}messages/${eid}`, [['format', 'full']]);
    } catch (e) {
      if (is404(e)) {
        return { skipped: false, items: [N.makeDeletedTombstone(id, ctx.nowMs())] };
      }
      throw e;
    }
    const labelIds = (
      Array.isArray(msg.labelIds) ? msg.labelIds.map(N.str).filter(Boolean) : []
    ) as string[];
    const mode = await resolveLabelSyncMode(ctx, labelIds);
    if (mode === 'skip') return { skipped: true, items: [] };
    const parts = N.extractMimeParts(N.asRec(msg.payload));
    const attBodies = new Map<string, string>();
    if (mode !== 'names_only') {
      for (const a of parts.attachments) {
        if (!N.isSmallTextAttachment(a)) continue;
        try {
          const raw = await getJson(ctx, `${ME}messages/${eid}/attachments/${enc(a.attachmentId)}`);
          if (typeof raw.data === 'string' && raw.data.trim()) {
            const bytes = N.decodeBase64UrlBytes(raw.data);
            if (bytes.length <= N.GMAIL_INLINE_TEXT_MAX_BYTES)
              attBodies.set(a.attachmentId, new TextDecoder('utf-8').decode(bytes));
          }
        } catch (e) {
          if (!isFail(e) || e[FAIL].outcome !== 'item_bad') throw e;
        }
      }
    }
    const n = N.normalizeMessage(msg, parts, owner, ctx.nowMs(), attBodies);
    return n
      ? { skipped: false, items: n.items, conversation: n.conversation }
      : { skipped: false, items: [] };
  }
  async function fetchMessagesParallel(
    ctx: Ctx,
    ids: readonly string[],
    owner: string,
    out: { items: Item[]; convs: Map<string, Conv> },
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const results = new Array<FetchedMsg | undefined>(ids.length);
    let nextIdx = 0;
    let firstErr: unknown;
    let hasErr = false;
    const workerCount = Math.min(GMAIL_FETCH_CONCURRENCY, ids.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!hasErr) {
        const idx = nextIdx++;
        if (idx >= ids.length) return;
        try {
          results[idx] = await fetchOneMsg(ctx, ids[idx]!, owner);
        } catch (err) {
          if (!hasErr) {
            hasErr = true;
            firstErr = err;
          }
          return;
        }
      }
    });
    await Promise.all(workers);
    if (hasErr) throw firstErr;
    let skippedCount = 0;
    for (const r of results) {
      if (!r) continue;
      if (r.skipped) {
        skippedCount += 1;
        continue;
      }
      if (r.items.length > 0) out.items.push(...r.items);
      if (r.conversation) mergeConv(out.convs, r.conversation);
    }
    return skippedCount;
  }
  const identify = (ctx: Ctx) =>
    fetchProfile(ctx)
      .then((p) => p.identity)
      .catch((e) => {
        if (!isFail(e)) throw e;
        throw new Error(`Gmail identify failed (${e[FAIL].outcome}): ${e[FAIL].message}`);
      });
  async function sync(ctx: Ctx): Promise<Core.ConnectorSyncResult> {
    if (ctx.partId !== N.PART)
      return { outcome: 'item_bad', items_emitted: 0, message: `Unsupported part: ${ctx.partId}` };
    let [total, skipped] = [0, 0];
    try {
      const [cur, profile] = [await ctx.getCursor(), await fetchProfile(ctx)];
      const owner = profile.identity.external_account_id;
      const labels = N.parseLabels(await getJson(ctx, `${ME}labels`));
      const overlapStop =
        cur.force_full_crawl === true
          ? Number.POSITIVE_INFINITY
          : Math.max(1, ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS);
      const startHid = !N.str(cur.listPageToken) ? N.idStr(cur.historyId) : undefined;
      if (startHid) {
        const [up, del] = [new Set<string>(), new Set<string>()];
        let [latestHid, expired, hTok] = [
          profile.historyId ?? startHid,
          false,
          undefined as string | undefined,
        ];
        do {
          const ps: [string, string][] = [
            ['startHistoryId', startHid],
            ['maxResults', sz],
            ...H_TYPES.map((t): [string, string] => ['historyTypes', t]),
          ];
          if (hTok) ps.push(['pageToken', hTok]);
          let page: N.Rec;
          try {
            page = await getJson(ctx, `${ME}history`, ps);
          } catch (e) {
            if (is404(e)) {
              expired = true;
              break;
            }
            throw e;
          }
          latestHid = N.idStr(page.historyId) ?? latestHid;
          for (const r of N.asRecs(page.history)) {
            for (const m of hIds(r.messagesAdded)) up.add(m), del.delete(m);
            for (const m of [...hIds(r.labelsAdded), ...hIds(r.labelsRemoved)])
              if (!del.has(m)) up.add(m);
            for (const m of hIds(r.messagesDeleted)) up.delete(m), del.add(m);
          }
          hTok = N.str(page.nextPageToken);
        } while (hTok);
        if (!expired) {
          const upIds = [...up];
          const delIds = [...del];
          const histChunkSize = Math.max(1, Number(sz));
          const finalCursor = latestHid ? { historyId: latestHid } : {};
          let histLabels: readonly Core.NormalizedFolder[] = labels;
          if (upIds.length === 0) {
            const tombItems = delIds.map((mid) => N.makeDeletedTombstone(mid, ctx.nowMs()));
            total += await emitChunked(ctx, histLabels, [], tombItems, finalCursor, true);
          } else {
            for (let off = 0; off < upIds.length; off += histChunkSize) {
              const sliceIds = upIds.slice(off, off + histChunkSize);
              const isLast = off + histChunkSize >= upIds.length;
              const out = { items: [] as Item[], convs: new Map<string, Conv>() };
              skipped += await fetchMessagesParallel(ctx, sliceIds, owner, out);
              if (isLast) {
                for (const mid of delIds) out.items.push(N.makeDeletedTombstone(mid, ctx.nowMs()));
              }
              total += await emitChunked(
                ctx,
                histLabels,
                [...out.convs.values()],
                out.items,
                isLast ? finalCursor : undefined,
                isLast,
              );
              histLabels = [];
            }
          }
          const sk = skipped > 0 ? { items_skipped: skipped } : {};
          return { outcome: 'ok', items_emitted: total, ...sk };
        }
      }
      let [pTok, pendLabels] = [N.str(cur.listPageToken), labels];
      const targetHid = N.idStr(cur.pendingHistoryId) ?? profile.historyId;
      let consec = pTok ? (N.num(cur.consecutiveKnown) ?? 0) : 0;
      for (;;) {
        const ps: [string, string][] = [['maxResults', sz]];
        if (pTok) ps.push(['pageToken', pTok]);
        const page = await getJson(ctx, `${ME}messages`, ps);
        let nextTok = N.str(page.nextPageToken);
        const out = { items: [] as Item[], convs: new Map<string, Conv>() };
        const toFetch: string[] = [];
        for (const stub of N.asRecs(page.messages)) {
          const mid = N.idStr(stub.id);
          if (!mid) continue;
          if (await ctx.isKnownExternalId(mid)) {
            [consec, skipped] = [consec + 1, skipped + 1];
            if (consec >= overlapStop) {
              nextTok = undefined;
              break;
            }
            continue;
          }
          consec = 0;
          toFetch.push(mid);
        }
        skipped += await fetchMessagesParallel(ctx, toFetch, owner, out);
        const lp = N.compact({
          listPageToken: nextTok,
          pendingHistoryId: targetHid,
          consecutiveKnown: consec,
          ...(cur.force_full_crawl === true ? { force_full_crawl: true } : {}),
        });
        const c = nextTok ? lp : targetHid ? { historyId: targetHid } : {};
        total += await emitChunked(
          ctx,
          pendLabels,
          [...out.convs.values()],
          out.items,
          c,
          !nextTok,
        );
        [pendLabels, pTok] = [[], nextTok];
        if (!pTok) break;
      }
      const sk = skipped > 0 ? { items_skipped: skipped } : {};
      return { outcome: 'ok', items_emitted: total, ...sk };
    } catch (e) {
      if (!isFail(e)) throw e;
      const { outcome, message } = e[FAIL];
      const retry = outcome === 'rate_limited' ? { retry_after_ms: e[FAIL].retryAfterMs } : {};
      return { outcome, items_emitted: total, message, ...retry };
    }
  }
  async function fetchOriginal(
    ctx: Ctx,
    target: Core.ConnectorOriginalTarget,
  ): Promise<Core.ConnectorFetchedOriginal | null> {
    if (ctx.signal.aborted) return null;
    const meta = target.metadata_json ? N.parseJson(target.metadata_json) : null;
    const attMarker = target.external_id.indexOf(':att:');
    const colonIdx = target.external_id.indexOf(':');
    const isAttachment =
      attMarker > 0 ||
      colonIdx > 0 ||
      target.parent_external_id !== null ||
      target.media_kind !== 'email';

    if (isAttachment) {
      const rawMsgId =
        target.parent_external_id ??
        (attMarker > 0
          ? target.external_id.slice(0, attMarker)
          : colonIdx > 0
            ? target.external_id.slice(0, colonIdx)
            : target.external_id);
      const urlMsgMatch = target.canonical_url?.match(/#(?:[^/]+)\/([0-9a-fA-F]{12,})\b/);
      const msgId =
        target.parent_external_id ??
        (/^[0-9a-fA-F]{12,}$/.test(rawMsgId) ? rawMsgId : (urlMsgMatch?.[1] ?? rawMsgId));
      const partKey =
        attMarker > 0
          ? target.external_id.slice(attMarker + 5)
          : colonIdx > 0
            ? target.external_id.slice(colonIdx + 1)
            : '';
      let attId = N.str(meta?.attachment_id);
      let filename = target.title?.trim() || 'attachment';
      let mimeType = N.str(meta?.mime_type) ?? 'application/octet-stream';

      if (!attId) {
        const msgRes = await ctx.http({
          method: 'GET',
          url: `${base}${ME}messages/${enc(msgId)}?format=full`,
          signal: ctx.signal,
        });
        if (msgRes.outcome !== 'ok') return null;
        const msg = N.parseJson(msgRes.bodyText);
        if (!msg) return null;
        const found: Array<{
          partId: string;
          filename: string;
          mimeType: string;
          attachmentId: string;
        }> = [];
        const walk = (node: unknown): void => {
          const rec = N.asRec(node);
          if (!rec) return;
          const body = N.asRec(rec.body);
          const aId = N.str(body?.attachmentId);
          const fn = N.str(rec.filename);
          if (aId) {
            found.push({
              partId: N.str(rec.partId) ?? '',
              filename: fn ?? '',
              mimeType: N.str(rec.mimeType) ?? 'application/octet-stream',
              attachmentId: aId,
            });
          }
          if (Array.isArray(rec.parts)) {
            for (const ch of rec.parts) walk(ch);
          }
        };
        walk(msg.payload);
        const titleLower = (target.title ?? '').trim().toLowerCase();
        const match =
          found.find((a) => partKey && a.partId === partKey) ??
          found.find((a) => titleLower && a.filename.trim().toLowerCase() === titleLower) ??
          found.find(
            (a) =>
              titleLower &&
              a.filename.trim().length > 0 &&
              titleLower.includes(a.filename.trim().toLowerCase()),
          ) ??
          (partKey && /^\d+$/.test(partKey) ? found[Number(partKey)] : undefined) ??
          (found.length === 1 ? found[0] : undefined);
        if (!match) return null;
        attId = match.attachmentId;
        if (match.filename) filename = match.filename;
        mimeType = match.mimeType;
      }

      const attRes = await ctx.http({
        method: 'GET',
        url: `${base}${ME}messages/${enc(msgId)}/attachments/${enc(attId)}`,
        signal: ctx.signal,
      });
      if (attRes.outcome !== 'ok') return null;
      const attJson = N.parseJson(attRes.bodyText);
      const data = N.str(attJson?.data);
      if (!data) return null;
      return { bytes: N.decodeBase64UrlBytes(data), mime_type: mimeType, filename };
    }

    const rawRes = await ctx.http({
      method: 'GET',
      url: `${base}${ME}messages/${enc(target.external_id)}?format=raw`,
      signal: ctx.signal,
    });
    if (rawRes.outcome !== 'ok') return null;
    const rawJson = N.parseJson(rawRes.bodyText);
    const raw = N.str(rawJson?.raw);
    if (!raw) return null;
    const safeBase = (target.title?.trim() || target.external_id)
      .replace(/[\\/\0\r\n:*?"<>|]+/g, '_')
      .slice(0, 120);
    return {
      bytes: N.decodeBase64UrlBytes(raw),
      mime_type: 'message/rfc822',
      filename: safeBase.toLowerCase().endsWith('.eml') ? safeBase : `${safeBase}.eml`,
    };
  }

  return { descriptor, sync, identify, fetchOriginal };
}
export const gmailConnector: Core.Connector = createGmailConnector();
