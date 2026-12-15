import { localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';
import * as N from './normalize.ts';

const NO_CHATS = 'No chats chosen';
const STATUS = ['capture-status.json', 'native-service-readiness.json', 'pairing-status.json'];
const EXPIRED = new Set(
  'auth_expired logged_out session_revoked auth_key_unregistered telegram_session_not_authorized'.split(
    ' ',
  ),
);
const utf8 = new TextDecoder();

export const TELEGRAM_SOURCE_DESCRIPTOR: M.SourceDescriptor = Object.freeze<M.SourceDescriptor>({
  sourceId: 'telegram',
  displayName: 'Telegram',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
    '<path stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ' +
    'd="M21 4 3 11l6.5 2.5L19 6l-7 9.5V20l3.5-3.2L19 19l2-15Z"/></svg>',
  auth: { kind: 'custom_session', label: 'Telegram (Telethon MTProto)' },
  capabilities: {
    folders: true,
    conversations: true,
    labels: false,
    senders: true,
    media: true,
    children: true,
  },
  ruleGroupings: ['source', 'account', 'conversation', 'folder', 'person'],
  parts: [
    {
      partId: 'messages',
      displayName: 'Messages',
      recordKind: 'text',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
      costModel: { kind: 'free' },
    },
  ],
  local: { helper: 'telegram-reader', handover: N.HANDOVER },
});

type JsonRec = Record<string, unknown> | null;
const errMsg = (r: JsonRec, fb: string) => N.pick(r, 'reason', 'error', 'message') ?? fb;
const syncErr = (r: M.ConnectorLocalFailure, items_emitted: number, skipped: number) => ({
  outcome: r.outcome,
  items_emitted,
  message: r.message,
  ...(skipped > 0 && { items_skipped: skipped }),
});
const toB64 = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join(''));

async function resolveAccount(srcs: (JsonRec | undefined)[], store?: M.CustomSessionStore) {
  const acct =
    srcs.map((s) => N.pickId(s, 'external_account_id', 'user_id', 'account_id')).find(Boolean) ??
    (await store?.get('external_account_id')) ??
    undefined;
  const name =
    srcs.map((s) => N.pick(s, 'display_name', 'name')).find(Boolean) ??
    (await store?.get('display_name')) ??
    acct;
  const username =
    srcs.map((s) => N.pick(s, 'username')).find(Boolean) ??
    (await store?.get('username')) ??
    undefined;
  return { acct, name, username };
}

async function readJsons(local: M.ConnectorLocal, paths: readonly string[]) {
  const files: JsonRec[] = [];
  for (const rel of paths) {
    const res = await local.read(rel);
    if (res.outcome === 'ok') files.push(N.parseJson(utf8.decode(res.bytes)));
    else if (res.outcome === 'item_bad') files.push(null);
    else return { ok: false as const, res };
  }
  return { ok: true as const, files };
}

const isNoChats = (cs: JsonRec, rd: JsonRec, ps: JsonRec) => {
  const st = N.str(ps?.['status']);
  const linked = st === 'linked' || st === 'authorized';
  const active =
    rd?.['authenticated'] === true ||
    rd?.['connected'] === true ||
    cs?.['connected'] === true ||
    Boolean(N.str(cs?.['connected_through']));
  return (
    cs?.['chats_chosen'] === false ||
    cs?.['scope_configured'] === false ||
    N.str(cs?.['status']) === 'no_chats_chosen' ||
    rd?.['approved_chats'] === 0 ||
    (linked && !active)
  );
};

async function idleNoChats(local: M.ConnectorLocal): Promise<boolean> {
  const st = await readJsons(local, STATUS);
  return st.ok && isNoChats(st.files[0] ?? null, st.files[1] ?? null, st.files[2] ?? null);
}

async function checkSession(
  ctx: M.CustomSessionContext,
  input?: M.AuthCompleteInput,
): Promise<M.AuthSessionState> {
  if (!ctx.local) return { status: 'needs_owner', message: 'Telegram local helper is unavailable' };
  const read = await readJsons(ctx.local, input ? STATUS.slice(1) : STATUS);
  if (!read.ok) return { status: 'needs_owner', message: read.res.message };
  const [cs, rd, ps] = input ? [null, read.files[0] ?? null, read.files[1] ?? null] : read.files;
  if (ps?.['logged_out'] === true || EXPIRED.has(N.pick(ps, 'status', 'reason') ?? '')) {
    if (!input) await ctx.sessionStore.delete('paired');
    return { status: 'auth_expired', message: errMsg(ps ?? null, 'Telegram session expired') };
  }
  const p = input?.params;
  const rcpt = p?.['receipt'] ? N.parseJson(p['receipt']) : N.rec(p);
  const okRcpt =
    rcpt?.['status'] === 'ready' &&
    (!rcpt['event'] || rcpt['event'] === 'ready') &&
    N.rec(rcpt?.['proof'])?.['authenticated'] === true;
  const st = N.str(ps?.['status']);
  const ready =
    rd?.['authenticated'] === true ||
    (rd?.['paired'] === true && rd['connected'] === true) ||
    st === 'linked' ||
    st === 'authorized';
  const ok = input ? st !== 'failed' && (ready || okRcpt) : ready || cs?.['connected'] === true;
  if (!ok) {
    const fb = input ? 'Telegram sign-in is not complete yet' : 'Telegram reader is not signed in';
    return { status: 'needs_owner', message: input ? errMsg(ps ?? null, fb) : fb };
  }
  const { acct, name, username } = await resolveAccount(
    input ? [rcpt, N.rec(p), ps, rd] : [rd, ps],
    ctx.sessionStore,
  );
  if (input) {
    for (const [k, v] of Object.entries({
      paired: 'true',
      external_account_id: acct,
      display_name: name,
      username,
    }))
      if (v) await ctx.sessionStore.set(k, v);
    await ctx.sessionStore.delete('pairing_session_id');
  }
  const idle = !input && isNoChats(cs ?? null, rd ?? null, ps ?? null);
  return {
    status: 'ok',
    ...(acct && { external_account_id: acct }),
    ...(name && { display_name: name }),
    ...(idle && { message: NO_CHATS }),
  };
}

async function emitFileBatch(
  ctx: M.ConnectorContext,
  folders: readonly M.NormalizedFolder[],
  convs: readonly M.NormalizedConversation[],
  items: readonly M.NormalizedItem[],
  cursor: Readonly<Record<string, unknown>>,
  done: boolean,
): Promise<number> {
  const max = Math.max(1, ctx.limits.PUSH_BATCH_MAX_ITEMS);
  if (folders.length <= max && convs.length <= max && items.length <= max) {
    await ctx.emit({
      ...(folders.length && { folders }),
      ...(convs.length && { conversations: convs }),
      items,
      cursor,
      done,
    });
    return items.length;
  }
  for (let i = 0; i < folders.length && !ctx.signal.aborted; i += max)
    await ctx.emit({ folders: folders.slice(i, i + max), items: [], done: false });
  for (let i = 0; i < convs.length && !ctx.signal.aborted; i += max)
    await ctx.emit({ conversations: convs.slice(i, i + max), items: [], done: false });
  if (!items.length)
    return (!ctx.signal.aborted && (await ctx.emit({ items: [], cursor, done })), 0);
  let emitted = 0;
  for (let i = 0; i < items.length && !ctx.signal.aborted; i += max) {
    const slice = items.slice(i, i + max);
    await ctx.emit({
      items: slice,
      ...(i + max >= items.length ? { cursor, done } : { done: false }),
    });
    emitted += slice.length;
  }
  return emitted;
}

export function createTelegramConnector(): M.Connector {
  return {
    descriptor: TELEGRAM_SOURCE_DESCRIPTOR,
    session: {
      async begin(ctx) {
        const sid = `tg-pair-${ctx.nowMs()}`;
        const instr = (prompt: string) =>
          ({ kind: 'instructions', prompt, sessionId: sid }) as const;
        if (!ctx.local) return instr('Telegram local helper is unavailable');
        const run = await ctx.local.run('pair');
        if (run.outcome !== 'ok') return instr(run.message);
        if (run.exit_code !== null && run.exit_code !== 0)
          return instr(run.output.trim() || `Telegram sign-in exited (${run.exit_code})`);
        await ctx.sessionStore.set('pairing_session_id', sid);
        const qr = await ctx.local.read('qr.png');
        if (qr.outcome === 'ok' && qr.bytes.length > 0) {
          const data = `data:image/png;base64,${toB64(qr.bytes)}`;
          return {
            kind: 'qr',
            data,
            sessionId: sid,
            prompt: 'Scan this QR in Telegram: Settings > Devices > Link Desktop Device',
          };
        }
        const psRead = await readJsons(ctx.local, ['pairing-status.json']);
        const ps = psRead.ok ? (psRead.files[0] ?? null) : null;
        return {
          kind: 'code',
          prompt: N.str(ps?.['prompt']) ?? 'Enter the login code sent to your Telegram app.',
          sessionId: N.str(ps?.['session_id']) ?? sid,
        };
      },
      complete: (ctx, input) => checkSession(ctx, input),
      validate: (ctx) => checkSession(ctx),
      async revoke(ctx) {
        if (!ctx.local) throw new Error('Telegram local helper is unavailable');
        const res = await ctx.local.run('unlink');
        const b = res.outcome === 'ok' ? N.parseJson(res.output) : null;
        const ok =
          b?.['unlinked'] === true ||
          b?.['removed_here'] === true ||
          N.str(b?.['status']) === 'unlinked';
        if (res.outcome !== 'ok' || res.exit_code !== 0 || !ok)
          throw new Error('Telegram unlink failed: session is still here');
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
      const listRes = await local.list(N.HANDOVER);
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
      if (!files.length)
        return {
          outcome: 'ok',
          items_emitted: 0,
          ...((await idleNoChats(local)) && { message: NO_CHATS }),
        };
      const [partId, ownerId] = [
        ctx.partId || 'messages',
        (await ctx.sessionStore?.get('external_account_id')) ?? undefined,
      ];
      let [total, skipped] = [0, 0];
      for (let fi = 0; fi < files.length && !ctx.signal.aborted; fi += 1) {
        const file = files[fi]!;
        const rel = `${N.HANDOVER}/${file}`;
        const readRes = await local.read(rel);
        if (readRes.outcome !== 'ok') return syncErr(readRes, total, skipped);
        const norm = N.normalizeSpoolFile(
          readRes.bytes,
          partId,
          ctx.nowMs(),
          ownerId,
          ctx.limits.PUSH_BATCH_MAX_ITEMS,
        );
        skipped += norm.skipped;
        const items: M.NormalizedItem[] = [];
        for (const it of norm.items) {
          if (
            it.message_kind === 'message' &&
            it.status === 'live' &&
            !it.attachment_ref &&
            (await ctx.isKnownExternalId(it.external_id))
          )
            continue;
          items.push(it);
        }
        total += await emitFileBatch(
          ctx,
          norm.folders,
          norm.conversations,
          items,
          { last_spool_file: file },
          fi === files.length - 1,
        );
        if (ctx.signal.aborted) break;
        for (const target of [
          ...norm.mediaPaths.filter((p) => localRelInside(p, N.HANDOVER)),
          rel,
        ]) {
          const rm = await local.remove(target);
          if (rm.outcome !== 'ok') return syncErr(rm, total, skipped);
        }
      }
      return {
        outcome: 'ok',
        items_emitted: total,
        ...(skipped > 0 && { items_skipped: skipped }),
      };
    },
  };
}

export const telegramConnector: M.Connector = createTelegramConnector();

export function createTelegramHelperTable(binDir: string, pythonBin = 'python3') {
  const s = `${binDir.replace(/\/+$/, '')}/telegram-telethon-reader.py`;
  const act = (args: string[], wait: boolean, envFromConfig?: Record<string, string>) =>
    Object.freeze({
      args: Object.freeze(args),
      wait,
      ...(envFromConfig && { envFromConfig: Object.freeze(envFromConfig) }),
    });
  return Object.freeze({
    'telegram-reader': Object.freeze({
      program: pythonBin,
      stateDirEnv: 'OLYMPUS_TELEGRAM_STATE_DIR',
      actions: Object.freeze({
        pair: act([s, '--pair-only'], false),
        unlink: act([s, '--unlink'], true),
        capture: act([s, '--gateway'], false, {
          capture_scope: 'OLYMPUS_TELEGRAM_ALLOWED_CHAT_SCOPES',
        }),
      }),
    }),
  });
}
