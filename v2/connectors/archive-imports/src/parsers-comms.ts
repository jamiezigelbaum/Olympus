// Parsers for email & messaging archive formats: mbox, WhatsApp .txt, and Telegram Desktop JSON (M3, R22).

import type * as Core from '@olympus/memory-core';
import { hashId } from './hash.ts';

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

/** 1. mbox mail archive parser */
export function parseMboxArchive(rawText: string, nowMs = Date.now()): Core.NormalizedBatch {
  const chunks = rawText.split(/\r?\n(?=From \S)/);
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const msg = chunks[i]!.replace(/^From [^\r\n]*\r?\n/, '').trim();
    if (!msg) continue;
    const sep = msg.search(/\r?\n\r?\n/);
    const headerBlock = sep >= 0 ? msg.slice(0, sep) : msg;
    const body = sep >= 0 ? msg.slice(sep).trim() : '';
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
    const subject = headers.get('subject') || '(No subject)';
    const sender = parseEmailAddress(headers.get('from') ?? '');
    const ts = parseDateMs(headers.get('date'), nowMs);
    const msgId =
      headers.get('message-id')?.replace(/^<|>$/g, '') || hashId('mbox', `${i}:${subject}:${ts}`);
    const inReplyTo = headers.get('in-reply-to')?.replace(/^<|>$/g, '');
    items.push({
      part: 'mbox',
      external_id: msgId,
      media_kind: 'email',
      title: subject,
      body_text: body,
      authored_at: ts,
      saved_at: ts,
      ...(sender
        ? {
            sender: {
              is_from_me: false,
              identities: [
                {
                  kind: 'email',
                  value_norm: sender.email,
                  display_name: sender.name ?? sender.email,
                  name_source: sender.name ? 'profile' : 'raw',
                },
              ],
            },
          }
        : {}),
      ...(inReplyTo ? { reply_to_external_ids: [inReplyTo] } : {}),
      status: 'live',
    });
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
  const root = JSON.parse(rawJson) as {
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
