import type { ItemStatus, MediaKind, MessageKind, NormalizedAttachmentRef, NormalizedConversation, NormalizedItem, NormalizedSenderIdentity } from '@olympus/memory-core';
import { LidDirectory, buildSenderFact, conversationKindForJid, isChannelJid, isGroupJid, isLidJid, nonEmpty, normalizeJid, phoneFromJid, unsavedLidLabel, type SenderEventFields } from './jids.ts';

export interface RawWhatsAppBridgeEvent extends SenderEventFields {
  readonly id: string; readonly chat_jid: string; readonly chat_name?: string;
  readonly timestamp?: string | number; readonly text?: string;
  readonly message_kind?: string; readonly edited_target_id?: string;
  readonly reply_to_id?: string; readonly quoted_text?: string;
  readonly mentions?: Readonly<Record<string, string>>;
  readonly preview_title?: string; readonly preview_description?: string; readonly preview_url?: string;
  readonly media_type?: string; readonly media_path?: string; readonly media_mime?: string;
  readonly media_duration_seconds?: number; readonly media_size_bytes?: number; readonly download_status?: string;
  readonly media_key?: string; readonly media_direct_path?: string;
  readonly media_file_sha256?: string; readonly media_file_enc_sha256?: string; readonly media_key_timestamp?: number;
  readonly secret_redacted?: boolean; readonly deleted?: boolean; readonly revoked?: boolean; readonly status?: string;
  readonly reaction_target_id?: string; readonly reaction_target_chat_jid?: string;
  readonly reaction_key?: string; readonly reaction_removed?: boolean; readonly reaction_sender_timestamp_ms?: number;
}

export interface ParsedSpoolPage {
  readonly events: readonly RawWhatsAppBridgeEvent[];
  readonly nextCursor?: string; readonly done: boolean;
  readonly lidMap?: Readonly<Record<string, string>>; readonly groupNames?: Readonly<Record<string, string>>;
  readonly selfJid?: string; readonly selfLid?: string; readonly malformedCount: number;
}

const MEDIA_KIND_MAP: Readonly<Record<string, MediaKind>> = { audio: 'audio', image: 'image', sticker: 'image', video: 'video', video_note: 'video', document: 'document' };
const DEFAULT_MIME_MAP: Readonly<Record<MediaKind, string>> = { audio: 'audio/ogg', image: 'image/jpeg', video: 'video/mp4', document: 'application/octet-stream', text: 'text/plain', bookmark: 'text/plain', email: 'message/rfc822' };
const MESSAGE_KINDS = new Set<MessageKind>(['message', 'reaction', 'edit', 'system']);
const PASS_META_KEYS: readonly (keyof RawWhatsAppBridgeEvent)[] = [
  'quoted_text', 'mentions', 'preview_title', 'preview_description', 'media_type', 'media_duration_seconds',
  'download_status', 'media_key', 'media_direct_path', 'media_file_sha256', 'media_file_enc_sha256',
  'media_key_timestamp', 'edited_target_id', 'reaction_key', 'reaction_removed', 'reaction_target_id',
  'reaction_sender_timestamp_ms', 'secret_redacted',
];

function isBridgeEvent(v: unknown): v is RawWhatsAppBridgeEvent {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return Boolean(nonEmpty(r['id']) && nonEmpty(r['chat_jid']));
}

export function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const p = JSON.parse(raw) as unknown;
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch { return {}; }
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  const obj = typeof raw === 'string' ? parseJsonObject(raw) : raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseSpoolPayload(bodyText: string, headers: Readonly<Record<string, string>> = {}): ParsedSpoolPage {
  const hdr: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) hdr[k.toLowerCase()] = v;
  const base = {
    nextCursor: hdr['x-wa-next-cursor'], done: hdr['x-wa-done'] !== 'false',
    lidMap: parseStringRecord(hdr['x-wa-lid-map']), groupNames: parseStringRecord(hdr['x-wa-group-names']),
    selfJid: hdr['x-wa-self-jid'], selfLid: hdr['x-wa-self-lid'],
  };
  const trimmed = bodyText.trim();
  if (!trimmed) return { ...base, events: [], malformedCount: 0 };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    const rawList = Array.isArray(parsed) ? parsed : obj && Array.isArray(obj['events']) ? obj['events'] : isBridgeEvent(parsed) ? [parsed] : null;
    if (rawList) {
      const events = rawList.filter(isBridgeEvent);
      return {
        events, malformedCount: rawList.length - events.length,
        nextCursor: nonEmpty(obj?.['next_cursor']) ?? base.nextCursor,
        done: typeof obj?.['done'] === 'boolean' ? obj['done'] : base.done,
        lidMap: parseStringRecord(obj?.['lid_map']) ?? base.lidMap,
        groupNames: parseStringRecord(obj?.['group_names']) ?? base.groupNames,
        selfJid: nonEmpty(obj?.['self_jid']) ?? base.selfJid,
        selfLid: nonEmpty(obj?.['self_lid']) ?? base.selfLid,
      };
    }
  } catch { /* multi-line JSONL falls through */ }

  const events: RawWhatsAppBridgeEvent[] = [];
  let malformedCount = 0;
  for (const rawLine of bodyText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try { const item = JSON.parse(line) as unknown; if (isBridgeEvent(item)) events.push(item); else malformedCount += 1; }
    catch { malformedCount += 1; }
  }
  return { ...base, events, malformedCount };
}

export function normalizeBridgeEvents(
  events: readonly RawWhatsAppBridgeEvent[],
  opts: { readonly partId: string; readonly lids: LidDirectory; readonly groupNames: Map<string, string>; readonly selfJid: string; readonly selfLid: string; readonly nowMs: () => number },
): { readonly conversations: readonly NormalizedConversation[]; readonly items: readonly NormalizedItem[] } {
  for (const evt of events) {
    opts.lids.learnFromEvent(evt);
    const chat = normalizeJid(evt.chat_jid), title = nonEmpty(evt.chat_name);
    if (chat && title) opts.groupNames.set(chat, title);
  }

  const convMap = new Map<string, { kind: NormalizedConversation['kind']; title: string; lastItemAt: number | null; participants: Map<string, NormalizedSenderIdentity> }>();
  const items: NormalizedItem[] = [];

  for (const evt of events) {
    const rawChat = normalizeJid(evt.chat_jid);
    const chatJid = !isGroupJid(rawChat) && !isChannelJid(rawChat) && isLidJid(rawChat) ? opts.lids.phoneJidFor(rawChat) ?? rawChat : rawChat;
    const { sender, names } = buildSenderFact(evt, opts.lids, opts.selfJid, opts.selfLid);
    const authoredAt = typeof evt.timestamp === 'number' && Number.isFinite(evt.timestamp)
      ? evt.timestamp : typeof evt.timestamp === 'string' && evt.timestamp.trim() && Number.isFinite(Date.parse(evt.timestamp)) ? Date.parse(evt.timestamp) : null;

    const messageKind: MessageKind = MESSAGE_KINDS.has(evt.message_kind as MessageKind)
      ? (evt.message_kind as MessageKind) : evt.media_type === 'reaction' ? 'reaction' : nonEmpty(evt.edited_target_id) ? 'edit' : 'message';
    const mediaKind: MediaKind = messageKind === 'reaction' ? 'text' : (MEDIA_KIND_MAP[evt.media_type ?? ''] ?? 'text');
    const isDeleted = evt.deleted === true || evt.revoked === true || evt.status === 'deleted' || evt.secret_redacted === true || (messageKind === 'reaction' && evt.reaction_removed === true);
    const status: ItemStatus = isDeleted ? 'deleted' : 'live';

    const title = opts.groupNames.get(rawChat) ?? opts.groupNames.get(chatJid) ?? nonEmpty(evt.chat_name) ?? '';
    const resolvedTitle = title || (!sender.is_from_me && !isGroupJid(chatJid) ? names.contact ?? names.profile ?? names.raw : '') || phoneFromJid(chatJid) || (isLidJid(chatJid) ? unsavedLidLabel(chatJid) : chatJid);

    let conv = convMap.get(chatJid);
    if (!conv) {
      conv = { kind: conversationKindForJid(chatJid), title: resolvedTitle, lastItemAt: authoredAt, participants: new Map() };
      convMap.set(chatJid, conv);
    } else {
      if (title) conv.title = title;
      if (authoredAt !== null && (conv.lastItemAt === null || authoredAt > conv.lastItemAt)) conv.lastItemAt = authoredAt;
    }
    const primary = sender.identities[0];
    if (primary && !primary.is_shared) conv.participants.set(`${primary.kind}:${primary.value_norm}`, primary);

    const bodyText = isDeleted ? null
      : messageKind === 'reaction' ? (nonEmpty(evt.reaction_key) ?? null)
      : mediaKind === 'audio' ? (nonEmpty(evt.text) ? evt.text! : null)
      : (typeof evt.text === 'string' && evt.text.length > 0 ? evt.text : null);
    const localPath = nonEmpty(evt.media_path);
    const attachmentRef: NormalizedAttachmentRef | undefined = !isDeleted && localPath
      ? { local_path: localPath, mime_type: nonEmpty(evt.media_mime) ?? DEFAULT_MIME_MAP[mediaKind], ...(typeof evt.media_size_bytes === 'number' && evt.media_size_bytes > 0 ? { size_bytes: evt.media_size_bytes } : {}) }
      : undefined;
    const parentId = nonEmpty(evt.edited_target_id) ?? nonEmpty(evt.reaction_target_id) ?? null;
    const replyTo = nonEmpty(evt.reply_to_id), canonicalUrl = nonEmpty(evt.preview_url) ?? null;
    const metadata: Record<string, unknown> = { sender_names: names };
    for (const key of PASS_META_KEYS) if (evt[key] !== undefined && evt[key] !== '') metadata[key] = evt[key];
    if (nonEmpty(evt.reaction_target_chat_jid)) metadata['reaction_target_chat_jid'] = normalizeJid(evt.reaction_target_chat_jid);
    items.push({
      part: opts.partId, external_id: evt.id.trim(), conversation_external_id: chatJid,
      media_kind: mediaKind, message_kind: messageKind, sender, body_text: bodyText,
      authored_at: authoredAt, saved_at: opts.nowMs(), status, metadata,
      ...(parentId ? { parent_external_id: parentId } : {}), ...(replyTo ? { reply_to_external_ids: [replyTo] } : {}),
      ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}), ...(attachmentRef ? { attachment_ref: attachmentRef } : {}),
    });
  }

  return {
    conversations: [...convMap.entries()].map(([external_id, c]) => ({ external_id, kind: c.kind, title: c.title, last_item_at: c.lastItemAt, participants: [...c.participants.values()] })),
    items,
  };
}
