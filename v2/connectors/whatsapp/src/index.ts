import {
  DEFAULT_LIMITS, type AuthBeginResult, type AuthCompleteInput, type AuthSessionState, type Connector,
  type ConnectorAccountIdentity, type ConnectorContext, type ConnectorSyncResult, type CustomSessionContext,
  type CustomSessionStore, type SourceDescriptor,
} from '@olympus/memory-core';
import { LidDirectory, nonEmpty, normalizeJid } from './jids.ts';
import { normalizeBridgeEvents, parseJsonObject, parseSpoolPayload } from './normalize.ts';

export const WHATSAPP_SOURCE_ID = 'whatsapp';
export const WHATSAPP_MESSAGES_PART_ID = 'messages';
export const DEFAULT_BRIDGE_BASE_URL = 'http://127.0.0.1/bridge/whatsapp';
export const WHATSAPP_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.7-1.2A9 9 0 1 0 12 3Z"/><path d="M9.5 8.8c.2-.4.4-.4.7-.4h.5c.2 0 .4.1.5.4l.7 1.6c.1.2.1.4-.1.6l-.5.6c-.1.1-.2.3-.1.5.4.8 1.2 1.6 2 2 .2.1.4 0 .5-.1l.6-.5c.2-.2.4-.2.6-.1l1.6.7c.3.1.4.3.4.5v.5c0 .3 0 .5-.4.7-.6.3-1.7.5-3.1-.1-1.6-.7-3.4-2.5-4.1-4.1-.6-1.4-.4-2.5-.1-3.1Z"/></svg>';

export interface WhatsAppConnectorOptions { readonly bridgeBaseUrl?: string }

export const WHATSAPP_DESCRIPTOR: SourceDescriptor = {
  sourceId: WHATSAPP_SOURCE_ID, displayName: 'WhatsApp', logoSvg: WHATSAPP_LOGO_SVG,
  auth: { kind: 'custom_session', label: 'WhatsApp Linked Device (QR)' },
  capabilities: { folders: false, conversations: true, labels: false, senders: true, media: true, children: true },
  ruleGroupings: ['source', 'account', 'conversation', 'person'],
  parts: [{ partId: WHATSAPP_MESSAGES_PART_ID, displayName: 'Messages', recordKind: 'text', freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' }, costModel: { kind: 'free' } }],
};

const SK = { url: 'bridge_url', pair: 'pairing_session_id', acct: 'external_account_id', name: 'display_name', lid: 'self_lid', paired: 'paired' } as const;

function seedGroupNames(target: Map<string, string>, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (nonEmpty(v)) target.set(normalizeJid(k), nonEmpty(v)!);
}

async function resolveAccountFromBody(body: Record<string, unknown>, store?: CustomSessionStore): Promise<{ acct?: string; name?: string; lid?: string }> {
  const rawAcct = nonEmpty(body['external_account_id']) ?? nonEmpty(body['jid']) ?? (await store?.get(SK.acct)) ?? '';
  const acct = normalizeJid(rawAcct) || rawAcct || undefined;
  const name = nonEmpty(body['display_name']) ?? (await store?.get(SK.name)) ?? acct;
  const lid = normalizeJid(nonEmpty(body['lid']) ?? nonEmpty(body['self_lid'])) || undefined;
  return { acct, name, lid };
}

const okSession = (acct?: string, name?: string): AuthSessionState => ({
  status: 'ok', ...(acct ? { external_account_id: acct } : {}), ...(name ? { display_name: name } : {}),
});

export function createWhatsAppConnector(options: WhatsAppConnectorOptions = {}): Connector {
  const baseUrlOf = async (ctx: ConnectorContext): Promise<string> =>
    ((await ctx.sessionStore?.get(SK.url))?.trim() || options.bridgeBaseUrl?.trim() || DEFAULT_BRIDGE_BASE_URL).replace(/\/+$/, '');

  return {
    descriptor: WHATSAPP_DESCRIPTOR,
    session: {
      async begin(ctx: CustomSessionContext): Promise<AuthBeginResult> {
        const res = await ctx.http({ method: 'POST', url: `${await baseUrlOf(ctx)}/session/pair`, signal: ctx.signal });
        const fallbackId = `wa-pair-${ctx.nowMs()}`;
        if (res.outcome !== 'ok') return { kind: 'instructions', prompt: res.message, sessionId: fallbackId };
        const body = parseJsonObject(res.bodyText), sessionId = nonEmpty(body['session_id']) ?? fallbackId;
        if (nonEmpty(body['status']) === 'unsupported_link_step' || nonEmpty(body['step']) === 'passkey_prologue_request') {
          return { kind: 'instructions', prompt: nonEmpty(body['prompt']) ?? 'WhatsApp requested passkey verification, which headless linking does not support.', sessionId };
        }
        await ctx.sessionStore.set(SK.pair, sessionId);
        const qrData = nonEmpty(body['qr_code']) ?? nonEmpty(body['qr']) ?? nonEmpty(body['qr_path']);
        return { kind: 'qr', prompt: nonEmpty(body['prompt']) ?? 'Scan this QR in WhatsApp: Settings > Linked Devices > Link a Device', ...(qrData ? { data: qrData } : {}), sessionId };
      },

      async complete(ctx: CustomSessionContext, input: AuthCompleteInput): Promise<AuthSessionState> {
        const sessionId = input.sessionId ?? (await ctx.sessionStore.get(SK.pair)) ?? '';
        const res = await ctx.http({
          method: 'POST', url: `${await baseUrlOf(ctx)}/session/complete`, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: sessionId, code: input.code, params: input.params }), signal: ctx.signal,
        });
        if (res.outcome !== 'ok') return { status: res.outcome === 'auth_expired' ? 'auth_expired' : 'needs_owner', message: res.message };
        const body = parseJsonObject(res.bodyText), status = nonEmpty(body['status']);
        const proof = body['proof'] as Record<string, unknown> | undefined;
        const proofOk = !proof || (proof['authenticated'] === true && proof['device_persisted'] === true);
        if ((status === 'ok' || status === 'ready' || body['paired'] === true) && proofOk) {
          const { acct, name, lid } = await resolveAccountFromBody(body, ctx.sessionStore);
          await ctx.sessionStore.set(SK.paired, 'true');
          if (acct) await ctx.sessionStore.set(SK.acct, acct);
          if (name) await ctx.sessionStore.set(SK.name, name);
          if (lid) await ctx.sessionStore.set(SK.lid, lid);
          await ctx.sessionStore.delete(SK.pair);
          return okSession(acct, name);
        }
        return status === 'auth_expired' || status === 'logged_out'
          ? { status: 'auth_expired', message: nonEmpty(body['message']) ?? 'WhatsApp session expired' }
          : { status: 'needs_owner', message: nonEmpty(body['message']) ?? 'WhatsApp pairing not yet confirmed on the phone' };
      },

      async validate(ctx: CustomSessionContext): Promise<AuthSessionState> {
        const res = await ctx.http({ method: 'GET', url: `${await baseUrlOf(ctx)}/session/status`, signal: ctx.signal });
        if (res.outcome !== 'ok') return { status: res.outcome === 'auth_expired' ? 'auth_expired' : 'needs_owner', message: res.message };
        const body = parseJsonObject(res.bodyText), status = nonEmpty(body['status']);
        if (body['logged_out'] === true || status === 'auth_expired' || status === 'logged_out') {
          await ctx.sessionStore.delete(SK.paired);
          return { status: 'auth_expired', message: nonEmpty(body['message']) ?? 'Logged out by linked phone' };
        }
        const paired = (await ctx.sessionStore.get(SK.paired)) === 'true';
        if (body['paired'] === true || body['connected'] === true || status === 'ok' || (status === undefined && body['paired'] === undefined && paired)) {
          const { acct, name } = await resolveAccountFromBody(body, ctx.sessionStore);
          return okSession(acct, name);
        }
        return { status: 'needs_owner', message: nonEmpty(body['message']) ?? 'WhatsApp device is not paired' };
      },

      async revoke(ctx: CustomSessionContext): Promise<void> {
        await ctx.http({ method: 'POST', url: `${await baseUrlOf(ctx)}/session/unlink`, signal: ctx.signal });
        for (const key of await ctx.sessionStore.keys()) await ctx.sessionStore.delete(key);
      },
    },

    async identify(ctx: ConnectorContext): Promise<ConnectorAccountIdentity> {
      const storedId = await ctx.sessionStore?.get(SK.acct), storedName = await ctx.sessionStore?.get(SK.name);
      if (storedId && storedName) return { external_account_id: storedId, display_name: storedName };
      const res = await ctx.http({ method: 'GET', url: `${await baseUrlOf(ctx)}/session/status`, signal: ctx.signal });
      if (res.outcome !== 'ok') throw new Error(`WhatsApp account identity unavailable: ${res.message}`);
      const { acct, name } = await resolveAccountFromBody(parseJsonObject(res.bodyText), ctx.sessionStore);
      const id = acct || ctx.accountId;
      return { external_account_id: id, display_name: name ?? id };
    },

    async sync(ctx: ConnectorContext): Promise<ConnectorSyncResult> {
      const base = await baseUrlOf(ctx), initial = await ctx.getCursor();
      let spoolCursor = typeof initial['spool_cursor'] === 'string' ? initial['spool_cursor'] : '';
      const lids = new LidDirectory(), groupNames = new Map<string, string>();
      lids.seed(initial['lid_map']);
      seedGroupNames(groupNames, initial['group_names']);
      let selfJid = normalizeJid(await ctx.sessionStore?.get(SK.acct));
      let selfLid = normalizeJid(await ctx.sessionStore?.get(SK.lid));
      let totalEmitted = 0;

      while (!ctx.signal.aborted) {
        const url = spoolCursor ? `${base}/events?cursor=${encodeURIComponent(spoolCursor)}` : `${base}/events`;
        const res = await ctx.http({ method: 'GET', url, signal: ctx.signal });
        if (res.outcome !== 'ok') {
          return { outcome: res.outcome, items_emitted: totalEmitted, ...(res.outcome === 'rate_limited' ? { retry_after_ms: res.retryAfterMs } : {}), message: res.message };
        }
        const page = parseSpoolPayload(res.bodyText, res.headers);
        if (page.lidMap) lids.seed(page.lidMap);
        seedGroupNames(groupNames, page.groupNames);
        if (page.selfJid) selfJid = normalizeJid(page.selfJid);
        if (page.selfLid) selfLid = normalizeJid(page.selfLid);

        const { conversations, items } = normalizeBridgeEvents(page.events, {
          partId: ctx.partId || WHATSAPP_MESSAGES_PART_ID, lids, groupNames, selfJid, selfLid, nowMs: () => ctx.nowMs(),
        });
        const nextSpool = page.nextCursor ?? spoolCursor;
        const nextCursor: Record<string, unknown> = { spool_cursor: nextSpool, lid_map: lids.exportMap(), group_names: Object.fromEntries(groupNames.entries()) };

        const batchSize = DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS;
        if (items.length === 0 && (conversations.length > 0 || nextSpool !== spoolCursor)) {
          await ctx.emit({ conversations, items: [], cursor: nextCursor, done: page.done });
        }
        for (let offset = 0; offset < items.length; offset += batchSize) {
          const slice = items.slice(offset, offset + batchSize), isLast = offset + batchSize >= items.length;
          await ctx.emit({ ...(offset === 0 ? { conversations } : {}), items: slice, ...(isLast ? { cursor: nextCursor, done: page.done } : {}) });
          totalEmitted += slice.length;
        }
        if (page.done || !page.nextCursor || page.nextCursor === spoolCursor) break;
        spoolCursor = page.nextCursor;
      }
      return { outcome: 'ok', items_emitted: totalEmitted };
    },
  };
}

export const whatsappConnector: Connector = createWhatsAppConnector();
export { LidDirectory, buildSenderFact, cleanDisplayName, conversationKindForJid, normalizeJid, phoneFromJid, unsavedLidLabel, type SenderNamesRecord } from './jids.ts';
export { normalizeBridgeEvents, parseSpoolPayload, type ParsedSpoolPage, type RawWhatsAppBridgeEvent } from './normalize.ts';
