// Single shared message formatter, snippet cutter, and name normalizer
// (Plan 5.1, 8, 11.9, R19, R42, Amendment 7). Zero per-source branches.

import { FORWARDED_ORIGIN_UNKNOWN } from '../contracts/connector.ts';
import type { ScopedItem } from '../contracts/store.ts';
import { LEVEL_PRIVATE, type FormattedMessage, type ResolvedSender } from '../types.ts';

export const normalizeName = (raw: string): string =>
  raw
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

export function formatSenderLabel(sender: ResolvedSender | null): string {
  if (!sender) return 'Unknown';
  const base = sender.is_from_me ? 'You' : sender.display_name.trim() || 'Unknown';
  const parts = [base];
  if (sender.forwarded_from === FORWARDED_ORIGIN_UNKNOWN) parts.push('(forwarded)');
  else if (sender.forwarded_from) parts.push(`(forwarded from ${sender.forwarded_from})`);
  if (sender.quoted_author) parts.push(`[quoting ${sender.quoted_author}]`);
  return parts.join(' ');
}

export const formatSenderLine = (ms: number, sender: ResolvedSender | null): string =>
  `${new Date(ms).toISOString()} | ${formatSenderLabel(sender)}`;

export const formatMessageLine = (
  ms: number,
  sender: ResolvedSender | null,
  text: string,
): string => `${formatSenderLine(ms, sender)} | ${text}`;

export const itemTimestampMs = (item: ScopedItem): number => item.authored_at ?? item.saved_at;

export function fallbackSender(item: ScopedItem): ResolvedSender {
  return (
    item.resolved_sender ?? {
      person_id: null,
      identity_id: item.sender_identity_id,
      is_from_me: item.is_from_me,
      display_name: item.is_from_me ? 'You' : 'Unknown',
      name_source: item.is_from_me ? 'owner' : 'fallback',
      forwarded_from: item.forwarded_from,
      quoted_author: item.quoted_author,
    }
  );
}

export function toFormattedMessage(item: ScopedItem): FormattedMessage {
  const sender = fallbackSender(item);
  const ts = itemTimestampMs(item);
  const omitted: FormattedMessage['omitted_reason'] = item.content_withheld
    ? 'secure_withheld'
    : item.status === 'deleted'
      ? 'deleted'
      : item.body_text === null && item.extract_status === 'pending'
        ? 'pending_extract'
        : undefined;
  const ok = !omitted && item.body_text !== null;
  return {
    item_id: item.id,
    timestamp_ms: ts,
    sender,
    message_kind: item.message_kind,
    formatted_line: ok ? formatMessageLine(ts, sender, item.body_text!) : null,
    text: ok ? item.body_text : null,
    secure: item.tier > LEVEL_PRIVATE,
    tier_source: item.tier_source,
    ...(omitted ? { omitted_reason: omitted } : {}),
  };
}

export function cutSnippet(text: string, query: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (maxChars <= 0 || clean.length <= maxChars) return clean;
  const lower = clean.toLowerCase();
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1);
  let pos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (pos === -1 || idx < pos)) pos = idx;
  }
  let start = pos < 0 ? 0 : Math.max(0, pos - Math.floor(maxChars / 2));
  let end = Math.min(clean.length, start + maxChars);
  if (end - start < maxChars) start = Math.max(0, end - maxChars);
  if (start > 0) {
    const sp = clean.indexOf(' ', start);
    if (sp > start && sp < pos) start = sp + 1;
  }
  if (end < clean.length) {
    const sp = clean.lastIndexOf(' ', end);
    if (sp > Math.max(start, pos)) end = sp;
  }
  return `${start > 0 ? '…' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '…' : ''}`;
}

export function formatItemExcerpt(
  item: ScopedItem,
  text: string,
  maxChars: number,
  query = '',
): string {
  if (item.resolved_sender || item.is_from_me || item.conversation_id) {
    const header = formatSenderLine(itemTimestampMs(item), fallbackSender(item));
    return `${header} | ${cutSnippet(text, query, Math.max(1, maxChars - header.length))}`;
  }
  return cutSnippet(text, query, maxChars);
}
