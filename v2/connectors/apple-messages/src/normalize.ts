// Normalization for Apple Messages (chat.db) & Mac Contacts (M5, Plan §9, R31, R41, R50).
// Pure data transforms; zero SQLite driver or fetch imports.

import { localRelInside } from '@olympus/memory-core';
import type * as Core from '@olympus/memory-core';

const PART = 'messages';
const HANDOVER = 'spool';
const APPLE_EPOCH_MS = 978_307_200_000; // number-ok: 2001-01-01T00:00:00.000Z in Unix epoch ms
const NANO_THRESHOLD = 1_000_000_000_000; // number-ok: distinguish CoreData nanoseconds from seconds
const NS_PER_MS = 1_000_000; // number-ok: nanoseconds per millisecond
const MS_PER_SEC = 1_000; // number-ok: milliseconds per second

export interface AppleAttachmentRow {
  readonly filename?: string | null;
  readonly mime?: string | null;
  readonly local_rel?: string | null;
  readonly size_bytes?: number | null;
}

export interface AppleContactRow {
  readonly display_name: string;
  readonly phones?: readonly string[];
  readonly emails?: readonly string[];
}

export interface AppleChatRow {
  readonly chat_guid: string;
  readonly display_name: string | null;
  readonly is_group: boolean;
  readonly participants: readonly string[];
}

export interface AppleMessageRow {
  readonly rowid: number;
  readonly guid: string;
  readonly chat_guid: string;
  readonly text: string | null;
  readonly attributed_body_b64?: string | null;
  readonly handle: string | null;
  readonly is_from_me: boolean;
  readonly apple_date: number;
  readonly reply_to_guid?: string | null;
  readonly associated_message_type?: number;
  readonly attachment_filename?: string | null;
  readonly attachment_mime?: string | null;
  readonly attachment_local_rel?: string | null;
  readonly attachment_size_bytes?: number | null;
  readonly attachments?: readonly AppleAttachmentRow[];
}

export function appleDateToUnixMs(rawDate: number): number {
  if (!Number.isFinite(rawDate) || rawDate <= 0) return APPLE_EPOCH_MS;
  if (rawDate >= NANO_THRESHOLD) return APPLE_EPOCH_MS + Math.floor(rawDate / NS_PER_MS);
  return APPLE_EPOCH_MS + Math.floor(rawDate * MS_PER_SEC);
}

export function normalizeHandle(raw: string): {
  readonly kind: 'email' | 'phone';
  readonly value: string;
} {
  const trimmed = raw.trim();
  if (trimmed.includes('@')) return { kind: 'email', value: trimmed.toLowerCase() };
  const plus = trimmed.startsWith('+') ? '+' : '';
  const digits = trimmed.replace(/\D+/g, '');
  return { kind: 'phone', value: digits ? `${plus}${digits}` : trimmed.toLowerCase() };
}

/**
 * Extracts plain text from macOS Sonoma/Sequoia NSAttributedString typedstream blobs
 * when `message.text` is NULL.
 */
export function extractAttributedBodyText(base64: string | null | undefined): string | null {
  if (!base64) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
  const marker = Buffer.from('NSString', 'ascii');
  const idx = buf.indexOf(marker);
  if (idx < 0) return null;
  const plusIdx = buf.indexOf(0x2b, idx + marker.length); // number-ok: typedstream '+' UTF-8 marker
  if (plusIdx < 0 || plusIdx + 2 > buf.length) return null;
  let pos = plusIdx + 1;
  let len = buf[pos]!;
  pos += 1;
  if (len === 0x81 && pos + 2 <= buf.length) {
    // number-ok: typedstream 2-byte little-endian length escape
    len = buf.readUInt16LE(pos);
    pos += 2;
  } else if (len === 0x82 && pos + 4 <= buf.length) {
    // number-ok: typedstream 4-byte little-endian length escape
    len = buf.readUInt32LE(pos);
    pos += 4;
  }
  if (len <= 0 || pos + len > buf.length) return null;
  return (
    buf
      .subarray(pos, pos + len)
      .toString('utf8')
      .trim() || null
  );
}

export function buildContactsIndex(contacts: readonly AppleContactRow[]): {
  readonly byHandle: ReadonlyMap<string, string>;
  readonly identities: readonly Core.NormalizedSenderIdentity[];
} {
  const byHandle = new Map<string, string>();
  const identities: Core.NormalizedSenderIdentity[] = [];
  for (const c of contacts) {
    const name = c.display_name.trim();
    if (!name) continue;
    for (const phone of c.phones ?? []) {
      const h = normalizeHandle(phone);
      byHandle.set(h.value, name);
      identities.push({
        kind: h.kind,
        value_norm: h.value,
        display_name: name,
        name_source: 'contact',
      });
    }
    for (const email of c.emails ?? []) {
      const h = normalizeHandle(email);
      byHandle.set(h.value, name);
      identities.push({
        kind: h.kind,
        value_norm: h.value,
        display_name: name,
        name_source: 'contact',
      });
    }
  }
  return { byHandle, identities };
}

export function buildAppleMessagesBatch(input: {
  readonly chats: readonly AppleChatRow[];
  readonly messages: readonly AppleMessageRow[];
  readonly contacts?: readonly AppleContactRow[];
  readonly synced_at_ms?: number;
  readonly max_participants?: number;
  readonly done: boolean;
}): Core.NormalizedBatch {
  const { byHandle } = buildContactsIndex(input.contacts ?? []);
  const syncedAt = input.synced_at_ms ?? Date.now();
  const maxP = input.max_participants;

  const conversations: Core.NormalizedConversation[] = input.chats.map((chat) => {
    const participants: Core.NormalizedSenderIdentity[] = chat.participants.map((raw) => {
      const h = normalizeHandle(raw);
      return {
        kind: h.kind,
        value_norm: h.value,
        display_name: byHandle.get(h.value) ?? raw,
        name_source: byHandle.has(h.value) ? 'contact' : 'raw',
      };
    });
    const fallbackTitle =
      participants
        .map((p) => p.display_name)
        .filter(Boolean)
        .join(', ') || chat.chat_guid;
    const capped = maxP !== undefined && participants.length > maxP;
    return {
      external_id: chat.chat_guid,
      kind: chat.is_group ? 'group' : 'dm',
      title: chat.display_name?.trim() || fallbackTitle,
      participants: capped ? participants.slice(0, maxP) : participants,
      roster_complete: !capped,
      roster_synced_at: syncedAt,
    };
  });

  let maxRowid = 0;
  const items: Core.NormalizedItem[] = [];
  for (const msg of input.messages) {
    if (msg.rowid > maxRowid) maxRowid = msg.rowid;
    const text = msg.text?.trim() || extractAttributedBodyText(msg.attributed_body_b64) || null;
    const rawAttachments: readonly AppleAttachmentRow[] =
      msg.attachments && msg.attachments.length > 0
        ? msg.attachments
        : msg.attachment_filename || msg.attachment_local_rel
          ? [
              {
                filename: msg.attachment_filename,
                mime: msg.attachment_mime,
                local_rel: msg.attachment_local_rel,
                size_bytes: msg.attachment_size_bytes,
              },
            ]
          : [];
    if (!text && rawAttachments.length === 0) continue;
    const ts = appleDateToUnixMs(msg.apple_date);
    const isReaction =
      typeof msg.associated_message_type === 'number' &&
      msg.associated_message_type >= 2_000 && // number-ok: Apple Messages tapback reaction range start
      msg.associated_message_type < 4_000; // number-ok: Apple Messages tapback reaction range end
    const senderHandle = !msg.is_from_me && msg.handle ? normalizeHandle(msg.handle) : null;
    const senderFact: Core.NormalizedSenderFact = {
      is_from_me: msg.is_from_me,
      identities: senderHandle
        ? [
            {
              kind: senderHandle.kind,
              value_norm: senderHandle.value,
              display_name: byHandle.get(senderHandle.value) ?? msg.handle ?? senderHandle.value,
              name_source: byHandle.has(senderHandle.value) ? 'contact' : 'raw',
            },
          ]
        : [],
    };
    const inferMediaKind = (att: AppleAttachmentRow | undefined): Core.MediaKind => {
      if (!att) return 'text';
      const mime = att.mime?.toLowerCase() ?? '';
      if (mime.startsWith('image/')) return 'image';
      if (mime.startsWith('audio/')) return 'audio';
      if (mime.startsWith('video/')) return 'video';
      const fn = att.filename?.toLowerCase() ?? '';
      if (/\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/.test(fn)) return 'image';
      if (/\.(m4a|mp3|wav|ogg|opus|caf|aac|flac|amr)$/.test(fn)) return 'audio';
      if (/\.(mp4|mov|m4v|webm|avi|mkv)$/.test(fn)) return 'video';
      return 'document';
    };
    const makeAttachmentRef = (
      att: AppleAttachmentRow | undefined,
    ): Core.NormalizedItem['attachment_ref'] => {
      const rel = att?.local_rel?.trim();
      if (!rel || !localRelInside(rel, HANDOVER)) return undefined;
      return {
        local_path: rel,
        mime_type: att?.mime?.trim() || 'application/octet-stream',
        ...(att?.filename?.trim() ? { filename: att.filename.trim() } : {}),
        ...(typeof att?.size_bytes === 'number' && att.size_bytes > 0
          ? { size_bytes: Math.trunc(att.size_bytes) }
          : {}),
      };
    };

    const primaryAtt = rawAttachments[0];
    const primaryRef = makeAttachmentRef(primaryAtt);
    const primaryMediaKind = inferMediaKind(primaryAtt);
    const primaryBody = primaryRef
      ? text
      : (text ?? (primaryAtt?.filename ? `[Attachment: ${primaryAtt.filename}]` : ''));
    items.push({
      part: PART,
      external_id: msg.guid,
      conversation_external_id: msg.chat_guid,
      media_kind: primaryMediaKind,
      message_kind: isReaction ? 'reaction' : 'message',
      title: primaryAtt?.filename ?? null,
      body_text: primaryBody,
      authored_at: ts,
      saved_at: ts,
      sender: senderFact,
      ...(primaryRef ? { attachment_ref: primaryRef } : {}),
      ...(msg.reply_to_guid ? { reply_to_external_ids: [msg.reply_to_guid] } : {}),
      status: 'live',
    });
    for (let idx = 1; idx < rawAttachments.length; idx += 1) {
      const extraAtt = rawAttachments[idx]!;
      const extraRef = makeAttachmentRef(extraAtt);
      if (!extraRef && !extraAtt.filename) continue;
      items.push({
        part: PART,
        external_id: `${msg.guid}:att:${idx}`,
        parent_external_id: msg.guid,
        conversation_external_id: msg.chat_guid,
        media_kind: inferMediaKind(extraAtt),
        message_kind: 'message',
        title: extraAtt.filename ?? null,
        body_text: extraRef ? null : `[Attachment: ${extraAtt.filename ?? 'file'}]`,
        authored_at: ts,
        saved_at: ts,
        sender: senderFact,
        ...(extraRef ? { attachment_ref: extraRef } : {}),
        status: 'live',
      });
    }
  }

  return {
    conversations,
    items,
    cursor: maxRowid > 0 ? { last_rowid: maxRowid } : {},
    done: input.done,
  };
}
