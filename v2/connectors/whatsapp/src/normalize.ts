import {
  FORWARDED_ORIGIN_UNKNOWN, LEVEL_SECRET, type ConversationKind, type IdentityKind,
  type IdentityNameSource, type MediaKind, type MessageKind, type NormalizedAttachmentRef,
  type NormalizedConversation, type NormalizedItem, type NormalizedSenderIdentity,
} from '@olympus/memory-core';

const JID_LIKE_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const MEDIA_KIND_MAP: Readonly<Record<string, MediaKind>> = {
  audio: 'audio', image: 'image', sticker: 'image', video: 'video',
  video_note: 'video', document: 'document',
};
const MIME_MAP: Readonly<Partial<Record<MediaKind, string>>> = {
  audio: 'audio/ogg', image: 'image/jpeg', video: 'video/mp4', text: 'text/plain',
};
const MESSAGE_KINDS = new Set<MessageKind>(['message', 'reaction', 'edit', 'system']);
// `quoted_text` is intentionally omitted: a quoted Secure message must not ride inside a reply.
const PASS_META_KEYS = [
  'record_version', 'sender_alt_source', 'chat_alt_source', 'quoted_author_alt_source',
  'forwarded_channel_jid', 'forwarded_channel_name', 'mentions', 'preview_title',
  'preview_description', 'media_type', 'media_duration_seconds', 'download_status', 'media_key',
  'media_direct_path', 'media_file_sha256', 'media_file_enc_sha256', 'media_key_timestamp',
  'edited_target_id', 'reaction_key', 'reaction_removed', 'reaction_target_id',
  'reaction_sender_timestamp_ms',
] as const;
const PASS_JID_KEYS = [
  'chat_alt_jid', 'quoted_author_jid', 'quoted_author_alt_jid', 'reaction_target_chat_jid',
] as const;
const FWD_KEYS = [
  'forwarded_from', 'forwarded', 'is_forwarded', 'forwarded_channel_name', 'forwarded_channel_jid',
] as const;

export type RawBridgeEvent = Readonly<Record<string, unknown>> & { id: string; chat_jid: string };
export const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
export const verbatimTitle = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v : undefined;
export const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function normalizeJid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at <= 0) return s;
  const srv = s.slice(at + 1);
  return `${s.slice(0, at).split(':')[0]!}@${srv === 'c.us' ? 's.whatsapp.net' : srv}`;
}

const isPhoneJid = (j: string): boolean => /^\d+@s\.whatsapp\.net$/.test(j);
const isLidJid = (j: string): boolean => /^\d+@lid$/.test(j);
const isGroupJid = (j: string): boolean => j.endsWith('@g.us');
const isChannelJid = (j: string): boolean => j.endsWith('@broadcast') || j.endsWith('@newsletter');
const isUserJid = (j: string): boolean => Boolean(j) && !isGroupJid(j) && !isChannelJid(j);
const phoneFromJid = (j: string): string | null =>
  isPhoneJid(j) ? `+${j.slice(0, j.indexOf('@'))}` : null;
const convKind = (j: string): ConversationKind =>
  isGroupJid(j) ? 'group' : isChannelJid(j) ? 'channel' : 'dm';
const unsavedLidLabel = (lid: string): string =>
  `Unsaved WhatsApp contact ·${/\d{1,4}$/.exec(lid.slice(0, lid.indexOf('@')))?.[0] ?? lid}`;
const cleanName = (raw: unknown): string | null =>
  nonEmpty(raw) && !JID_LIKE_RE.test(nonEmpty(raw)!) ? nonEmpty(raw)! : null;
const toPhoneJid = (raw: unknown): string => {
  const n = normalizeJid(raw);
  return isPhoneJid(n) ? n : /^\d+$/.test(n.replace(/^\+/, ''))
    ? `${n.replace(/^\+/, '')}@s.whatsapp.net` : '';
};
const sortedEntries = (entries: Iterable<[string, string]>): Record<string, string> =>
  Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)));

export class LidDirectory {
  private readonly peers = new Map<string, string>();
  private readonly dmConvIds = new Map<string, string>();
  constructor(lidMap?: unknown, dmIds?: unknown) {
    for (const [k, v] of Object.entries(asRecord(lidMap) ?? {})) {
      if (typeof v === 'string') this.learnPair(k, v);
    }
    for (const [k, v] of Object.entries(asRecord(dmIds) ?? {})) {
      const [nk, nv] = [normalizeJid(k), normalizeJid(v)];
      if (nk && nv) this.dmConvIds.set(nk, nv);
    }
  }
  learnPair(a: unknown, b: unknown): void {
    const [na, nb] = [normalizeJid(a), normalizeJid(b)];
    const [lid, other] = isLidJid(na) ? [na, nb] : isLidJid(nb) ? [nb, na] : ['', ''];
    const pn = lid ? toPhoneJid(other) : '';
    if (!lid || !pn) return;
    this.peers.set(lid, pn);
    this.peers.set(pn, lid);
  }
  learnFromEvent(evt: RawBridgeEvent): void {
    const sender = normalizeJid(evt['sender_jid']);
    const chat = normalizeJid(evt['chat_jid']);
    const refs = [evt['sender_alt_jid'], evt['sender_phone_jid'], evt['sender_lid']];
    for (const ref of refs) this.learnPair(sender, ref);
    if (isUserJid(chat)) this.learnPair(chat, evt['chat_alt_jid']);
    this.learnPair(evt['quoted_author_jid'], evt['quoted_author_alt_jid']);
    if (evt['from_me'] !== true && isUserJid(chat)) {
      this.learnPair(sender, chat);
      for (const ref of refs) this.learnPair(chat, ref);
    }
  }
  counterpartFor = (j: string): string | undefined => this.peers.get(j);
  exportMap = (): Record<string, string> =>
    sortedEntries([...this.peers].filter(([k]) => isLidJid(k)));
  exportDmConvIds = (): Record<string, string> => sortedEntries(this.dmConvIds);
  resolveDmConversationId(rawChat: string): string {
    if (!isUserJid(rawChat)) return rawChat;
    const peer = this.peers.get(rawChat);
    const prev = this.dmConvIds.get(rawChat) ?? (peer ? this.dmConvIds.get(peer) : undefined);
    const canon = prev ?? (isLidJid(rawChat) && peer ? peer : rawChat);
    this.dmConvIds.set(rawChat, canon);
    if (peer) this.dmConvIds.set(peer, canon);
    return canon;
  }
}

export function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  try {
    return raw ? (asRecord(JSON.parse(raw)) ?? {}) : {};
  } catch {
    return {};
  }
}

export function parseSpoolFileListing(bodyText: string): readonly string[] {
  const trimmed = bodyText.trim();
  if (!trimmed) return [];
  let entries: unknown[];
  try {
    const p = JSON.parse(trimmed) as unknown;
    const files = asRecord(p)?.['files'];
    entries = Array.isArray(p) ? p : Array.isArray(files) ? files : [];
  } catch {
    entries = trimmed.split('\n');
  }
  return entries
    .filter((e): e is string => typeof e === 'string')
    .map((e) => e.trim())
    .filter((n) => n.endsWith('.jsonl') && !/[\\/]|(?:\.\.)/.test(n))
    .sort((a, b) => a.localeCompare(b));
}

export const parseSpoolLines = (lines: readonly string[]): readonly RawBridgeEvent[] =>
  lines
    .map((raw) => parseJsonObject(raw.trim()))
    .filter((r): r is RawBridgeEvent => Boolean(nonEmpty(r['id']) && nonEmpty(r['chat_jid'])));

function buildSenderFact(
  evt: RawBridgeEvent, lids: LidDirectory, selfJid: string, selfLid: string, redact: boolean,
) {
  const isFromMe = evt['from_me'] === true;
  const [rawSender, chatJid] = [normalizeJid(evt['sender_jid']), normalizeJid(evt['chat_jid'])];
  const eff = isUserJid(rawSender)
    ? rawSender : isFromMe ? (selfJid || selfLid) : isUserJid(chatJid) ? chatJid : '';
  const [alt, altSrc] = [normalizeJid(evt['sender_alt_jid']), nonEmpty(evt['sender_alt_source'])];
  const altReason = altSrc ? `whatsapp_alt_${altSrc}` : 'whatsapp_lid_map';
  const initPn = isPhoneJid(eff)
    ? eff : isPhoneJid(alt) ? alt : toPhoneJid(evt['sender_phone_jid']);
  const rawLid = isLidJid(eff) ? eff : isLidJid(alt) ? alt : normalizeJid(evt['sender_lid']);
  const initLid = isLidJid(rawLid) ? rawLid : '';
  const phoneJid = initPn || lids.counterpartFor(initLid)
    || (isFromMe && isPhoneJid(selfJid) ? selfJid : '');
  const lidJid = initLid || lids.counterpartFor(phoneJid)
    || (isFromMe && isLidJid(selfLid) ? selfLid : '');
  const [contact, profile] = [cleanName(evt['sender_contact_name']), cleanName(evt['sender_name'])];
  const phone = phoneFromJid(phoneJid);
  const raw = phone ?? (lidJid ? unsavedLidLabel(lidJid) : eff || 'WhatsApp System');
  const bestName = contact ?? profile ?? raw;
  const bestSrc: IdentityNameSource = contact ? 'contact' : profile ? 'profile' : 'raw';
  const distinctProf = profile && profile !== bestName ? profile : null;
  const pnReason = isPhoneJid(eff)
    ? 'whatsapp_phone_jid' : isPhoneJid(alt) ? altReason : 'whatsapp_lid_map';
  const lidReason = isLidJid(eff)
    ? 'whatsapp_lid' : isLidJid(alt) ? altReason : 'whatsapp_lid_map';
  const identities: NormalizedSenderIdentity[] = [];
  let profUsed = bestSrc === 'profile';
  const pushId = (kind: IdentityKind, value: string, allowProf: boolean, reason: string) => {
    const useProf = allowProf && Boolean(distinctProf) && !profUsed;
    if (useProf) profUsed = true;
    identities.push({
      kind, value_norm: value, display_name: useProf ? distinctProf! : bestName,
      name_source: useProf ? 'profile' : bestSrc, link_reason: reason,
    });
  };
  if (phone) pushId('phone', phone, false, pnReason);
  if (lidJid) pushId('whatsapp_lid', lidJid, Boolean(phone), lidReason);
  if (phoneJid) pushId('provider_id', phoneJid, true, pnReason);
  if (identities.length === 0) {
    const sys = !eff;
    identities.push({
      kind: 'provider_id', value_norm: sys ? 'system@whatsapp' : eff,
      display_name: sys ? 'WhatsApp System' : bestName, name_source: sys ? 'raw' : bestSrc,
      ...(sys ? { is_shared: true } : {}), link_reason: sys ? 'whatsapp_system' : 'whatsapp_jid',
    });
  }
  const fwdDirect = nonEmpty(evt['forwarded_from'])
    ?? nonEmpty(evt['forwarded_channel_name']) ?? nonEmpty(evt['forwarded_channel_jid']);
  const fwdFlag = evt['forwarded'] === true || evt['is_forwarded'] === true;
  const fwd = fwdDirect ?? (fwdFlag ? FORWARDED_ORIGIN_UNKNOWN : undefined);
  const qJid = normalizeJid(evt['quoted_author_jid']);
  const qAlt = qJid
    ? (normalizeJid(evt['quoted_author_alt_jid']) || lids.counterpartFor(qJid) || '') : '';
  const quoted = nonEmpty(evt['quoted_author'])
    ?? (qJid ? (phoneFromJid(qJid) ?? phoneFromJid(qAlt) ?? qJid) : undefined);
  return {
    sender: {
      identities, is_from_me: isFromMe,
      ...(!redact && fwd ? { forwarded_from: fwd } : {}),
      ...(!redact && quoted ? { quoted_author: quoted } : {}),
    },
    names: { ...(contact ? { contact } : {}), ...(profile ? { profile } : {}), raw },
    unmappedLid: Boolean(lidJid && !phoneJid),
  };
}

const parseTimestamp = (ts: unknown): number | null => {
  const ms = typeof ts === 'number'
    ? ts : (typeof ts === 'string' && ts.trim() ? Date.parse(ts) : NaN);
  return Number.isFinite(ms) ? ms : null;
};

export function normalizeBridgeEvents(
  events: readonly RawBridgeEvent[],
  opts: {
    partId: string; lids: LidDirectory; groupNames: Map<string, string>;
    selfJid: string; selfLid: string; nowMs: () => number;
  },
): { conversations: readonly NormalizedConversation[]; items: readonly NormalizedItem[] } {
  for (const evt of events) {
    opts.lids.learnFromEvent(evt);
    const [chat, title] = [normalizeJid(evt.chat_jid), verbatimTitle(evt['chat_name'])];
    if (chat && title !== undefined) opts.groupNames.set(chat, title);
  }
  type Acc = {
    kind: ConversationKind; title: string; lastItemAt: number | null;
    participants: Map<string, NormalizedSenderIdentity>;
  };
  const convMap = new Map<string, Acc>();
  const items: NormalizedItem[] = [];
  for (const evt of events) {
    const rawChat = normalizeJid(evt.chat_jid);
    const chatJid = opts.lids.resolveDmConversationId(rawChat);
    const peer = opts.lids.counterpartFor(rawChat) ?? opts.lids.counterpartFor(chatJid);
    const rawTitle = verbatimTitle(evt['chat_name']);
    if (chatJid && rawTitle !== undefined) opts.groupNames.set(chatJid, rawTitle);
    const isSecret = evt['secret_redacted'] === true;
    const { sender, names, unmappedLid } = buildSenderFact(
      evt, opts.lids, opts.selfJid, opts.selfLid, isSecret,
    );
    const authoredAt = parseTimestamp(evt['timestamp']);
    const editedTarget = nonEmpty(evt['edited_target_id']);
    const mediaType = typeof evt['media_type'] === 'string' ? evt['media_type'] : '';
    const messageKind: MessageKind = MESSAGE_KINDS.has(evt['message_kind'] as MessageKind)
      ? (evt['message_kind'] as MessageKind)
      : mediaType === 'reaction' ? 'reaction' : editedTarget ? 'edit' : 'message';
    const mediaKind: MediaKind =
      isSecret || messageKind === 'reaction' ? 'text' : (MEDIA_KIND_MAP[mediaType] ?? 'text');
    const isDeleted = !isSecret && (
      evt['deleted'] === true || evt['revoked'] === true || evt['status'] === 'deleted'
      || (messageKind === 'reaction' && evt['reaction_removed'] === true)
    );
    const rawEventId = evt.id.trim();
    const externalId = messageKind === 'edit' && editedTarget ? editedTarget : rawEventId;
    const knownTitle = opts.groupNames.get(chatJid) ?? opts.groupNames.get(rawChat)
      ?? (peer ? opts.groupNames.get(peer) : undefined) ?? rawTitle ?? '';
    const dmPeer = !sender.is_from_me && !isGroupJid(chatJid)
      ? (names.contact ?? names.profile ?? names.raw) : '';
    const fallback = phoneFromJid(chatJid) ?? (peer ? phoneFromJid(peer) : null)
      ?? (isLidJid(chatJid) ? unsavedLidLabel(chatJid) : chatJid);
    const conv = convMap.get(chatJid) ?? {
      kind: convKind(chatJid), title: knownTitle || dmPeer || fallback,
      lastItemAt: authoredAt, participants: new Map(),
    };
    convMap.set(chatJid, conv);
    if (knownTitle) conv.title = knownTitle;
    if (authoredAt !== null && (conv.lastItemAt === null || authoredAt > conv.lastItemAt)) {
      conv.lastItemAt = authoredAt;
    }
    const primary = sender.identities[0];
    if (primary && !primary.is_shared) {
      conv.participants.set(`${primary.kind}:${primary.value_norm}`, primary);
    }
    const base: NormalizedItem = {
      part: opts.partId, external_id: externalId, conversation_external_id: chatJid,
      media_kind: mediaKind, message_kind: messageKind, sender, body_text: null,
      authored_at: authoredAt, saved_at: opts.nowMs(), status: isDeleted ? 'deleted' : 'live',
    };
    if (isSecret) {
      items.push({
        ...base,
        metadata: {
          secret_redacted: true, tier_floor: LEVEL_SECRET,
          tier_floor_basis: 'capture:secret_redacted',
        },
      });
      continue;
    }
    const text = typeof evt['text'] === 'string' ? evt['text'] : '';
    const bodyText = isDeleted ? null
      : messageKind === 'reaction' ? (nonEmpty(evt['reaction_key']) ?? null)
      : mediaKind === 'audio' ? (nonEmpty(text) ? text : null)
      : text.length > 0 ? text : null;
    const localPath = nonEmpty(evt['media_path']);
    const size = evt['media_size_bytes'];
    const attachmentRef: NormalizedAttachmentRef | undefined = !isDeleted && localPath ? {
      local_path: localPath,
      mime_type: nonEmpty(evt['media_mime']) ?? MIME_MAP[mediaKind] ?? 'application/octet-stream',
      ...(typeof size === 'number' && size > 0 ? { size_bytes: size } : {}),
    } : undefined;
    const quotedId = nonEmpty(evt['quoted_message_id']) ?? nonEmpty(evt['reply_to_id']);
    const reactTo = messageKind === 'reaction' ? nonEmpty(evt['reaction_target_id']) : undefined;
    const replyTargets = [...new Set([reactTo, quotedId].filter((v): v is string => Boolean(v)))];
    const isV2 = typeof evt['record_version'] === 'number' && evt['record_version'] >= 2;
    const hasFwd = FWD_KEYS.some((k) => evt[k] !== undefined);
    const hasEdit =
      evt['message_kind'] !== undefined || mediaType === 'reaction' || Boolean(editedTarget);
    const unknownFacts = [
      !isV2 && !hasFwd ? 'forwarded_from' : '',
      isV2 ? (quotedId && !sender.quoted_author ? 'quoted_author' : '')
        : (!sender.quoted_author ? 'quoted_author' : ''),
      !isV2 && !hasEdit ? 'edit_state' : '', unmappedLid ? 'sender_phone_jid' : '',
    ].filter(Boolean);
    const metadata: Record<string, unknown> = {
      sender_names: names,
      ...(unknownFacts.length > 0 ? { unknown_facts: unknownFacts } : {}),
      ...(messageKind === 'edit' && editedTarget && editedTarget !== rawEventId
        ? { edit_event_id: rawEventId } : {}),
    };
    for (const k of PASS_META_KEYS) if (evt[k] !== undefined && evt[k] !== '') metadata[k] = evt[k];
    for (const k of PASS_JID_KEYS) if (nonEmpty(evt[k])) metadata[k] = normalizeJid(evt[k]);
    const url = nonEmpty(evt['preview_url']);
    items.push({
      ...base, body_text: bodyText, metadata,
      ...(replyTargets.length > 0 ? { reply_to_external_ids: replyTargets } : {}),
      ...(url ? { canonical_url: url } : {}),
      ...(attachmentRef ? { attachment_ref: attachmentRef } : {}),
    });
  }
  return {
    conversations: [...convMap.entries()].map(([external_id, c]) => ({
      external_id, kind: c.kind, title: c.title, last_item_at: c.lastItemAt,
      participants: [...c.participants.values()],
    })),
    items,
  };
}
