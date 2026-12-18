import { localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';
import * as N from './normalize.ts';

const HANDOVER = 'spool';
const NO_CHATS = 'No chats chosen';
const STATUS = ['capture-status.json', 'native-service-readiness.json', 'pairing-status.json'];
const AUTH_EXPIRED = new Set(['auth_expired', 'logged_out', 'link_rejected']);
const PASSKEY = new Set(['unsupported_link_step', 'unsupported_passkey_verification']);
const utf8 = new TextDecoder();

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
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
      costModel: { kind: 'free' },
    },
  ],
  local: { helper: 'whatsapp-bridge', handover: HANDOVER },
};

type JsonRec = Record<string, unknown> | null;
const errMsg = (r: JsonRec, fb: string) => N.pickStr(r, 'reason', 'error', 'message') ?? fb;
const syncErr = (r: M.ConnectorLocalFailure, items_emitted: number, skipped: number) => ({
  outcome: r.outcome,
  items_emitted,
  message: r.message,
  ...(skipped > 0 ? { items_skipped: skipped } : {}),
});
const toB64 = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(''));

async function resolveAccount(srcs: (JsonRec | undefined)[], store?: M.CustomSessionStore) {
  const pick = (...ks: string[]) => srcs.map((s) => N.pickStr(s, ...ks)).find(Boolean);
  const raw = pick('external_account_id', 'jid') ?? (await store?.get('external_account_id')) ?? '';
  const acct = N.normalizeJid(raw) || raw || undefined;
  const name = pick('display_name') ?? (await store?.get('display_name')) ?? acct;
  const rawLid = pick('lid', 'self_lid') ?? (await store?.get('self_lid'));
  return { acct, name, lid: N.normalizeJid(rawLid) || undefined };
}

async function readJsons(local: M.ConnectorLocal, paths: readonly string[]) {
  const files: JsonRec[] = [];
  for (const rel of paths) {
    const res = await local.read(rel);
    if (res.outcome === 'ok') files.push(N.parseJsonObject(utf8.decode(res.bytes)));
    else if (res.outcome === 'item_bad') files.push(null);
    else return { ok: false as const, res };
  }
  return { ok: true as const, files };
}

async function readPasskey(
  local: M.ConnectorLocal,
  sid: string,
): Promise<M.AuthBeginResult | null> {
  const read = await readJsons(local, ['pairing-status.json']);
  if (!read.ok) return { kind: 'instructions', prompt: read.res.message, sessionId: sid };
  const ps = read.files[0] ?? null;
  const st = N.pickStr(ps, 'status', 'reason') ?? '';
  if (!PASSKEY.has(st) && N.nonEmpty(ps?.['step']) !== 'passkey_prologue_request') return null;
  const fb = 'WhatsApp requested passkey verification (unsupported headlessly).';
  const prompt = N.nonEmpty(ps?.['prompt']) ?? fb;
  return { kind: 'instructions', prompt, sessionId: N.nonEmpty(ps?.['session_id']) ?? sid };
}

const isNoChats = (cs: JsonRec, rd: JsonRec, ps: JsonRec) =>
  cs?.['chats_chosen'] === false ||
  cs?.['scope_configured'] === false ||
  N.nonEmpty(cs?.['status']) === 'no_chats_chosen' ||
  (N.nonEmpty(ps?.['status']) === 'linked' &&
    rd?.['connected'] !== true &&
    cs?.['connected'] !== true &&
    !N.nonEmpty(cs?.['connected_through']));

async function idleNoChats(local: M.ConnectorLocal): Promise<boolean> {
  const st = await readJsons(local, STATUS);
  return st.ok && isNoChats(st.files[0] ?? null, st.files[1] ?? null, st.files[2] ?? null);
}

async function checkSession(
  ctx: M.CustomSessionContext,
  input?: M.AuthCompleteInput,
): Promise<M.AuthSessionState> {
  if (!ctx.local) return { status: 'needs_owner', message: 'WhatsApp local helper is unavailable' };
  const read = await readJsons(ctx.local, input ? STATUS.slice(1) : STATUS);
  if (!read.ok) return { status: 'needs_owner', message: read.res.message };
  const [cs, rd, ps] = input ? [null, read.files[0] ?? null, read.files[1] ?? null] : read.files;
  if (ps?.['logged_out'] === true || AUTH_EXPIRED.has(N.pickStr(ps, 'status', 'reason') ?? '')) {
    if (!input) await ctx.sessionStore.delete('paired');
    return {
      status: 'auth_expired',
      message: errMsg(ps ?? null, input ? 'Rejected' : 'Logged out'),
    };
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
    return { status: 'needs_owner', message: input ? errMsg(ps ?? null, fb) : fb };
  }
  const srcs = input ? [rcpt, N.asRecord(p), ps, rd] : [rd, ps];
  const { acct, name, lid } = await resolveAccount(srcs, ctx.sessionStore);
  if (input) {
    const kv = { paired: 'true', external_account_id: acct, display_name: name, self_lid: lid };
    for (const [k, v] of Object.entries(kv)) if (v) await ctx.sessionStore.set(k, v);
    await ctx.sessionStore.delete('pairing_session_id');
  }
  const idOpt = { ...(acct && { external_account_id: acct }), ...(name && { display_name: name }) };
  const idle = !input && isNoChats(cs ?? null, rd ?? null, ps ?? null);
  return { status: 'ok', ...idOpt, ...(idle ? { message: NO_CHATS } : {}) };
}

export function createWhatsAppConnector(): M.Connector {
  return {
    descriptor: WHATSAPP_DESCRIPTOR,
    session: {
      async begin(ctx) {
        const sid = `wa-pair-${ctx.nowMs()}`;
        const instr = (prompt: string) =>
          ({ kind: 'instructions', prompt, sessionId: sid }) as const;
        if (!ctx.local) return instr('WhatsApp local helper is unavailable');
        const pk0 = await readPasskey(ctx.local, sid);
        if (pk0) return pk0;
        const run = await ctx.local.run('pair');
        if (run.outcome !== 'ok') return instr(run.message);
        if (run.exit_code !== null && run.exit_code !== 0) {
          return instr(run.output.trim() || `WhatsApp pairing exited (${run.exit_code})`);
        }
        const pk1 = await readPasskey(ctx.local, sid);
        if (pk1) return pk1;
        const qr = await ctx.local.read('qr.png');
        await ctx.sessionStore.set('pairing_session_id', sid);
        if (qr.outcome !== 'ok' || qr.bytes.length === 0) {
          return instr('WhatsApp pairing started; waiting for QR code from helper.');
        }
        const data = `data:image/png;base64,${toB64(qr.bytes)}`;
        const prompt = 'Scan this QR in WhatsApp: Settings > Linked Devices > Link a Device';
        return { kind: 'qr', data, sessionId: sid, prompt };
      },
      complete: (ctx, input) => checkSession(ctx, input),
      validate: (ctx) => checkSession(ctx),
      async revoke(ctx) {
        if (!ctx.local) throw new Error('WhatsApp local helper is unavailable');
        const res = await ctx.local.run('unlink');
        const body = res.outcome === 'ok' ? N.parseJsonObject(res.output) : null;
        const ok = body?.['unlinked'] === true || body?.['removed_here'] === true;
        if (res.outcome !== 'ok' || res.exit_code !== 0 || !ok)
          throw new Error('WhatsApp unlink failed: session is still here');
        for (const key of await ctx.sessionStore.keys()) await ctx.sessionStore.delete(key);
      },
    },
    async identify(ctx) {
      const { acct, name } = await resolveAccount([], ctx.sessionStore);
      const id = acct || ctx.accountId;
      return { external_account_id: id, display_name: name ?? id };
    },
    async sync(ctx) {
      const local = ctx.local;
      if (!local) return { outcome: 'item_bad', items_emitted: 0, message: 'Missing ctx.local' };

      const listRes = await local.list(HANDOVER);
      if (listRes.outcome !== 'ok') {
        const idle = listRes.outcome === 'item_bad' && (await idleNoChats(local));
        return idle
          ? { outcome: 'ok', items_emitted: 0, message: NO_CHATS }
          : syncErr(listRes, 0, 0);
      }
      const files = listRes.entries
        .filter((e) => e.kind === 'file' && !e.name.startsWith('.') && e.name.endsWith('.jsonl'))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (files.length === 0) {
        const msg = (await idleNoChats(local)) ? { message: NO_CHATS } : {};
        return { outcome: 'ok', items_emitted: 0, ...msg };
      }

      const batchCap = ctx.limits.PUSH_BATCH_MAX_ITEMS;
      const partId = ctx.partId || 'messages';
      let [total, skipped] = [0, 0];
      let mediaNames: Set<string> | null = null;
      const mediaFileExists = async (lp: string): Promise<boolean | null> => {
        if (!localRelInside(lp, N.MEDIA_DIR)) return false;
        const prefix = `${N.MEDIA_DIR}/`;
        const relInside = lp.slice(prefix.length);
        if (!relInside.includes('/')) {
          if (mediaNames === null) {
            const mList = await local.list(N.MEDIA_DIR);
            if (mList.outcome === 'ok') {
              mediaNames = new Set(
                mList.entries.filter((e) => e.kind === 'file').map((e) => e.name),
              );
            } else if (mList.outcome === 'item_bad') {
              mediaNames = new Set();
            } else {
              return null;
            }
          }
          return mediaNames.has(relInside);
        }
        const probe = await local.read(lp);
        if (probe.outcome === 'ok') return true;
        if (probe.outcome === 'item_bad') return false;
        return null;
      };

      for (let fi = 0; fi < files.length && !ctx.signal.aborted; fi += 1) {
        const file = files[fi]!;
        const rel = `${HANDOVER}/${file}`;
        const readRes = await local.read(rel);
        if (readRes.outcome !== 'ok') return syncErr(readRes, total, skipped);
        const norm = N.normalizeRecordFile(readRes.bytes, partId, ctx.limits.PUSH_BATCH_MAX_ITEMS);
        if (!norm) {
          console.error(`[olympus-whatsapp] skipping malformed spool file: ${file}`);
          const rmBad = await local.remove(rel);
          if (rmBad.outcome !== 'ok' && rmBad.outcome !== 'item_bad') {
            return syncErr(rmBad, total, skipped);
          }
          skipped += 1;
          continue;
        }
        skipped += norm.skipped;
        const items: M.NormalizedItem[] = [];
        for (const item of norm.items) {
          const isLive = item.message_kind === 'message' && item.status === 'live';
          if (isLive && (await ctx.isKnownExternalId(item.external_id))) {
            const lp = item.attachment_ref?.local_path;
            if (!lp) continue;
            const exists = await mediaFileExists(lp);
            if (exists === false) continue;
            if (exists === null) {
              return syncErr(
                { outcome: 'transient', message: `Failed to check media file: ${lp}` },
                total,
                skipped,
              );
            }
          }
          items.push(item);
        }
        if (items.length > 0 || norm.hasChatName || norm.items.length === 0) {
          const step = batchCap > 0 ? batchCap : Math.max(1, items.length);
          const convs = norm.conversations;
          const convsOverflow = convs.length > step;
          if (convsOverflow) {
            for (let ci = 0; ci < convs.length && !ctx.signal.aborted; ci += step) {
              await ctx.emit({
                conversations: convs.slice(ci, ci + step),
                items: [],
                done: false,
              });
            }
          }
          for (let off = 0; off < (items.length || 1) && !ctx.signal.aborted; off += step) {
            const slice = items.slice(off, off + step);
            const tail =
              off + step >= items.length ? { cursor: {}, done: fi === files.length - 1 } : {};
            const head =
              off === 0 && !convsOverflow && convs.length ? { conversations: convs } : {};
            await ctx.emit({ ...head, items: slice, ...tail });
            total += slice.length;
          }
        }
        if (ctx.signal.aborted) break;
        const rmList = [...norm.mediaPaths.filter((p) => localRelInside(p, N.MEDIA_DIR)), rel];
        for (const target of rmList) {
          const rm = await local.remove(target);
          if (rm.outcome !== 'ok') return syncErr(rm, total, skipped);
        }
      }
      const sk = skipped > 0 ? { items_skipped: skipped } : {};
      return { outcome: 'ok', items_emitted: total, ...sk };
    },
  };
}

export const whatsappConnector: M.Connector = createWhatsAppConnector();

export function createWhatsAppHelperTable(installBinDir: string) {
  return Object.freeze({
    'whatsapp-bridge': Object.freeze({
      program: `${installBinDir.replace(/\/+$/, '')}/olympus-whatsapp-bridge`,
      stateDirEnv: 'OLYMPUS_WHATSAPP_STATE_DIR',
      actions: Object.freeze({
        pair: Object.freeze({ args: Object.freeze(['--pair-only']), wait: false }),
        unlink: Object.freeze({ args: Object.freeze(['--unlink']), wait: true }),
        capture: Object.freeze({
          args: Object.freeze(['--capture-approved']),
          wait: false,
          envFromConfig: Object.freeze({ capture_scope: 'OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS' }),
        }),
      }),
    }),
  });
}
