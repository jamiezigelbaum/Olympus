import type * as M from '@olympus/memory-core';
import * as N from './normalize.ts';

export const DEFAULT_STATE_DIR_URL = 'file:///whatsapp-live';
export type WhatsAppConnectorOptions = { readonly stateDirUrl?: string };
export const WHATSAPP_DESCRIPTOR: M.SourceDescriptor = {
  sourceId: 'whatsapp',
  displayName: 'WhatsApp',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
    '<path stroke="currentColor" d="M12 3a9 9 0 1 0 7.8 13.5L21 21l-4.7-1.2A9 9 0 0 0 12 3Z"/></svg>',
  auth: { kind: 'custom_session', label: 'WhatsApp Linked Device (QR)' },
  capabilities: {
    folders: false,
    conversations: true,
    labels: false,
    senders: true,
    media: true,
    children: true,
  },
  ruleGroupings: ['source', 'account', 'conversation', 'person'],
  parts: [
    {
      partId: 'messages',
      displayName: 'Messages',
      recordKind: 'text',
      freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
      costModel: { kind: 'free' },
    },
  ],
};

const AUTH_EXPIRED = new Set(['auth_expired', 'logged_out', 'link_rejected']);
const PASSKEY_STATUS = new Set(['unsupported_link_step', 'unsupported_passkey_verification']);
type NonOk = Exclude<M.ConnectorHttpResponse, { outcome: 'ok' }>;
type JsonRec = Record<string, unknown> | null;

const errMsg = (r: JsonRec, fb: string) => N.pickStr(r, 'reason', 'error', 'message') ?? fb;
const syncErr = (r: NonOk, items_emitted: number): M.ConnectorSyncResult => {
  const rl = r.outcome === 'rate_limited' ? { retry_after_ms: r.retryAfterMs } : {};
  return { outcome: r.outcome, items_emitted, message: r.message, ...rl };
};
const splitLines = (t: string) =>
  t.includes('\n') ? t.slice(0, t.lastIndexOf('\n')).split('\n') : [];
function mergeGroups(target: Map<string, string>, raw: unknown): void {
  const obj = N.asRecord(raw);
  for (const [k, v] of Object.entries(N.asRecord(obj?.['groups']) ?? obj ?? {}))
    if (N.verbatimTitle(v)) target.set(N.normalizeJid(k), v as string);
}
async function resolveAccount(srcs: (JsonRec | undefined)[], store?: M.CustomSessionStore) {
  const pick = (...ks: string[]) => srcs.map((s) => N.pickStr(s, ...ks)).find(Boolean);
  const raw = pick('external_account_id', 'jid') ?? (await store?.get('external_account_id')) ?? '';
  const acct = N.normalizeJid(raw) || raw || undefined;
  const name = pick('display_name') ?? (await store?.get('display_name')) ?? acct;
  const rawLid = pick('lid', 'self_lid') ?? (await store?.get('self_lid'));
  return { acct, name, lid: N.normalizeJid(rawLid) || undefined };
}
async function readJsons(ctx: M.ConnectorContext, root: string, paths: readonly string[]) {
  const files: JsonRec[] = [];
  for (const rel of paths) {
    const res = await ctx.http({ method: 'GET', url: `${root}/${rel}`, signal: ctx.signal });
    if (res.outcome === 'ok') files.push(N.parseJsonObject(res.bodyText));
    else if (res.outcome === 'item_bad') files.push(null);
    else return { ok: false as const, res };
  }
  return { ok: true as const, files };
}

async function checkSession(
  ctx: M.CustomSessionContext,
  root: string,
  input?: M.AuthCompleteInput,
) {
  const paths = ['pairing-status.json', 'native-service-readiness.json'];
  if (!input) paths.push('spool/capture-status.json');
  const read = await readJsons(ctx, root, paths);
  if (!read.ok) {
    const status: M.AuthSessionState['status'] =
      read.res.outcome === 'auth_expired' ? 'auth_expired' : 'needs_owner';
    return { status, message: read.res.message };
  }
  const [ps, rd, cs] = read.files;
  if (ps?.['logged_out'] === true || AUTH_EXPIRED.has(N.pickStr(ps, 'status', 'reason') ?? '')) {
    if (!input) await ctx.sessionStore.delete('paired');
    const message = errMsg(ps ?? null, input ? 'Rejected' : 'Logged out');
    return { status: 'auth_expired' as const, message };
  }
  const p = input?.params;
  const rcpt = p?.['receipt'] ? N.parseJsonObject(p['receipt']) : N.asRecord(p);
  const pr = N.asRecord(rcpt?.['proof']);
  const okPr = pr?.['authenticated'] === true && pr['device_persisted'] === true;
  const okRcpt =
    rcpt?.['status'] === 'ready' && (!rcpt['event'] || rcpt['event'] === 'ready') && okPr;
  const st = N.nonEmpty(ps?.['status']);
  const ready = (rd?.['paired'] === true && rd['connected'] === true) || st === 'linked';
  const ok = input ? st !== 'failed' && (ready || okRcpt) : ready || cs?.['connected'] === true;
  if (!ok) {
    const fb = input ? 'Not paired yet' : 'WhatsApp bridge is not paired or connected';
    return { status: 'needs_owner' as const, message: input ? errMsg(ps ?? null, fb) : fb };
  }
  const srcs = input ? [rcpt, N.asRecord(p), ps, rd] : [rd, ps];
  const { acct, name, lid } = await resolveAccount(srcs, ctx.sessionStore);
  if (input) {
    const kv = { paired: 'true', external_account_id: acct, display_name: name, self_lid: lid };
    for (const [k, v] of Object.entries(kv)) if (v) await ctx.sessionStore.set(k, v);
    await ctx.sessionStore.delete('pairing_session_id');
  }
  const idOpt = { ...(acct && { external_account_id: acct }), ...(name && { display_name: name }) };
  return { status: 'ok' as const, ...idOpt };
}

export function createWhatsAppConnector(options: WhatsAppConnectorOptions = {}): M.Connector {
  const rootOf = async (ctx: M.ConnectorContext) => {
    const u = (await ctx.sessionStore?.get('state_dir_url'))?.trim() || options.stateDirUrl?.trim();
    return (u || DEFAULT_STATE_DIR_URL).replace(/\/+$/, '');
  };

  return {
    descriptor: WHATSAPP_DESCRIPTOR,
    session: {
      async begin(ctx) {
        const root = await rootOf(ctx);
        const sid = `wa-pair-${ctx.nowMs()}`;
        const instr = (prompt: string, sessionId = sid) =>
          ({ kind: 'instructions', prompt, sessionId }) as const;
        const read = await readJsons(ctx, root, ['pairing-status.json']);
        if (!read.ok) return instr(read.res.message);
        const ps = read.files[0] ?? null;
        const st = N.pickStr(ps, 'status', 'reason') ?? '';
        if (PASSKEY_STATUS.has(st) || N.nonEmpty(ps?.['step']) === 'passkey_prologue_request') {
          const fb = 'WhatsApp requested passkey verification (unsupported headlessly).';
          return instr(N.nonEmpty(ps?.['prompt']) ?? fb, N.nonEmpty(ps?.['session_id']) ?? sid);
        }
        const qr = await ctx.http({ method: 'GET', url: `${root}/qr.png`, signal: ctx.signal });
        if (qr.outcome !== 'ok' || (!qr.bodyBytes?.length && !qr.bodyText.trim())) {
          return instr('Run olympus-whatsapp-bridge --pair-only to write qr.png, then scan it.');
        }
        await ctx.sessionStore.set('pairing_session_id', sid);
        const b64 = qr.bodyBytes?.length ? btoa(String.fromCharCode(...qr.bodyBytes)) : '';
        const data = b64 ? `data:image/png;base64,${b64}` : qr.bodyText;
        const prompt = 'Scan this QR in WhatsApp: Settings > Linked Devices > Link a Device';
        return { kind: 'qr', data, sessionId: sid, prompt };
      },
      complete: async (ctx, input) => checkSession(ctx, await rootOf(ctx), input),
      validate: async (ctx) => checkSession(ctx, await rootOf(ctx)),
      async revoke(ctx) {
        const url = `${await rootOf(ctx)}/unlink`;
        const res = await ctx.http({ method: 'POST', url, signal: ctx.signal });
        if (res.outcome !== 'ok')
          throw new Error(`WhatsApp unlink failed (${res.outcome}): ${res.message}`);
        const body = N.parseJsonObject(res.bodyText);
        const msg = errMsg(body, 'unrecognized unlink response');
        if (body['unlinked'] !== true && N.nonEmpty(body['status']) !== 'unlinked')
          throw new Error(`WhatsApp unlink failed: ${msg}`);
        for (const key of await ctx.sessionStore.keys()) await ctx.sessionStore.delete(key);
      },
    },
    async identify(ctx) {
      const { acct, name } = await resolveAccount([], ctx.sessionStore);
      const id = acct || ctx.accountId;
      return { external_account_id: id, display_name: name ?? id };
    },
    async sync(ctx) {
      const root = await rootOf(ctx);
      const get = (p: string) =>
        ctx.http({ method: 'GET', url: `${root}/${p}`, signal: ctx.signal });
      const batchCap = ctx.limits.PUSH_BATCH_MAX_ITEMS;
      const cur = await ctx.getCursor();
      let spoolFile = typeof cur['spool_file'] === 'string' ? cur['spool_file'] : '';
      const rl = cur['spool_line'];
      let spoolLine = typeof rl === 'number' && Number.isInteger(rl) && rl >= 0 ? rl : 0;
      const lids = new N.LidDirectory(cur['lid_map'], cur['dm_conv_ids']);
      const gn = new Map<string, string>();
      mergeGroups(gn, cur['group_names']);
      const selfJid = N.normalizeJid(await ctx.sessionStore?.get('external_account_id'));
      const selfLid = N.normalizeJid(await ctx.sessionStore?.get('self_lid'));
      const nc: N.NormCtx = {
        partId: ctx.partId || 'messages',
        gn,
        selfJid,
        selfLid,
        nowMs: ctx.nowMs,
      };
      let total = 0;
      let skipped = 0;
      const gnRead = await readJsons(ctx, root, ['spool/group-names.json']);
      if (!gnRead.ok) return syncErr(gnRead.res, 0);
      if (gnRead.files[0]) mergeGroups(gn, gnRead.files[0]);
      const listRes = await get('spool/');
      if (listRes.outcome !== 'ok') return syncErr(listRes, 0);
      const all = N.parseSpoolFileListing(listRes.bodyText);
      const idx = spoolFile ? all.indexOf(spoolFile) : -1;
      const files = !spoolFile ? all : idx >= 0 ? all.slice(idx) : all.filter((f) => f > spoolFile);
      for (let fi = 0; fi < files.length && !ctx.signal.aborted; fi += 1) {
        const file = files[fi]!;
        const fileRes = await get(`spool/${encodeURIComponent(file)}`);
        if (fileRes.outcome !== 'ok') return syncErr(fileRes, total);
        const lines = splitLines(fileRes.bodyText);
        const start = file === spoolFile && lines.length >= spoolLine ? spoolLine : 0;
        const newEv = N.parseSpoolLines(lines.slice(start));
        for (const e of newEv) if (e['secret_redacted'] !== true) lids.learnFromEvent(e);
        const disp = lids.consumeDisplaced();
        const replay: N.RawBridgeEvent[] = [];
        if (disp.size > 0) {
          const keep = (ls: readonly string[]) => {
            for (const e of N.parseSpoolLines(ls))
              if (e['secret_redacted'] !== true && disp.has(N.normalizeJid(e.chat_jid)))
                replay.push(e);
          };
          for (const prev of all.slice(0, all.indexOf(file))) {
            const r = await get(`spool/${encodeURIComponent(prev)}`);
            if (r.outcome === 'item_bad') continue;
            if (r.outcome !== 'ok') return syncErr(r, total);
            keep(splitLines(r.bodyText));
          }
          keep(lines.slice(0, start));
        }
        const norm = N.normalizeEvents([...replay, ...newEv], lids, nc);
        skipped += norm.skippedRedacted;
        const nextCursor = {
          spool_file: file,
          spool_line: lines.length,
          lid_map: lids.exportMap(),
          group_names: Object.fromEntries(gn),
          dm_conv_ids: lids.exportDmConvIds(),
        };
        const isLastFile = fi === files.length - 1;
        const step = batchCap > 0 ? batchCap : Math.max(1, norm.items.length);
        const dirty =
          norm.conversations.length > 0 || file !== spoolFile || lines.length !== spoolLine;
        const limit = norm.items.length || (dirty ? 1 : 0);
        for (let off = 0; off < limit && !ctx.signal.aborted; off += step) {
          const slice = norm.items.slice(off, off + step);
          const end = off + step >= norm.items.length;
          const tail = end ? { cursor: nextCursor, done: isLastFile } : {};
          const head = off === 0 ? { conversations: norm.conversations } : {};
          await ctx.emit({ ...head, items: slice, ...tail });
          total += slice.length;
        }
        spoolFile = file;
        spoolLine = lines.length;
      }
      const msg = skipped > 0 ? { message: `skipped ${skipped} redacted` } : {};
      return { outcome: 'ok', items_emitted: total, ...msg };
    },
  };
}
export const whatsappConnector: M.Connector = createWhatsAppConnector();
