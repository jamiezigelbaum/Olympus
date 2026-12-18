import { FORWARDED_ORIGIN_UNKNOWN, localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';

export const MEDIA_DIR = 'spool/media';
const JID_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const MSG_KINDS = new Set(['message', 'reaction', 'edit', 'system']);
// `quoted_text` and all five media fetch/decrypt fields are omitted by contract.
const PASS_META = (
  'record_version sender_alt_source chat_alt_source quoted_author_alt_source ' +
  'forwarded_channel_jid forwarded_channel_name mentions preview_title preview_description ' +
  'media_type media_duration_seconds download_status edited_target_id ' +
  'reaction_key reaction_removed reaction_target_id reaction_sender_timestamp_ms'
).split(' ');
const PASS_JID =
  'chat_alt_jid quoted_author_jid quoted_author_alt_jid reaction_target_chat_jid'.split(' ');
const FWD_SRC = ['forwarded_from', 'forwarded_channel_name', 'forwarded_channel_jid'];
const FWD_KEYS = [...FWD_SRC, 'forwarded', 'is_forwarded'];
const MIME = { audio: 'audio/ogg', image: 'image/jpeg', video: 'video/mp4', text: 'text/plain' };
const MEDIA_ALT: Record<string, M.MediaKind> = { sticker: 'image', video_note: 'video' };

export type RawBridgeEvent = Readonly<Record<string, unknown>> & { id: string; chat_jid: string };
export const nonEmpty = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export const verbatimTitle = (v: unknown) =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined;
export const asRecord = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const pickStr = (rec: Record<string, unknown> | null | undefined, ...ks: string[]) =>
  ks.map((k) => nonEmpty(rec?.[k])).find(Boolean);

export function normalizeJid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at <= 0) return s;
  const srv = s.slice(at + 1);
  return `${s.slice(0, at).split(':')[0]!}@${srv === 'c.us' ? 's.whatsapp.net' : srv}`;
}

export const isGrp = (j: string) => j.endsWith('@g.us');
const isPn = (j: string) => /^\d+@s\.whatsapp\.net$/.test(j);
const isLid = (j: string) => /^\d+@lid$/.test(j);
const isChan = (j: string) => j.endsWith('@broadcast') || j.endsWith('@newsletter');
const isUser = (j: string) => Boolean(j) && !isGrp(j) && !isChan(j);
const isPair = (a: string, b: string) => (isLid(a) && isPn(b)) || (isPn(a) && isLid(b));
const phoneOf = (j: string) => (isPn(j) ? `+${j.slice(0, j.indexOf('@'))}` : null);
const unsavedLid = (lid: string) =>
  `Unsaved WhatsApp contact ·${/\d{1,4}$/.exec(lid.slice(0, lid.indexOf('@')))?.[0] ?? lid}`;
const toPn = (raw: unknown) => {
  const n = normalizeJid(raw);
  return isPn(n) ? n : /^\+?\d+$/.test(n) ? `${n.replace(/^\+/, '')}@s.whatsapp.net` : '';
};

export const parseJsonObject = (raw: string | undefined): Record<string, unknown> => {
  try {
    return raw ? (asRecord(JSON.parse(raw)) ?? {}) : {};
  } catch {
    return {};
  }
};

function isKnownRecord(r: Record<string, unknown>): boolean {
  if (!nonEmpty(r['id']) || !nonEmpty(r['chat_jid'])) return false;
  const rk = r['record_kind'];
  if (rk !== undefined && rk !== '' && rk !== 'chat_name') return false;
  if (
    rk === 'chat_name' &&
    verbatimTitle(r['chat_name']) === undefined &&
    !Array.isArray(r['participants'])
  ) {
    return false;
  }
  const mk = r['message_kind'];
  if (mk !== undefined && mk !== '' && (typeof mk !== 'string' || !MSG_KINDS.has(mk))) return false;
  const mp = r['media_path'];
  return mp === undefined || mp === '' || (typeof mp === 'string' && localRelInside(mp, MEDIA_DIR));
}

function parseRecordFile(bytes: Uint8Array): readonly RawBridgeEvent[] | null {
  try {
    let text = utf8.decode(bytes);
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (!text.length) return null;
    const events: RawBridgeEvent[] = [];
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line.trim()) continue;
      const rec = asRecord(JSON.parse(line));
      if (!rec || !isKnownRecord(rec)) return null;
      events.push(rec as RawBridgeEvent);
    }
    return events.length > 0 ? events : null;
  } catch {
    return null;
  }
}

function resolveChat(evt: RawBridgeEvent, sJids: readonly string[]) {
  const raw = normalizeJid(evt.chat_jid);
  if (!isUser(raw)) return { chat: raw, alias: '' };
  const cands = [normalizeJid(evt['chat_alt_jid']), ...(evt['from_me'] !== true ? sJids : [])];
  const alt = cands.find((c) => isPair(raw, c)) ?? '';
  if (!alt) return { chat: raw, alias: '' };
  return isPn(raw) ? { chat: raw, alias: alt } : { chat: alt, alias: raw };
}

function cleanName(v: unknown): string | null {
  const s = nonEmpty(v);
  return s && !JID_RE.test(s) ? s : null;
}

function buildSender(evt: RawBridgeEvent, sJids: readonly string[]) {
  const fromMe = evt['from_me'] === true;
  const [rawS, alt] = [sJids[0]!, sJids[1]!];
  const [chat, chatAlt] = [normalizeJid(evt['chat_jid']), normalizeJid(evt['chat_alt_jid'])];
  const eff = isUser(rawS) ? rawS : !fromMe && isUser(chat) ? chat : '';
  const aSrc = nonEmpty(evt['sender_alt_source']);
  const altR = aSrc ? `whatsapp_alt_${aSrc}` : 'whatsapp_lid_map';
  const pool = [eff, ...sJids.slice(1), ...(!fromMe && isUser(chat) ? [chat, chatAlt] : [])];
  const pnJ = pool.find(isPn) ?? '';
  const lidJ = pool.find(isLid) ?? '';
  const [contact, profile] = [cleanName(evt['sender_contact_name']), cleanName(evt['sender_name'])];
  const phone = phoneOf(pnJ);
  const raw = phone ?? (lidJ ? unsavedLid(lidJ) : eff || 'WhatsApp System');
  const best = contact ?? profile ?? raw;
  const bestSrc: M.IdentityNameSource = contact ? 'contact' : profile ? 'profile' : 'raw';
  const altP = profile && profile !== best ? profile : null;
  const pnR = isPn(eff) ? 'whatsapp_phone_jid' : isPn(alt) ? altR : 'whatsapp_lid_map';
  const lidR = isLid(eff) ? 'whatsapp_lid' : isLid(alt) ? altR : 'whatsapp_lid_map';
  const ids: M.NormalizedSenderIdentity[] = [];
  let pUsed = bestSrc === 'profile';
  const add = (k: M.IdentityKind, v: string, allowP: boolean, r: string, shared?: boolean) => {
    const p = allowP && Boolean(altP) && !pUsed;
    if (p) pUsed = true;
    const ns: M.IdentityNameSource = shared ? 'raw' : p ? 'profile' : bestSrc;
    const dn = shared ? 'WhatsApp System' : p ? altP! : best;
    const sh = shared ? { is_shared: true } : {};
    ids.push({ kind: k, value_norm: v, display_name: dn, name_source: ns, ...sh, link_reason: r });
  };
  if (phone) add('phone', phone, false, pnR);
  if (lidJ) add('whatsapp_lid', lidJ, Boolean(phone), lidR);
  if (pnJ) add('provider_id', pnJ, true, pnR);
  const fb = eff || 'system@whatsapp';
  if (!ids.length) add('provider_id', fb, false, eff ? 'whatsapp_jid' : 'whatsapp_system', !eff);
  const fwdFlag = evt['forwarded'] === true || evt['is_forwarded'] === true;
  const fwd = pickStr(evt, ...FWD_SRC) ?? (fwdFlag ? FORWARDED_ORIGIN_UNKNOWN : undefined);
  const qJ = normalizeJid(evt['quoted_author_jid']);
  const qA = qJ ? normalizeJid(evt['quoted_author_alt_jid']) : '';
  const qFb = qJ ? (phoneOf(qJ) ?? phoneOf(qA) ?? qJ) : undefined;
  const qa = nonEmpty(evt['quoted_author']) ?? qFb;
  const opt = { ...(fwd && { forwarded_from: fwd }), ...(qa && { quoted_author: qa }) };
  const sender = { identities: ids, is_from_me: fromMe, ...opt };
  const names = { ...(contact && { contact }), ...(profile && { profile }), raw };
  return { sender, names, unmappedLid: Boolean(lidJ && !pnJ) };
}

const parseMs = (v: unknown) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

export function normalizeRecordFile(bytes: Uint8Array, partId: string, maxParticipants?: number) {
  const events = parseRecordFile(bytes);
  if (!events) return null;
  type Acc = {
    c: M.NormalizedConversation;
    p: Map<string, M.NormalizedSenderIdentity>;
    a: Set<string>;
  };
  const convMap = new Map<string, Acc>();
  const items: M.NormalizedItem[] = [];
  const mediaPaths = new Set<string>();
  let skipped = 0;
  let hasChatName = false;

  for (const evt of events) {
    const lp = nonEmpty(evt['media_path']);
    if (lp) mediaPaths.add(lp);
    if (evt['secret_redacted'] === true) {
      skipped += 1;
      continue;
    }
    const sJids = [
      normalizeJid(evt['sender_jid']),
      normalizeJid(evt['sender_alt_jid']),
      toPn(evt['sender_phone_jid']),
      normalizeJid(evt['sender_lid']),
    ];
    const { chat, alias } = resolveChat(evt, sJids);
    const rawT = verbatimTitle(evt['chat_name']);
    const at = parseMs(evt['timestamp']);
    const ed = nonEmpty(evt['edited_target_id']);
    const mt = typeof evt['media_type'] === 'string' ? evt['media_type'] : '';
    const mk0 = String(evt['message_kind']);
    const mkDef = mt === 'reaction' ? 'reaction' : ed ? 'edit' : 'message';
    const mk = (MSG_KINDS.has(mk0) ? mk0 : mkDef) as M.MessageKind;
    const rm = mk === 'reaction' && evt['reaction_removed'] === true;
    const del =
      evt['deleted'] === true || evt['revoked'] === true || evt['status'] === 'deleted' || rm;
    const txt = typeof evt['text'] === 'string' ? evt['text'] : '';
    const kind: M.ConversationKind = isGrp(chat) ? 'group' : isChan(chat) ? 'channel' : 'dm';
    let entry = convMap.get(chat);
    if (evt['record_kind'] === 'chat_name') {
      hasChatName = true;
      const rawRoster = Array.isArray(evt['participants']) ? evt['participants'] : null;
      const rosterComplete =
        typeof evt['roster_complete'] === 'boolean' ? evt['roster_complete'] : undefined;
      const rosterSyncedAt =
        typeof evt['roster_synced_at'] === 'number' && Number.isFinite(evt['roster_synced_at'])
          ? Math.trunc(evt['roster_synced_at'])
          : undefined;
      if (rawT !== undefined || rawRoster !== null) {
        if (!entry) {
          const c0 = { external_id: chat, kind, title: rawT ?? '', last_item_at: at };
          convMap.set(chat, (entry = { c: c0, p: new Map(), a: new Set() }));
        }
        const prevAt = entry.c.last_item_at;
        const last = at !== null && (prevAt == null || at > prevAt) ? at : prevAt;
        entry.c = {
          ...entry.c,
          title: rawT !== undefined && rawT.length > 0 ? rawT : entry.c.title,
          last_item_at: last,
          ...(rosterComplete !== undefined ? { roster_complete: rosterComplete } : {}),
          ...(rosterSyncedAt !== undefined ? { roster_synced_at: rosterSyncedAt } : {}),
        };
        if (rawRoster) {
          for (const rawP of rawRoster) {
            if (!rawP || typeof rawP !== 'object') continue;
            const recP = rawP as Record<string, unknown>;
            const pJids = [
              normalizeJid(recP['phone_jid']),
              normalizeJid(recP['jid']),
              normalizeJid(recP['lid']),
            ].filter(Boolean);
            const pnJ = pJids.find(isPn) ?? '';
            const lidJ = pJids.find(isLid) ?? '';
            const phone = phoneOf(pnJ);
            const name = cleanName(recP['display_name']);
            const rawRole = nonEmpty(recP['role']);
            const role: M.ParticipantRole | undefined =
              rawRole === 'owner' || rawRole === 'admin' || rawRole === 'member'
                ? rawRole
                : undefined;
            const roleO = role ? { role } : {};
            const dn = name ?? phone ?? (lidJ ? unsavedLid(lidJ) : (pJids[0] ?? ''));
            const ns: M.IdentityNameSource = name ? 'profile' : 'raw';
            if (phone) {
              entry.p.set(`phone:${phone}`, {
                kind: 'phone',
                value_norm: phone,
                display_name: dn,
                name_source: ns,
                link_reason: 'whatsapp_group_roster',
                ...roleO,
              });
            } else if (lidJ) {
              entry.p.set(`whatsapp_lid:${lidJ}`, {
                kind: 'whatsapp_lid',
                value_norm: lidJ,
                display_name: dn,
                name_source: ns,
                link_reason: 'whatsapp_group_roster',
                ...roleO,
              });
            } else if (pJids[0]) {
              entry.p.set(`provider_id:${pJids[0]}`, {
                kind: 'provider_id',
                value_norm: pJids[0],
                display_name: dn,
                name_source: ns,
                link_reason: 'whatsapp_group_roster',
                ...roleO,
              });
            }
          }
        }
      }
      continue;
    }
    const { sender, names, unmappedLid } = buildSender(evt, sJids);
    const savedAt = parseMs(evt['saved_at']) ?? at ?? 0;
    const isM = /^(audio|image|video|document)$/.test(mt);
    const mDef = MEDIA_ALT[mt] ?? (isM ? mt : 'text');
    const mKind = (mk === 'reaction' ? 'text' : mDef) as M.MediaKind;
    const rawId = evt.id.trim();
    const dmP =
      sender.is_from_me || isGrp(chat) ? '' : (names.contact ?? names.profile ?? names.raw);
    const fb = phoneOf(chat) ?? (isLid(chat) ? unsavedLid(chat) : chat);
    const title = isGrp(chat) ? (rawT ?? '') : (rawT ?? '') || dmP || fb;
    if (!entry) {
      const c0 = { external_id: chat, kind, title, last_item_at: at };
      convMap.set(chat, (entry = { c: c0, p: new Map(), a: new Set() }));
    }
    if (alias && alias !== chat) entry.a.add(alias);
    const prevAt = entry.c.last_item_at;
    const last = at !== null && (prevAt == null || at > prevAt) ? at : prevAt;
    entry.c = { ...entry.c, title: rawT || entry.c.title, last_item_at: last };
    const p0 = sender.identities[0];
    if (p0 && !p0.is_shared) entry.p.set(`${p0.kind}:${p0.value_norm}`, p0);
    const rawBody = mKind === 'audio' ? (nonEmpty(txt) ?? null) : txt || null;
    const body = del ? null : mk === 'reaction' ? (nonEmpty(evt['reaction_key']) ?? null) : rawBody;
    const sz = evt['media_size_bytes'];
    const defMime = MIME[mKind as keyof typeof MIME] ?? 'application/octet-stream';
    const mime = nonEmpty(evt['media_mime']) ?? defMime;
    const szO = typeof sz === 'number' && sz > 0 ? { size_bytes: sz } : {};
    const att = !del && lp ? { attachment_ref: { local_path: lp, mime_type: mime, ...szO } } : {};
    const qId = pickStr(evt, 'quoted_message_id', 'reply_to_id');
    const rTo = mk === 'reaction' ? nonEmpty(evt['reaction_target_id']) : undefined;
    const replies = [...new Set([rTo, qId].filter((v): v is string => Boolean(v)))];
    const isV2 = typeof evt['record_version'] === 'number' && evt['record_version'] >= 2;
    const unk: string[] = [];
    if (!isV2 && !FWD_KEYS.some((k) => evt[k] !== undefined)) unk.push('forwarded_from');
    if (!sender.quoted_author && (!isV2 || Boolean(qId))) unk.push('quoted_author');
    const noEdit = evt['message_kind'] === undefined && mt !== 'reaction' && !ed;
    if (!isV2 && noEdit) unk.push('edit_state');
    if (unmappedLid) unk.push('sender_phone_jid');
    const metadata: Record<string, unknown> = { sender_names: names };
    if (unk.length) metadata['unknown_facts'] = unk;
    if (mk === 'edit' && ed && ed !== rawId) metadata['edit_event_id'] = rawId;
    for (const k of PASS_META) if (evt[k] !== undefined && evt[k] !== '') metadata[k] = evt[k];
    for (const k of PASS_JID) if (nonEmpty(evt[k])) metadata[k] = normalizeJid(evt[k]);
    const url = nonEmpty(evt['preview_url']);
    const repO = replies.length ? { reply_to_external_ids: replies } : {};
    const urlO = url ? { canonical_url: url } : {};
    items.push({
      part: partId,
      external_id: mk === 'edit' && ed ? ed : rawId,
      conversation_external_id: chat,
      media_kind: mKind,
      message_kind: mk,
      sender,
      body_text: body,
      authored_at: at,
      saved_at: savedAt,
      status: del ? 'deleted' : 'live',
      metadata,
      ...repO,
      ...urlO,
      ...att,
    });
  }

  const toConv = (e: Acc): M.NormalizedConversation => {
    const allParts = [...e.p.values()];
    const capped = maxParticipants !== undefined && allParts.length > maxParticipants;
    return {
      ...e.c,
      ...(e.a.size > 0 ? { alias_external_ids: [...e.a].sort() } : {}),
      participants: capped ? allParts.slice(0, maxParticipants) : allParts,
      ...(capped ? { roster_complete: false } : {}),
    };
  };
  const conversations = [...convMap.values()].map(toConv);
  return { conversations, items, mediaPaths: [...mediaPaths], skipped, hasChatName };
}
