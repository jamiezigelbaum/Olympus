// Parsers for note & AI-chat archive formats: Reflect, Roam, Evernote (.enex),
// and ChatGPT / Claude data exports (M3, R22, Plan §4.1).

import type * as Core from '@olympus/memory-core';
import { ArchiveParseError, hashId, safeParseArchiveJson } from './hash.ts';

function parseTs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 10_000_000_000 ? Math.floor(raw * 1_000) : Math.floor(raw); // number-ok: detect unix seconds vs ms
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

/** 4. Reflect JSON export parser */
export function parseReflectArchive(rawJson: string, nowMs = Date.now()): Core.NormalizedBatch {
  const parsed = safeParseArchiveJson(rawJson, 'reflect');
  if (!parsed || typeof parsed !== 'object') {
    throw new ArchiveParseError('reflect', 'expected JSON array or object');
  }
  const rawNotes = Array.isArray(parsed) ? parsed : (parsed as { readonly notes?: unknown }).notes;
  const notes: readonly Record<string, unknown>[] = Array.isArray(rawNotes)
    ? (rawNotes as readonly Record<string, unknown>[])
    : [];
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < notes.length; i += 1) {
    const n = notes[i]!;
    const title = String(n.subject ?? n.title ?? `Reflect Note ${i + 1}`).trim();
    const body = String(n.markdown ?? n.text ?? n.content ?? '').trim();
    if (!body && !title) continue;
    const authored = parseTs(n.created_at ?? n.createdAt, nowMs);
    const saved = parseTs(n.updated_at ?? n.updatedAt, authored);
    items.push({
      part: 'reflect',
      external_id: String(n.id ?? hashId('reflect', `${title}:${authored}`)),
      media_kind: 'document',
      title,
      body_text: body || title,
      authored_at: authored,
      saved_at: saved,
      status: 'live',
    });
  }
  return { items, cursor: { count: items.length }, done: true };
}

interface RoamBlock {
  readonly string?: string;
  readonly children?: readonly RoamBlock[];
}

function flattenRoamBlocks(blocks: readonly RoamBlock[] | undefined, depth = 0): string[] {
  const lines: string[] = [];
  for (const b of blocks ?? []) {
    if (b.string?.trim()) lines.push(`${'  '.repeat(depth)}- ${b.string.trim()}`);
    if (b.children?.length) lines.push(...flattenRoamBlocks(b.children, depth + 1));
  }
  return lines;
}

/** 5. Roam Research JSON graph export parser */
export function parseRoamArchive(rawJson: string, nowMs = Date.now()): Core.NormalizedBatch {
  const parsed = safeParseArchiveJson(rawJson, 'roam');
  if (!Array.isArray(parsed)) {
    throw new ArchiveParseError('roam', 'expected JSON array of pages');
  }
  const pages = parsed as ReadonlyArray<{
    readonly title?: string;
    readonly uid?: string;
    readonly 'create-time'?: number;
    readonly 'edit-time'?: number;
    readonly children?: readonly RoamBlock[];
  }>;
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    const title = page.title?.trim() || `Roam Page ${i + 1}`;
    const body = flattenRoamBlocks(page.children).join('\n').trim();
    const created = parseTs(page['create-time'], nowMs);
    const updated = parseTs(page['edit-time'], created);
    items.push({
      part: 'roam',
      external_id: page.uid ? `roam:${page.uid}` : hashId('roam', `${title}:${created}`),
      media_kind: 'document',
      title,
      body_text: body || title,
      authored_at: created,
      saved_at: updated,
      status: 'live',
    });
  }
  return { items, cursor: { count: items.length }, done: true };
}

function parseEvernoteIso(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw.trim());
  if (!m) return parseTs(raw, fallback);
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
}

function stripXmlText(xml: string): string {
  return xml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<(?:br|div|p|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 6. Evernote .enex XML archive parser */
export function parseEvernoteEnexArchive(rawXml: string, nowMs = Date.now()): Core.NormalizedBatch {
  const noteRe = /<note>([\s\S]*?)<\/note>/gi;
  const tagText = (block: string, tag: string): string | undefined => {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
    return m ? m[1]!.trim() : undefined;
  };
  const items: Core.NormalizedItem[] = [];
  for (let m = noteRe.exec(rawXml); m !== null; m = noteRe.exec(rawXml)) {
    const block = m[1]!;
    const title = stripXmlText(tagText(block, 'title') ?? 'Untitled Evernote Note');
    const content = stripXmlText(tagText(block, 'content') ?? '');
    const created = parseEvernoteIso(tagText(block, 'created'), nowMs);
    const updated = parseEvernoteIso(tagText(block, 'updated'), created);
    const tags: string[] = [];
    const tRe = /<tag>([\s\S]*?)<\/tag>/gi;
    for (let tm = tRe.exec(block); tm !== null; tm = tRe.exec(block)) {
      const t = stripXmlText(tm[1]!);
      if (t) tags.push(t);
    }
    const body = tags.length > 0 ? `${content}\n\nTags: ${tags.join(', ')}` : content;
    items.push({
      part: 'evernote',
      external_id: hashId('enex', `${title}:${created}:${content.slice(0, 64)}`),
      media_kind: 'document',
      title,
      body_text: body.trim() || title,
      authored_at: created,
      saved_at: updated,
      status: 'live',
    });
  }
  return { items, cursor: { count: items.length }, done: true };
}

/** 7a. ChatGPT data export (conversations.json) parser */
export function parseChatGptArchive(rawJson: string, nowMs = Date.now()): Core.NormalizedBatch {
  const parsed = safeParseArchiveJson(rawJson, 'chatgpt');
  if (!Array.isArray(parsed)) {
    throw new ArchiveParseError('chatgpt', 'expected JSON array of conversations');
  }
  const convs = parsed as ReadonlyArray<{
    readonly id?: string;
    readonly title?: string;
    readonly create_time?: number;
    readonly mapping?: Record<
      string,
      {
        readonly message?: {
          readonly id?: string;
          readonly author?: { readonly role?: string };
          readonly create_time?: number;
          readonly content?: { readonly parts?: readonly unknown[] };
        };
      }
    >;
  }>;
  const conversations: Core.NormalizedConversation[] = [];
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < convs.length; i += 1) {
    const c = convs[i]!;
    const cid = `chatgpt:${c.id ?? String(i)}`;
    const title = c.title?.trim() || `ChatGPT Conversation ${i + 1}`;
    conversations.push({ external_id: cid, kind: 'dm', title });
    const nodes = Object.values(c.mapping ?? {})
      .map((n) => n.message)
      .filter((m): m is NonNullable<typeof m> => Boolean(m && m.content?.parts?.length))
      .sort((a, b) => (a.create_time ?? 0) - (b.create_time ?? 0));
    for (let j = 0; j < nodes.length; j += 1) {
      const m = nodes[j]!;
      const role = m.author?.role ?? 'unknown';
      if (role === 'system') continue;
      const text = (m.content?.parts ?? [])
        .filter((p): p is string => typeof p === 'string')
        .join('\n')
        .trim();
      if (!text) continue;
      const ts = parseTs(m.create_time ?? c.create_time, nowMs);
      const isMe = role === 'user';
      items.push({
        part: 'chatgpt',
        external_id: `${cid}:${m.id ?? String(j)}`,
        conversation_external_id: cid,
        media_kind: 'text',
        message_kind: 'message',
        title,
        body_text: text,
        authored_at: ts,
        saved_at: ts,
        sender: {
          is_from_me: isMe,
          identities: isMe
            ? []
            : [
                {
                  kind: 'handle',
                  value_norm: role,
                  display_name: 'ChatGPT',
                  name_source: 'profile',
                },
              ],
        },
        status: 'live',
      });
    }
  }
  return { conversations, items, cursor: { count: items.length }, done: true };
}

/** 7b. Claude data export (conversations.json) parser */
export function parseClaudeArchive(rawJson: string, nowMs = Date.now()): Core.NormalizedBatch {
  const parsed = safeParseArchiveJson(rawJson, 'claude');
  if (!Array.isArray(parsed)) {
    throw new ArchiveParseError('claude', 'expected JSON array of conversations');
  }
  const convs = parsed as ReadonlyArray<{
    readonly uuid?: string;
    readonly name?: string;
    readonly created_at?: string;
    readonly chat_messages?: ReadonlyArray<{
      readonly uuid?: string;
      readonly sender?: string;
      readonly text?: string;
      readonly created_at?: string;
    }>;
  }>;
  const conversations: Core.NormalizedConversation[] = [];
  const items: Core.NormalizedItem[] = [];
  for (let i = 0; i < convs.length; i += 1) {
    const c = convs[i]!;
    const cid = `claude:${c.uuid ?? String(i)}`;
    const title = c.name?.trim() || `Claude Conversation ${i + 1}`;
    conversations.push({ external_id: cid, kind: 'dm', title });
    for (let j = 0; j < (c.chat_messages ?? []).length; j += 1) {
      const m = c.chat_messages![j]!;
      const text = m.text?.trim() ?? '';
      if (!text) continue;
      const ts = parseTs(m.created_at ?? c.created_at, nowMs);
      const isHuman = m.sender === 'human' || m.sender === 'user';
      items.push({
        part: 'claude',
        external_id: `${cid}:${m.uuid ?? String(j)}`,
        conversation_external_id: cid,
        media_kind: 'text',
        message_kind: 'message',
        title,
        body_text: text,
        authored_at: ts,
        saved_at: ts,
        sender: {
          is_from_me: isHuman,
          identities: isHuman
            ? []
            : [
                {
                  kind: 'handle',
                  value_norm: 'assistant',
                  display_name: 'Claude',
                  name_source: 'profile',
                },
              ],
        },
        status: 'live',
      });
    }
  }
  return { conversations, items, cursor: { count: items.length }, done: true };
}
