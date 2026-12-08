import { FORWARDED_ORIGIN_UNKNOWN } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';

const JID_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const MSG_KINDS = new Set(['message', 'reaction', 'edit', 'system']);
// `quoted_text` is omitted: a quoted Secure message must not ride inside a reply.
const PASS_META = (
  'record_version sender_alt_source chat_alt_source quoted_author_alt_source ' +
  'forwarded_channel_jid forwarded_channel_name mentions preview_title preview_description ' +
  'media_type media_duration_seconds download_status media_key media_direct_path ' +
  'media_file_sha256 media_file_enc_sha256 media_key_timestamp edited_target_id ' +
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
  const srv = at > 0 ? s.slice(at + 1) : '';
  return at <= 0
    ? s
    : `${s.slice(0, at).split(':')[0]!}@${srv === 'c.us' ? 's.whatsapp.net' : srv}`;
}
const isPn = (j: string) => /^\d+@s\.whatsapp\.net$/.test(j);
const isLid = (j: string) => /^\d+@lid$/.test(j);
const isGrp = (j: string) => j.endsWith('@g.us');
const isChan = (j: string) => j.endsWith('@broadcast') || j.endsWith('@newsletter');
const isUser = (j: string) => Boolean(j) && !isGrp(j) && !isChan(j);
const phoneOf = (j: string) => (isPn(j) ? `+${j.slice(0, j.indexOf('@'))}` : null);
const unsavedLid = (lid: string) =>
  `Unsaved WhatsApp contact ·${/\d{1,4}$/.exec(lid.slice(0, lid.indexOf('@')))?.[0] ?? lid}`;
const toPn = (raw: unknown) => {
  const n = normalizeJid(raw);
  return isPn(n) ? n : /^\+?\d+$/.test(n) ? `${n.replace(/^\+/, '')}@s.whatsapp.net` : '';
};
const sortObj = (es: Iterable<[string, string]>) =>
  Object.fromEntries([...es].sort(([a], [b]) => a.localeCompare(b)));

export class LidDirectory {
  private readonly peers = new Map<string, string>();
  private readonly dmIds = new Map<string, string>();
  private readonly displaced = new Set<string>();
  constructor(lidMap?: unknown, dmIds?: unknown) {
    for (const [k, v] of Object.entries(asRecord(lidMap) ?? {}))
      if (typeof v === 'string') this.learnPair(k, v);
    for (const [k, v] of Object.entries(asRecord(dmIds) ?? {})) {
      const [nk, nv] = [normalizeJid(k), normalizeJid(v)];
      if (nk && nv) this.dmIds.set(nk, nv);
    }
  }
  learnPair(a: unknown, b: unknown): void {
    const [na, nb] = [normalizeJid(a), normalizeJid(b)];
    const [lid, other] = isLid(na) ? [na, nb] : isLid(nb) ? [nb, na] : ['', ''];
    const pn = lid ? toPn(other) : '';
    if (!lid || !pn) return;
    this.peers.set(lid, pn);
    this.peers.set(pn, lid);
    const [pLid, pPn] = [this.dmIds.get(lid), this.dmIds.get(pn)];
    if (pLid && pPn && pLid !== pPn) {
      for (const [k, v] of this.dmIds) {
        if (v !== pLid && v !== pPn) continue;
        if (v !== pn) this.displaced.add(k);
        this.dmIds.set(k, pn);
      }
    }
  }
  learnFromEvent(evt: RawBridgeEvent): void {
    const [s, c] = [normalizeJid(evt['sender_jid']), normalizeJid(evt['chat_jid'])];
    const refs = [evt['sender_alt_jid'], evt['sender_phone_jid'], evt['sender_lid']];
    for (const r of refs) this.learnPair(s, r);
    if (isUser(c)) this.learnPair(c, evt['chat_alt_jid']);
    this.learnPair(evt['quoted_author_jid'], evt['quoted_author_alt_jid']);
    if (evt['from_me'] !== true && isUser(c)) {
      this.learnPair(s, c);
      for (const r of refs) this.learnPair(c, r);
    }
  }
  counterpartFor = (j: string) => this.peers.get(j);
  exportMap = () => sortObj([...this.peers].filter(([k]) => isLid(k)));
  exportDmConvIds = () => sortObj(this.dmIds);
  consumeDisplaced() {
    const out = new Set(this.displaced);
    this.displaced.clear();
    return out;
  }
  resolveDmConversationId(raw: string): string {
    if (!isUser(raw)) return raw;
    const peer = this.peers.get(raw);
    const prev = this.dmIds.get(raw) ?? (peer ? this.dmIds.get(peer) : undefined);
    const canon = prev ?? (isLid(raw) && peer ? peer : raw);
    this.dmIds.set(raw, canon);
    if (peer) this.dmIds.set(peer, canon);
    return canon;
  }
}

export const parseJsonObject = (raw: string | undefined): Record<string, unknown> => {
  try {
    return raw ? (asRecord(JSON.parse(raw)) ?? {}) : {};
  } catch {
    return {};
  }
};
export const parseSpoolFileListing = (bodyText: string): readonly string[] => {
  try {
    const p = JSON.parse(bodyText) as unknown;
    if (!Array.isArray(p)) return [];
    const names = p.filter((e): e is string => typeof e === 'string').map((e) => e.trim());
    return names.filter((n) => n.endsWith('.jsonl') && !/[\\/]|(?:\.\.)/.test(n)).sort();
  } catch {
    return [];
  }
};
export const parseSpoolLines = (lines: readonly string[]): readonly RawBridgeEvent[] =>
  lines
    .map((r) => parseJsonObject(r.trim()))
    .filter((r): r is RawBridgeEvent => Boolean(nonEmpty(r['id']) && nonEmpty(r['chat_jid'])));

function buildSender(evt: RawBridgeEvent, lids: LidDirectory, selfJid: string, selfLid: string) {
  const fromMe = evt['from_me'] === true;
  const [rawS, chat] = [normalizeJid(evt['sender_jid']), normalizeJid(evt['chat_jid'])];
  const eff = isUser(rawS) ? rawS : fromMe ? selfJid || selfLid : isUser(chat) ? chat : '';
  const alt = normalizeJid(evt['sender_alt_jid']);
  const aSrc = nonEmpty(evt['sender_alt_source']);
  const altR = aSrc ? `whatsapp_alt_${aSrc}` : 'whatsapp_lid_map';
  const iPn = [eff, alt].find(isPn) || toPn(evt['sender_phone_jid']);
  const iLid = [eff, alt, normalizeJid(evt['sender_lid'])].find(isLid) ?? '';
  const pnJ = iPn || lids.counterpartFor(iLid) || (fromMe && isPn(selfJid) ? selfJid : '');
  const lidJ = iLid || lids.counterpartFor(pnJ) || (fromMe && isLid(selfLid) ? selfLid : '');
  const clean = (v: unknown) => (nonEmpty(v) && !JID_RE.test(nonEmpty(v)!) ? nonEmpty(v)! : null);
  const [contact, profile] = [clean(evt['sender_contact_name']), clean(evt['sender_name'])];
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
  const fbId = eff || 'system@whatsapp';
  if (!ids.length) add('provider_id', fbId, false, eff ? 'whatsapp_jid' : 'whatsapp_system', !eff);
  const fwdFlag = evt['forwarded'] === true || evt['is_forwarded'] === true;
  const fwd = pickStr(evt, ...FWD_SRC) ?? (fwdFlag ? FORWARDED_ORIGIN_UNKNOWN : undefined);
  const qJ = normalizeJid(evt['quoted_author_jid']);
  const qA = qJ ? normalizeJid(evt['quoted_author_alt_jid']) || lids.counterpartFor(qJ) || '' : '';
  const qa =
    nonEmpty(evt['quoted_author']) ?? (qJ ? (phoneOf(qJ) ?? phoneOf(qA) ?? qJ) : undefined);
  const opt = { ...(fwd && { forwarded_from: fwd }), ...(qa && { quoted_author: qa }) };
  const sender = { identities: ids, is_from_me: fromMe, ...opt };
  const names = { ...(contact && { contact }), ...(profile && { profile }), raw };
  return { sender, names, unmappedLid: Boolean(lidJ && !pnJ) };
}

export type NormCtx = {
  partId: string;
  gn: Map<string, string>;
  selfJid: string;
  selfLid: string;
  nowMs: () => number;
};
export function normalizeEvents(events: readonly RawBridgeEvent[], lids: LidDirectory, c: NormCtx) {
  for (const e of events) {
    if (e['secret_redacted'] === true) continue;
    lids.learnFromEvent(e);
    const t = verbatimTitle(e['chat_name']);
    if (t !== undefined) c.gn.set(normalizeJid(e.chat_jid), t);
  }
  type Acc = { c: M.NormalizedConversation; p: Map<string, M.NormalizedSenderIdentity> };
  const convMap = new Map<string, Acc>();
  const items: M.NormalizedItem[] = [];
  let skippedRedacted = 0;
  for (const evt of events) {
    if (evt['secret_redacted'] === true) {
      skippedRedacted += 1;
      continue;
    }
    const rawChat = normalizeJid(evt.chat_jid);
    const chat = lids.resolveDmConversationId(rawChat);
    const peer = lids.counterpartFor(rawChat) ?? lids.counterpartFor(chat);
    const rawT = verbatimTitle(evt['chat_name']);
    if (chat && rawT !== undefined) c.gn.set(chat, rawT);
    const { sender, names, unmappedLid } = buildSender(evt, lids, c.selfJid, c.selfLid);
    const ts = evt['timestamp'];
    const ms = typeof ts === 'number' ? ts : typeof ts === 'string' ? Date.parse(ts) : NaN;
    const at = Number.isFinite(ms) ? ms : null;
    const ed = nonEmpty(evt['edited_target_id']);
    const mt = typeof evt['media_type'] === 'string' ? evt['media_type'] : '';
    const mk0 = String(evt['message_kind']);
    const mkDef = mt === 'reaction' ? 'reaction' : ed ? 'edit' : 'message';
    const mk = (MSG_KINDS.has(mk0) ? mk0 : mkDef) as M.MessageKind;
    const isM = /^(audio|image|video|document)$/.test(mt);
    const mKind = (
      mk === 'reaction' ? 'text' : (MEDIA_ALT[mt] ?? (isM ? mt : 'text'))
    ) as M.MediaKind;
    const rm = mk === 'reaction' && evt['reaction_removed'] === true;
    const del =
      evt['deleted'] === true || evt['revoked'] === true || evt['status'] === 'deleted' || rm;
    const rawId = evt.id.trim();
    const known = c.gn.get(chat) ?? c.gn.get(rawChat) ?? (peer && c.gn.get(peer)) ?? rawT ?? '';
    const dmP =
      sender.is_from_me || isGrp(chat) ? '' : (names.contact ?? names.profile ?? names.raw);
    const fb = phoneOf(chat) ?? (peer && phoneOf(peer)) ?? (isLid(chat) ? unsavedLid(chat) : chat);
    const kind: M.ConversationKind = isGrp(chat) ? 'group' : isChan(chat) ? 'channel' : 'dm';
    let entry = convMap.get(chat);
    if (!entry) {
      const c0 = { external_id: chat, kind, title: known || dmP || fb, last_item_at: at };
      convMap.set(chat, (entry = { c: c0, p: new Map() }));
    }
    const prevAt = entry.c.last_item_at;
    const last = at !== null && (prevAt == null || at > prevAt) ? at : prevAt;
    entry.c = { ...entry.c, title: known || entry.c.title, last_item_at: last };
    const p0 = sender.identities[0];
    if (p0 && !p0.is_shared) entry.p.set(`${p0.kind}:${p0.value_norm}`, p0);
    const txt = typeof evt['text'] === 'string' ? evt['text'] : '';
    const rawBody = mKind === 'audio' ? (nonEmpty(txt) ?? null) : txt || null;
    const body = del ? null : mk === 'reaction' ? (nonEmpty(evt['reaction_key']) ?? null) : rawBody;
    const lp = nonEmpty(evt['media_path']);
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
      part: c.partId,
      external_id: mk === 'edit' && ed ? ed : rawId,
      conversation_external_id: chat,
      media_kind: mKind,
      message_kind: mk,
      sender,
      body_text: body,
      authored_at: at,
      saved_at: c.nowMs(),
      status: del ? 'deleted' : 'live',
      metadata,
      ...repO,
      ...urlO,
      ...att,
    });
  }
  const toConv = (e: Acc) => ({ ...e.c, participants: [...e.p.values()] });
  return { conversations: [...convMap.values()].map(toConv), items, skippedRedacted };
}
