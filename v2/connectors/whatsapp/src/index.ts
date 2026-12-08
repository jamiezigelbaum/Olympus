import type {
  AuthBeginResult, AuthCompleteInput, AuthSessionState, Connector, ConnectorAccountIdentity,
  ConnectorContext, ConnectorHttpResponse, ConnectorSyncResult, CustomSessionContext,
  CustomSessionStore, SourceDescriptor,
} from '@olympus/memory-core';
import {
  LidDirectory, asRecord, nonEmpty, normalizeBridgeEvents, normalizeJid, parseJsonObject,
  parseSpoolFileListing, parseSpoolLines, verbatimTitle,
} from './normalize.ts';

export const DEFAULT_STATE_DIR_URL = 'file:///whatsapp-live';
export type WhatsAppConnectorOptions = { readonly stateDirUrl?: string };
export const WHATSAPP_DESCRIPTOR: SourceDescriptor = {
  sourceId: 'whatsapp', displayName: 'WhatsApp',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">'
    + '<path stroke="currentColor" d="M12 3a9 9 0 1 0 7.8 13.5L21 21l-4.7-1.2A9 9 0 0 0 12 3Z"/>'
    + '</svg>',
  auth: { kind: 'custom_session', label: 'WhatsApp Linked Device (QR)' },
  capabilities: {
    folders: false, conversations: true, labels: false, senders: true, media: true, children: true,
  },
  ruleGroupings: ['source', 'account', 'conversation', 'person'],
  parts: [{
    partId: 'messages', displayName: 'Messages', recordKind: 'text',
    freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
    costModel: { kind: 'free' },
  }],
};

const SK = {
  url: 'state_dir_url', pair: 'pairing_session_id', acct: 'external_account_id',
  name: 'display_name', lid: 'self_lid', paired: 'paired',
} as const;
const AUTH_EXPIRED = new Set(['auth_expired', 'logged_out', 'link_rejected']);
const PASSKEY_STATUSES = new Set(['unsupported_link_step', 'unsupported_passkey_verification']);
type NonOkRes = Exclude<ConnectorHttpResponse, { outcome: 'ok' }>;
type JsonRec = Record<string, unknown> | null;

const okSession = (acct?: string, name?: string): AuthSessionState => ({
  status: 'ok',
  ...(acct ? { external_account_id: acct } : {}),
  ...(name ? { display_name: name } : {}),
});
const authErr = (res: NonOkRes): AuthSessionState => ({
  status: res.outcome === 'auth_expired' ? 'auth_expired' : 'needs_owner', message: res.message,
});
const syncErr = (res: NonOkRes, emitted: number): ConnectorSyncResult => ({
  outcome: res.outcome, items_emitted: emitted, message: res.message,
  ...(res.outcome === 'rate_limited' ? { retry_after_ms: res.retryAfterMs } : {}),
});
const isExpired = (ps: JsonRec): boolean =>
  ps?.['logged_out'] === true || AUTH_EXPIRED.has(nonEmpty(ps?.['status']) ?? '');
const isReady = (rd: JsonRec): boolean => rd?.['paired'] === true && rd['connected'] === true;

function mergeGroupNames(target: Map<string, string>, raw: unknown): void {
  const obj = asRecord(raw);
  for (const [k, v] of Object.entries(asRecord(obj?.['groups']) ?? obj ?? {})) {
    const title = verbatimTitle(v);
    if (title !== undefined) target.set(normalizeJid(k), title);
  }
}

async function resolveAccount(
  sources: readonly (JsonRec | undefined)[],
  store?: CustomSessionStore,
) {
  const pick = (...ks: string[]) =>
    sources.flatMap((s) => ks.map((k) => nonEmpty(s?.[k]))).find(Boolean);
  const rawAcct = pick('external_account_id', 'jid') ?? (await store?.get(SK.acct)) ?? '';
  const acct = normalizeJid(rawAcct) || rawAcct || undefined;
  const name = pick('display_name') ?? (await store?.get(SK.name)) ?? acct;
  const lid = normalizeJid(pick('lid', 'self_lid') ?? (await store?.get(SK.lid))) || undefined;
  return { acct, name, lid };
}

async function readJsonFiles(ctx: ConnectorContext, root: string, paths: readonly string[]) {
  const files: JsonRec[] = [];
  for (const rel of paths) {
    const res = await ctx.http({ method: 'GET', url: `${root}/${rel}`, signal: ctx.signal });
    if (res.outcome === 'ok') files.push(parseJsonObject(res.bodyText));
    else if (res.outcome === 'item_bad') files.push(null);
    else return { ok: false as const, res };
  }
  return { ok: true as const, files };
}

export function createWhatsAppConnector(options: WhatsAppConnectorOptions = {}): Connector {
  const stateUrlOf = async (ctx: ConnectorContext): Promise<string> =>
    ((await ctx.sessionStore?.get(SK.url))?.trim()
      || options.stateDirUrl?.trim()
      || DEFAULT_STATE_DIR_URL).replace(/\/+$/, '');
  return {
    descriptor: WHATSAPP_DESCRIPTOR,
    session: {
      async begin(ctx: CustomSessionContext): Promise<AuthBeginResult> {
        const root = await stateUrlOf(ctx);
        const sid = `wa-pair-${ctx.nowMs()}`;
        const instr = (prompt: string, sessionId = sid): AuthBeginResult =>
          ({ kind: 'instructions', prompt, sessionId });
        const read = await readJsonFiles(ctx, root, ['pairing-status.json']);
        if (!read.ok) return instr(read.res.message);
        const ps = read.files[0] ?? null;
        const passkey = PASSKEY_STATUSES.has(nonEmpty(ps?.['status']) ?? '')
          || nonEmpty(ps?.['step']) === 'passkey_prologue_request';
        if (passkey) {
          const msg = 'WhatsApp requested passkey verification (unsupported headlessly).';
          return instr(nonEmpty(ps?.['prompt']) ?? msg, nonEmpty(ps?.['session_id']) ?? sid);
        }
        const qrRes = await ctx.http({ method: 'GET', url: `${root}/qr.txt`, signal: ctx.signal });
        if (qrRes.outcome !== 'ok' || !qrRes.bodyText.trim()) {
          return instr('Run olympus-whatsapp-bridge --pair-only to write qr.txt, then scan it.');
        }
        await ctx.sessionStore.set(SK.pair, sid);
        return {
          kind: 'qr', data: qrRes.bodyText, sessionId: sid,
          prompt: 'Scan this QR in WhatsApp: Settings > Linked Devices > Link a Device',
        };
      },
      async complete(ctx: CustomSessionContext, input: AuthCompleteInput) {
        const read = await readJsonFiles(ctx, await stateUrlOf(ctx), [
          'pairing-status.json', 'native-service-readiness.json',
        ]);
        if (!read.ok) return authErr(read.res);
        const [ps, rd] = read.files;
        if (isExpired(ps ?? null)) {
          return { status: 'auth_expired', message: nonEmpty(ps?.['message']) ?? 'Rejected' };
        }
        const st = nonEmpty(ps?.['status']);
        const proof = asRecord(ps?.['proof']);
        const proofOk = !proof
          || (proof['authenticated'] === true && proof['device_persisted'] === true);
        if (!(((st === 'ready' || st === 'ok') && proofOk) || isReady(rd ?? null))) {
          return { status: 'needs_owner', message: nonEmpty(ps?.['message']) ?? 'Not paired yet' };
        }
        const { acct, name, lid } = await resolveAccount(
          [asRecord(input.params), ps, rd], ctx.sessionStore,
        );
        const pairs = [
          [SK.paired, 'true'], [SK.acct, acct], [SK.name, name], [SK.lid, lid],
        ] as const;
        for (const [k, v] of pairs) {
          if (v) await ctx.sessionStore.set(k, v);
        }
        await ctx.sessionStore.delete(SK.pair);
        return okSession(acct, name);
      },
      async validate(ctx: CustomSessionContext): Promise<AuthSessionState> {
        const read = await readJsonFiles(ctx, await stateUrlOf(ctx), [
          'pairing-status.json', 'native-service-readiness.json', 'spool/capture-status.json',
        ]);
        if (!read.ok) return authErr(read.res);
        const [ps, rd, cs] = read.files;
        if (isExpired(ps ?? null)) {
          await ctx.sessionStore.delete(SK.paired);
          return { status: 'auth_expired', message: nonEmpty(ps?.['message']) ?? 'Logged out' };
        }
        if (isReady(rd ?? null) || cs?.['connected'] === true) {
          const { acct, name } = await resolveAccount([rd, ps], ctx.sessionStore);
          return okSession(acct, name);
        }
        return { status: 'needs_owner', message: 'WhatsApp bridge is not paired or connected' };
      },
      async revoke(ctx: CustomSessionContext): Promise<void> {
        const res = await ctx.http({
          method: 'DELETE', url: `${await stateUrlOf(ctx)}/session.db`, signal: ctx.signal,
        });
        if (res.outcome !== 'ok') {
          throw new Error(`WhatsApp unlink failed (${res.outcome}): ${res.message}`);
        }
        const body = parseJsonObject(res.bodyText);
        const st = nonEmpty(body['status']);
        const bad = body['ok'] === false || body['unlinked'] === false;
        if (bad || st === 'error' || st === 'failed') {
          const msg = nonEmpty(body['error']) ?? nonEmpty(body['message']) ?? 'unlink refused';
          throw new Error(`WhatsApp unlink failed: ${msg}`);
        }
        for (const key of await ctx.sessionStore.keys()) await ctx.sessionStore.delete(key);
      },
    },
    async identify(ctx: ConnectorContext): Promise<ConnectorAccountIdentity> {
      const { acct, name } = await resolveAccount([], ctx.sessionStore);
      if (acct && name) return { external_account_id: acct, display_name: name };
      const read = await readJsonFiles(ctx, await stateUrlOf(ctx), ['spool/capture-status.json']);
      if (!read.ok) throw new Error(`WhatsApp account identity unavailable: ${read.res.message}`);
      const id = acct || ctx.accountId;
      return { external_account_id: id, display_name: name ?? id };
    },
    async sync(ctx: ConnectorContext): Promise<ConnectorSyncResult> {
      const root = await stateUrlOf(ctx);
      const batchCap = ctx.limits.PUSH_BATCH_MAX_ITEMS;
      const cur = await ctx.getCursor();
      let spoolFile = typeof cur['spool_file'] === 'string' ? cur['spool_file'] : '';
      const rl = cur['spool_line'];
      let spoolLine = typeof rl === 'number' && Number.isInteger(rl) && rl >= 0 ? rl : 0;
      const lids = new LidDirectory(cur['lid_map'], cur['dm_conv_ids']);
      const groupNames = new Map<string, string>();
      mergeGroupNames(groupNames, cur['group_names']);
      const selfJid = normalizeJid(await ctx.sessionStore?.get(SK.acct));
      const selfLid = normalizeJid(await ctx.sessionStore?.get(SK.lid));
      let total = 0;
      const gn = await readJsonFiles(ctx, root, ['spool/group-names.json']);
      if (!gn.ok) return syncErr(gn.res, 0);
      if (gn.files[0]) mergeGroupNames(groupNames, gn.files[0]);
      const listRes = await ctx.http({ method: 'GET', url: `${root}/spool/`, signal: ctx.signal });
      if (listRes.outcome !== 'ok') return syncErr(listRes, 0);
      const all = parseSpoolFileListing(listRes.bodyText);
      const idx = spoolFile ? all.indexOf(spoolFile) : -1;
      const files = !spoolFile ? all : idx >= 0 ? all.slice(idx) : all.filter((f) => f > spoolFile);
      for (let fi = 0; fi < files.length && !ctx.signal.aborted; fi += 1) {
        const file = files[fi]!;
        const url = `${root}/spool/${encodeURIComponent(file)}`;
        const fileRes = await ctx.http({ method: 'GET', url, signal: ctx.signal });
        if (fileRes.outcome !== 'ok') return syncErr(fileRes, total);
        const lastNl = fileRes.bodyText.lastIndexOf('\n');
        const lines = lastNl === -1 ? [] : fileRes.bodyText.slice(0, lastNl).split('\n');
        const start = file === spoolFile && lines.length >= spoolLine ? spoolLine : 0;
        const { conversations, items } = normalizeBridgeEvents(
          parseSpoolLines(lines.slice(start)),
          { partId: ctx.partId || 'messages', lids, groupNames, selfJid, selfLid,
            nowMs: () => ctx.nowMs() },
        );
        const nextCursor: Record<string, unknown> = {
          spool_file: file, spool_line: lines.length, lid_map: lids.exportMap(),
          group_names: Object.fromEntries(groupNames), dm_conv_ids: lids.exportDmConvIds(),
        };
        const isLastFile = fi === files.length - 1;
        const step = batchCap > 0 ? batchCap : Math.max(1, items.length);
        const dirty = conversations.length > 0 || file !== spoolFile || lines.length !== spoolLine;
        const limit = items.length || (dirty ? 1 : 0);
        for (let off = 0; off < limit && !ctx.signal.aborted; off += step) {
          const slice = items.slice(off, off + step);
          const isLast = off + step >= items.length;
          await ctx.emit({
            ...(off === 0 ? { conversations } : {}), items: slice,
            ...(isLast ? { cursor: nextCursor, done: isLastFile } : {}),
          });
          total += slice.length;
        }
        spoolFile = file;
        spoolLine = lines.length;
      }
      return { outcome: 'ok', items_emitted: total };
    },
  };
}
export const whatsappConnector: Connector = createWhatsAppConnector();
