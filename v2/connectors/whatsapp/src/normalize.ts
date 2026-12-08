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
const PASS_META_KEYS = [
  'quoted_text', 'mentions', 'preview_title', 'preview_description', 'media_type',
  'media_duration_seconds', 'download_status', 'media_key', 'media_direct_path',
  'media_file_sha256', 'media_file_enc_sha256', 'media_key_timestamp', 'edited_target_id',
  'reaction_key', 'reaction_removed', 'reaction_target_id', 'reaction_sender_timestamp_ms',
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
const cleanName = (raw: unknown): string | null => {
  const s = nonEmpty(raw);
  return s && !JID_LIKE_RE.test(s) ? s : null;
};
const toPhoneJid = (raw: unknown): string => {
  const norm = normalizeJid(raw);
  if (isPhoneJid(norm)) return norm;
  const digits = norm.replace(/^\+/, '');
  return /^\d+$/.test(digits) ? `${digits}@s.whatsapp.net` : '';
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
      const nk = normalizeJid(k);
      const nv = normalizeJid(v);
      if (nk && nv) this.dmConvIds.set(nk, nv);
    }
  }
  learnPair(a: unknown, b: unknown): void {
    const na = normalizeJid(a);
    const nb = normalizeJid(b);
    const [lid, other] = isLidJid(na) ? [na, nb] : isLidJid(nb) ? [nb, na] : ['', ''];
    const pn = lid ? toPhoneJid(other) : '';
    if (!lid || !pn) return;
    this.peers.set(lid, pn);
    this.peers.set(pn, lid);
  }
  learnFromEvent(evt: RawBridgeEvent): void {
    const sender = normalizeJid(evt['sender_jid']);
    const chat = normalizeJid(evt['chat_jid']);
    const refs = [evt['sender_phone_jid'], evt['sender_alt_jid'], evt['sender_lid']];
    for (const ref of refs) this.learnPair(sender, ref);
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

export function parseSpoolLines(lines: readonly string[]): readonly RawBridgeEvent[] {
  const events: RawBridgeEvent[] = [];
  for (const rawLine of lines) {
    const rec = parseJsonObject(rawLine.trim());
    if (nonEmpty(rec['id']) && nonEmpty(rec['chat_jid'])) events.push(rec as RawBridgeEvent);
  }
  return events;
}

function buildSenderFact(
  evt: RawBridgeEvent, lids: LidDirectory, selfJid: string, selfLid: string, redact: boolean,
) {
  const isFromMe = evt['from_me'] === true;
  const chatJid = normalizeJid(evt['chat_jid']);
  const rawSender = normalizeJid(evt['sender_jid']);
  const effective = isUserJid(rawSender)
    ? rawSender
    : isFromMe ? (selfJid || selfLid) : isUserJid(chatJid) ? chatJid : '';
  const rawPhone = isPhoneJid(effective) ? effective : toPhoneJid(evt['sender_phone_jid']);
  const rawLid = isLidJid(effective) ? effective : normalizeJid(evt['sender_lid']);
  const initLid = isLidJid(rawLid) ? rawLid : '';
  const selfP = isFromMe && isPhoneJid(selfJid) ? selfJid : '';
  const selfL = isFromMe && isLidJid(selfLid) ? selfLid : '';
  const phoneJid = rawPhone || lids.counterpartFor(initLid) || selfP;
  const lidJid = initLid || lids.counterpartFor(phoneJid) || selfL;

  const contact = cleanName(evt['sender_contact_name']);
  const profile = cleanName(evt['sender_name']);
  const phone = phoneFromJid(phoneJid);
  const raw = phone ?? (lidJid ? unsavedLidLabel(lidJid) : effective || 'WhatsApp System');
  const bestName = contact ?? profile ?? raw;
  const bestSrc: IdentityNameSource = contact ? 'contact' : profile ? 'profile' : 'raw';
  const distinctProfile = profile && profile !== bestName ? profile : null;
  const phoneReason = isLidJid(effective) ? 'whatsapp_lid_map' : 'whatsapp_phone_jid';

  const identities: NormalizedSenderIdentity[] = [];
  let profileUsed = bestSrc === 'profile';
  const pushId = (kind: IdentityKind, value: string, allowProf: boolean, reason: string) => {
    const useProf = allowProf && Boolean(distinctProfile) && !profileUsed;
    if (useProf) profileUsed = true;
    identities.push({
      kind, value_norm: value, display_name: useProf ? distinctProfile! : bestName,
      name_source: useProf ? 'profile' : bestSrc, link_reason: reason,
    });
  };
  if (phone) pushId('phone', phone, false, phoneReason);
  if (lidJid) {
    pushId('whatsapp_lid', lidJid, Boolean(phone), phone ? 'whatsapp_lid_map' : 'whatsapp_lid');
  }
  if (phoneJid) pushId('provider_id', phoneJid, true, phoneReason);
  if (identities.length === 0) {
    const sys = !effective;
    identities.push({
      kind: 'provider_id', value_norm: sys ? 'system@whatsapp' : effective,
      display_name: sys ? 'WhatsApp System' : bestName, name_source: sys ? 'raw' : bestSrc,
      ...(sys ? { is_shared: true } : {}), link_reason: sys ? 'whatsapp_system' : 'whatsapp_jid',
    });
  }
  const hasFwd = evt['forwarded'] === true || evt['is_forwarded'] === true;
  const fwd = nonEmpty(evt['forwarded_from']) ?? (hasFwd ? FORWARDED_ORIGIN_UNKNOWN : undefined);
  const quoted = nonEmpty(evt['quoted_author']);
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

function parseTimestamp(ts: unknown): number | null {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : null;
  const ms = typeof ts === 'string' && ts.trim() ? Date.parse(ts) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeBridgeEvents(
  events: readonly RawBridgeEvent[],
  opts: {
    partId: string; lids: LidDirectory; groupNames: Map<string, string>;
    selfJid: string; selfLid: string; nowMs: () => number;
  },
): { conversations: readonly NormalizedConversation[]; items: readonly NormalizedItem[] } {
  for (const evt of events) {
    opts.lids.learnFromEvent(evt);
    const chat = normalizeJid(evt.chat_jid);
    const title = verbatimTitle(evt['chat_name']);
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
      evt['deleted'] === true || evt['revoked'] === true || evt['status'] === 'deleted' ||
      (messageKind === 'reaction' && evt['reaction_removed'] === true)
    );
    const rawEventId = evt.id.trim();
    const externalId = messageKind === 'edit' && editedTarget ? editedTarget : rawEventId;
    const knownTitle = opts.groupNames.get(chatJid) ?? opts.groupNames.get(rawChat) ??
      (peer ? opts.groupNames.get(peer) : undefined) ?? rawTitle ?? '';
    const dmPeer = !sender.is_from_me && !isGroupJid(chatJid)
      ? (names.contact ?? names.profile ?? names.raw) : '';
    const fallback = phoneFromJid(chatJid) ?? (peer ? phoneFromJid(peer) : null) ??
      (isLidJid(chatJid) ? unsavedLidLabel(chatJid) : chatJid);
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
    const defMime = MIME_MAP[mediaKind] ?? 'application/octet-stream';
    const attachmentRef: NormalizedAttachmentRef | undefined = !isDeleted && localPath
      ? {
          local_path: localPath, mime_type: nonEmpty(evt['media_mime']) ?? defMime,
          ...(typeof size === 'number' && size > 0 ? { size_bytes: size } : {}),
        }
      : undefined;
    const reactTo = messageKind === 'reaction' ? nonEmpty(evt['reaction_target_id']) : undefined;
    const rawTargets = [reactTo, nonEmpty(evt['reply_to_id'])];
    const replyTargets = [...new Set(rawTargets.filter((v): v is string => Boolean(v)))];
    const fwdVals = [evt['forwarded_from'], evt['forwarded'], evt['is_forwarded']];
    const noEdit = evt['message_kind'] === undefined && mediaType !== 'reaction' && !editedTarget;
    const unknownFacts = [
      fwdVals.every((v) => v === undefined) ? 'forwarded_from' : '',
      evt['quoted_author'] === undefined ? 'quoted_author' : '',
      noEdit ? 'edit_state' : '', unmappedLid ? 'sender_phone_jid' : '',
    ].filter(Boolean);
    const metadata: Record<string, unknown> = {
      sender_names: names,
      ...(unknownFacts.length > 0 ? { unknown_facts: unknownFacts } : {}),
      ...(messageKind === 'edit' && editedTarget && editedTarget !== rawEventId
        ? { edit_event_id: rawEventId } : {}),
    };
    for (const key of PASS_META_KEYS) {
      if (evt[key] !== undefined && evt[key] !== '') metadata[key] = evt[key];
    }
    if (nonEmpty(evt['reaction_target_chat_jid'])) {
      metadata['reaction_target_chat_jid'] = normalizeJid(evt['reaction_target_chat_jid']);
    }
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
