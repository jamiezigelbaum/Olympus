// Parsers for email & messaging archive formats: mbox, WhatsApp .txt, and Telegram Desktop JSON (M3, R22).

import type * as Core from '@olympus/memory-core';
import { ArchiveParseError, hashId, safeParseArchiveJson } from './hash.ts';

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const MAX_MIME_DEPTH = 6; // number-ok: bounded recursive MIME multipart nesting depth
const MAX_TEXT_ATT_BYTES = 2 * 1024 * 1024; // number-ok: inline text attachment cap (2 MiB)

function parseDateMs(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : fallback;
}

function parseEmailAddress(raw: string): { readonly name?: string; readonly email: string } | null {
  const angle = /^(.*?)<([^<>\s]+@[^<>\s]+)>/.exec(raw.trim());
  if (angle) {
    const name = angle[1]!.replace(/^["'\s]+|["'\s]+$/g, '').trim();
    return { ...(name ? { name } : {}), email: angle[2]!.trim().toLowerCase() };
  }
  const bare = /([^\s<>]+@[^\s<>]+)/.exec(raw.trim());
  return bare ? { email: bare[1]!.trim().toLowerCase() } : null;
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned) return new Uint8Array(0);
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

function decodeQuotedPrintableBytes(raw: string, headerMode = false): Uint8Array {
  const unfolded = headerMode ? raw.replace(/_/g, ' ') : raw.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === '=' &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function decodeRfc2047(raw: string): string {
  return raw.replace(
    /=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi,
    (_m, _charset: string, enc: string, payload: string) => {
      const bytes =
        enc.toUpperCase() === 'B'
          ? decodeBase64ToBytes(payload)
          : decodeQuotedPrintableBytes(payload, true);
      return utf8Decoder.decode(bytes);
    },
  );
}

function parseMimeHeaders(headerBlock: string): Map<string, string> {
  const headers = new Map<string, string>();
  let lastKey = '';
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && lastKey) {
      headers.set(lastKey, `${headers.get(lastKey) ?? ''} ${line.trim()}`);
    } else {
      const idx = line.indexOf(':');
      if (idx > 0) {
        lastKey = line.slice(0, idx).trim().toLowerCase();
        headers.set(lastKey, line.slice(idx + 1).trim());
      }
    }
  }
  return headers;
}

function extractHeaderParam(headerVal: string | undefined, param: string): string | null {
  if (!headerVal) return null;
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = re.exec(headerVal);
  const raw = m ? (m[1] ?? m[2] ?? '').trim() : '';
  return raw ? decodeRfc2047(raw) : null;
}

function stripMimeHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|p|div|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeMimeTransferBytes(rawBody: string, encoding: string): Uint8Array {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') return decodeBase64ToBytes(rawBody);
  if (enc === 'quoted-printable') return decodeQuotedPrintableBytes(rawBody, false);
  return new TextEncoder().encode(rawBody);
}

interface ParsedMimeAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly textBody: string | null;
}

interface ParsedMimeBody {
  readonly plainParts: string[];
  readonly htmlParts: string[];
  readonly attachments: ParsedMimeAttachment[];
}

function isInlineTextMime(mime: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/csv'
  );
}

function mediaKindFromMime(mime: string): Core.MediaKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'document';
}

function walkMimeEntity(
  headers: Map<string, string>,
  rawBody: string,
  acc: ParsedMimeBody,
  depth = 0,
): void {
  if (depth > MAX_MIME_DEPTH) return;
  const ctHeader = headers.get('content-type') ?? 'text/plain';
  const mimeType = ctHeader.split(';')[0]!.trim().toLowerCase() || 'text/plain';
  const cdHeader = headers.get('content-disposition') ?? '';
  const encoding = headers.get('content-transfer-encoding') ?? '';

  if (mimeType.startsWith('multipart/')) {
    const boundary = extractHeaderParam(ctHeader, 'boundary');
    if (!boundary) {
      if (rawBody.trim()) acc.plainParts.push(rawBody.trim());
      return;
    }
    const delim = `--${boundary}`;
    const rawParts = rawBody.split(delim);
    for (let i = 1; i < rawParts.length; i += 1) {
      let part = rawParts[i]!;
      if (part.startsWith('--')) break;
      part = part.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      if (!part) continue;
      const sep = part.search(/\r?\n\r?\n/);
      if (sep < 0) continue;
      const partHeaders = parseMimeHeaders(part.slice(0, sep));
      const partBody = part.slice(sep).replace(/^\r?\n\r?\n/, '');
      walkMimeEntity(partHeaders, partBody, acc, depth + 1);
    }
    return;
  }

  const filename = extractHeaderParam(cdHeader, 'filename') ?? extractHeaderParam(ctHeader, 'name');
  const isAttachment = /^attachment\b/i.test(cdHeader.trim()) || Boolean(filename);
  const bytes = decodeMimeTransferBytes(rawBody, encoding);

  if (isAttachment) {
    const attName = filename || `attachment-${acc.attachments.length + 1}`;
    const textBody =
      isInlineTextMime(mimeType) && bytes.byteLength <= MAX_TEXT_ATT_BYTES
        ? (mimeType === 'text/html'
            ? stripMimeHtml(utf8Decoder.decode(bytes))
            : utf8Decoder.decode(bytes).replace(/\0/g, '').trim()) || null
        : null;
    acc.attachments.push({
      filename: attName,
      mimeType,
      sizeBytes: bytes.byteLength,
      textBody,
    });
    return;
  }

  const decoded = utf8Decoder.decode(bytes).replace(/\0/g, '').trim();
  if (!decoded) return;
  if (mimeType === 'text/html') {
    const stripped = stripMimeHtml(decoded);
    if (stripped) acc.htmlParts.push(stripped);
  } else if (mimeType.startsWith('text/')) {
    acc.plainParts.push(decoded);
  }
}

/** 1. mbox mail archive parser (with MIME decoding and attachment child items) */
export function parseMboxArchive(rawText: string, nowMs = Date.now()): Core.NormalizedBatch {
  const chunks = rawText.split(/\r?\n(?=From \S)/);
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const msg = chunks[i]!.replace(/^From [^\r\n]*\r?\n/, '').trim();
    if (!msg) continue;
    const sep = msg.search(/\r?\n\r?\n/);
    const headerBlock = sep >= 0 ? msg.slice(0, sep) : msg;
    const rawBody = sep >= 0 ? msg.slice(sep).replace(/^\r?\n\r?\n/, '') : '';
    const headers = parseMimeHeaders(headerBlock);
    const subject = decodeRfc2047(headers.get('subject') || '') || '(No subject)';
    const sender = parseEmailAddress(decodeRfc2047(headers.get('from') ?? ''));
    const ts = parseDateMs(headers.get('date'), nowMs);
    const msgId =
      headers.get('message-id')?.replace(/^<|>$/g, '') || hashId('mbox', `${i}:${subject}:${ts}`);
    const inReplyTo = headers.get('in-reply-to')?.replace(/^<|>$/g, '');
    const parsed: ParsedMimeBody = { plainParts: [], htmlParts: [], attachments: [] };
    walkMimeEntity(headers, rawBody, parsed);
    const body =
      parsed.plainParts.length > 0
        ? parsed.plainParts.join('\n\n')
        : parsed.htmlParts.length > 0
          ? parsed.htmlParts.join('\n\n')
          : rawBody.trim();
    const senderFact = sender
      ? {
          is_from_me: false,
          identities: [
            {
              kind: 'email' as const,
              value_norm: sender.email,
              display_name: sender.name ?? sender.email,
              name_source: (sender.name ? 'profile' : 'raw') as 'profile' | 'raw',
            },
          ],
        }
      : undefined;
    items.push({
      part: 'mbox',
      external_id: msgId,
      media_kind: 'email',
      title: subject,
      body_text: body,
      authored_at: ts,
      saved_at: ts,
      ...(senderFact ? { sender: senderFact } : {}),
      ...(inReplyTo ? { reply_to_external_ids: [inReplyTo] } : {}),
      status: 'live',
    });
    for (let aIdx = 0; aIdx < parsed.attachments.length; aIdx += 1) {
      const att = parsed.attachments[aIdx]!;
      items.push({
        part: 'mbox',
        external_id: `${msgId}:att:${aIdx}`,
        parent_external_id: msgId,
        media_kind: mediaKindFromMime(att.mimeType),
        title: att.filename,
        body_text: att.textBody ?? `[Attachment: ${att.filename}]`,
        authored_at: ts,
        saved_at: ts,
        ...(senderFact ? { sender: senderFact } : {}),
        metadata: {
          mime_type: att.mimeType,
          filename: att.filename,
          size_bytes: att.sizeBytes,
          ...(att.textBody === null ? { content_extracted: false } : { content_extracted: true }),
        },
        status: 'live',
      });
    }
  }
  return { items, cursor: { count: items.length }, done: true };
}

/** 2. WhatsApp exported .txt chat archive parser */
export function parseWhatsAppArchive(
  rawText: string,
  options: { readonly chatTitle?: string; readonly nowMs?: number } = {},
): Core.NormalizedBatch {
  const now = options.nowMs ?? Date.now();
  const chatTitle = options.chatTitle?.trim() || 'WhatsApp Archive Chat';
  const convId = hashId('wa-chat', chatTitle);
  const lineRe =
    /^(?:\[([^\]]+)\]|(\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\s*-\s*)\s*([^:]+):\s*(.*)$/;
  const parsed: Array<{ ts: number; sender: string; text: string }> = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.replace(/^\u200e/, '');
    const m = lineRe.exec(line);
    if (m) {
      parsed.push({
        ts: parseDateMs((m[1] ?? m[2] ?? '').trim(), now),
        sender: m[3]!.trim(),
        text: m[4]!.trim(),
      });
    } else if (parsed.length > 0 && line.trim()) {
      parsed[parsed.length - 1]!.text += `\n${line}`;
    }
  }
  const senders = new Set(parsed.map((p) => p.sender));
  const conversations: Core.NormalizedConversation[] = [
    { external_id: convId, kind: senders.size > 2 ? 'group' : 'dm', title: chatTitle },
  ];
  const items: Core.NormalizedItem[] = parsed.map((p, idx) => ({
    part: 'whatsapp',
    external_id: hashId('wa-msg', `${convId}:${idx}:${p.ts}:${p.sender}:${p.text.slice(0, 64)}`),
    conversation_external_id: convId,
    media_kind: 'text',
    message_kind: 'message',
    body_text: p.text,
    authored_at: p.ts,
    saved_at: p.ts,
    sender: {
      is_from_me: false,
      identities: [
        {
          kind: 'handle',
          value_norm: p.sender.toLowerCase(),
          display_name: p.sender,
          name_source: 'profile',
        },
      ],
    },
    status: 'live',
  }));
  return { conversations, items, cursor: { count: items.length }, done: true };
}

interface TgExportMsg {
  readonly id?: number;
  readonly type?: string;
  readonly date?: string;
  readonly date_unixtime?: string;
  readonly from?: string;
  readonly from_id?: string;
  readonly reply_to_message_id?: number;
  readonly text?: string | ReadonlyArray<string | { readonly text?: string }>;
}
interface TgExportChat {
  readonly id?: number;
  readonly name?: string;
  readonly type?: string;
  readonly messages?: readonly TgExportMsg[];
}

function flattenTgText(text: TgExportMsg['text']): string {
  if (typeof text === 'string') return text;
  if (!Array.isArray(text)) return '';
  return text.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('');
}

/** 3. Telegram Desktop result.json archive parser */
export function parseTelegramArchive(rawJson: string, nowMs = Date.now()): Core.NormalizedBatch {
  const parsed = safeParseArchiveJson(rawJson, 'telegram');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ArchiveParseError('telegram', 'expected JSON object');
  }
  const root = parsed as {
    chats?: { list?: readonly TgExportChat[] };
    id?: number;
    name?: string;
    type?: string;
    messages?: readonly TgExportMsg[];
  };
  const chats: readonly TgExportChat[] = Array.isArray(root.chats?.list)
    ? root.chats.list
    : Array.isArray(root.messages)
      ? [root]
      : [];
  const conversations: Core.NormalizedConversation[] = [];
  const items: Core.NormalizedItem[] = [];
  for (const chat of chats) {
    const cid = `tg-chat:${String(chat.id ?? chat.name ?? 'unknown')}`;
    const kind: Core.ConversationKind =
      chat.type && /channel/i.test(chat.type)
        ? 'channel'
        : chat.type && /group/i.test(chat.type)
          ? 'group'
          : 'dm';
    conversations.push({ external_id: cid, kind, title: chat.name?.trim() || cid });
    for (const msg of chat.messages ?? []) {
      if (msg.type && msg.type !== 'message') continue;
      const body = flattenTgText(msg.text).trim();
      if (!body) continue;
      const ts = msg.date_unixtime
        ? Number(msg.date_unixtime) * 1_000 // number-ok: unix seconds to ms
        : parseDateMs(msg.date, nowMs);
      items.push({
        part: 'telegram',
        external_id: `${cid}:msg:${String(msg.id ?? items.length)}`,
        conversation_external_id: cid,
        media_kind: 'text',
        message_kind: 'message',
        body_text: body,
        authored_at: ts,
        saved_at: ts,
        ...(msg.from || msg.from_id
          ? {
              sender: {
                is_from_me: false,
                identities: [
                  {
                    kind: 'provider_id',
                    value_norm: String(msg.from_id ?? msg.from ?? 'unknown').toLowerCase(),
                    display_name: msg.from?.trim() || String(msg.from_id ?? 'Unknown'),
                    name_source: msg.from ? 'profile' : 'raw',
                  },
                ],
              },
            }
          : {}),
        ...(msg.reply_to_message_id
          ? { reply_to_external_ids: [`${cid}:msg:${String(msg.reply_to_message_id)}`] }
          : {}),
        status: 'live',
      });
    }
  }
  return { conversations, items, cursor: { count: items.length }, done: true };
}
