// Gmail API v1 payload parsing, MIME/HTML normalization, and attachment child items.
import type * as Core from '@olympus/memory-core';

export type Rec = Readonly<Record<string, unknown>>;
export const PART = 'email';
export const GMAIL_INLINE_TEXT_MAX_BYTES = 262_144; // number-ok: 256 KiB cap for inline text attachments
const isRec = (v: unknown): v is Rec => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const asRec = (v: unknown) => (isRec(v) ? v : null);
export const asRecs = (v: unknown) => (Array.isArray(v) ? v.filter(isRec) : []);
export const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export const idStr = (v: unknown) =>
  str(v) ?? (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
export const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nnInt = (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
export const compact = (o: Rec) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
export function parseJson(body: string): Rec | null {
  try {
    return asRec(body.trim() ? JSON.parse(body) : {});
  } catch {
    return null;
  }
}
export function parseProfile(p: Rec) {
  const email = str(p.emailAddress);
  if (!email) return null;
  const identity = { external_account_id: email.toLowerCase(), display_name: email };
  return { identity, historyId: idStr(p.historyId) };
}
export const DEFAULT_SKIP_GMAIL_LABELS: ReadonlySet<string> = new Set(['SPAM', 'TRASH']);

export const parseLabels = (p: Rec): Core.NormalizedFolder[] =>
  asRecs(p.labels).flatMap((r) => {
    const [external_id, name, type] = [idStr(r.id), str(r.name), str(r.type)];
    const m = type ? { metadata: { type } } : {};
    const sync =
      external_id && DEFAULT_SKIP_GMAIL_LABELS.has(external_id)
        ? { default_sync_mode: 'skip' as const }
        : {};
    return external_id && name
      ? [{ external_id, grouping_kind: 'label' as const, name, ...sync, ...m }]
      : [];
  });
const UTF8 = new TextDecoder('utf-8');
export function decodeBase64UrlBytes(data: string): Uint8Array {
  const c = data.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (c.length % 4)) % 4; // number-ok: RFC 4648 base64 4-char quantum
  return Uint8Array.from(atob(c + '='.repeat(pad)), (ch) => ch.charCodeAt(0));
}
export function decodeBase64Url(data: string): string {
  try {
    return UTF8.decode(decodeBase64UrlBytes(data));
  } catch {
    return '';
  }
}
export function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === '=' &&
      i + 2 < unfolded.length &&
      /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16)); // number-ok: hex radix
      i += 2;
      continue;
    }
    const ch = unfolded.charCodeAt(i);
    if (ch < 0x80) {
      bytes.push(ch);
    } else {
      const encoded = new TextEncoder().encode(unfolded[i]!);
      for (const b of encoded) bytes.push(b);
    }
  }
  try {
    return UTF8.decode(new Uint8Array(bytes));
  } catch {
    return unfolded;
  }
}
function partHeader(part: Rec, headerName: string): string | undefined {
  const target = headerName.toLowerCase();
  for (const h of asRecs(part.headers)) {
    if (str(h.name)?.toLowerCase() === target && typeof h.value === 'string') {
      return h.value.trim();
    }
  }
  return undefined;
}
const ENTITIES: Readonly<Record<string, string>> = Object.fromEntries(
  'nbsp: |amp:&|lt:<|gt:>|quot:"|apos:\'|mdash:—|ndash:–|hellip:…|copy:©'
    .split('|')
    .map((p) => p.split(':') as [string, string]),
);
const MAX_CP = 0x10ffff; // number-ok: Unicode max scalar value
const MAX_TBL = 16; // number-ok: bounds nested layout-table flattening passes
export const decodeHtmlEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    const lo = code.toLowerCase();
    if (!lo.startsWith('#')) return ENTITIES[lo] ?? m;
    const hex = lo.startsWith('#x');
    const cp = Number.parseInt(lo.slice(hex ? 2 : 1), hex ? 16 : 10); // number-ok: hex/dec radix
    return Number.isFinite(cp) && cp >= 0 && cp <= MAX_CP ? String.fromCodePoint(cp) : m;
  });
const IMG_RE = /<img\b[^>]*\balt=(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
const stripInline = (f: string) =>
  decodeHtmlEntities(
    f.replace(IMG_RE, (_, a, b) => (a || b ? ` ${a || b} ` : '')).replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
const A_RE = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
const BLK_RE =
  /<(?:\/(?:p|div|h[1-6]|li|blockquote|pre|section|article|header|footer|table)|hr\b[^>]*\/?)>/gi;
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(
      A_RE,
      (_, d: string | undefined, q: string | undefined, u: string | undefined, inn: string) => {
        const [url, label] = [decodeHtmlEntities((d ?? q ?? u ?? '').trim()), stripInline(inn)];
        if (!url || url.startsWith('#') || /^javascript:/i.test(url)) return label;
        return !label || label === url || label.includes(url) ? url : `${label} (${url})`;
      },
    );
  const [trRe, cellRe] = [
    /<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi,
    /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi,
  ];
  for (let i = 0; i < MAX_TBL && /<tr\b/i.test(s); i += 1) {
    const next = s.replace(trRe, (_, row: string) => {
      const cells = [...row.matchAll(cellRe)].map((m) => m[1] ?? '');
      if (cells.length <= 1) return `\n${cells[0] ?? row}\n`;
      const cleaned = cells.map(stripInline).filter(Boolean);
      return cleaned.length ? `\n${cleaned.join(' | ')}\n` : '\n';
    });
    if (next === s) break;
    s = next;
  }
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(BLK_RE, '\n')
    .replace(/<[^>]+>/g, '');
  const lines = decodeHtmlEntities(s).replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function splitAddresses(raw: string): string[] {
  const out: string[] = [];
  let [cur, q, esc, d] = ['', false, false, 0];
  for (const ch of raw) {
    if (esc) [cur, esc] = [cur + ch, false];
    else if (ch === '\\' && q) [cur, esc] = [cur + ch, true];
    else if (ch === '"') [cur, q] = [cur + ch, !q];
    else if (!q && ch === ',' && d === 0) cur.trim() && out.push(cur.trim()), (cur = '');
    else {
      if (!q && (ch === '<' || (ch === '>' && d > 0))) d += ch === '<' ? 1 : -1;
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const unquote = (s: string) =>
  s
    .trim()
    .replace(/^"([\s\S]*)"$/, (_, i: string) => i.replace(/\\(["\\])/g, '$1'))
    .replace(/\s+/g, ' ')
    .trim();
export function parseAddresses(raw: string | undefined): Core.NormalizedSenderIdentity[] {
  if (!raw?.trim()) return [];
  const [out, seen] = [[] as Core.NormalizedSenderIdentity[], new Set<string>()];
  for (const tok of splitAddresses(raw)) {
    const ang = /^(.*?)<([^<>]+)>$/.exec(tok);
    const cmt = !ang ? /^([^\s@]+@[^\s@]+)\s*\(([^)]+)\)$/.exec(tok) : null;
    const value_norm = (ang ? ang[2] : cmt ? cmt[1] : tok)!.trim().toLowerCase();
    const name = unquote((ang ? ang[1] : cmt ? cmt[2] : '') ?? '');
    if (!value_norm || seen.has(value_norm)) continue;
    seen.add(value_norm);
    const display_name = name && name.toLowerCase() !== value_norm ? name : null;
    const name_source = display_name ? 'profile' : 'raw';
    out.push({ kind: 'email', value_norm, display_name, name_source });
  }
  return out;
}
const parseMsgIds = (raw: string | undefined): string[] => {
  if (!raw?.trim()) return [];
  const ang = [...raw.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]!.trim());
  const src = ang.length ? ang : raw.trim().split(/\s+/);
  return [...new Set(src.map((t) => t.replace(/^<|>$/g, '').trim()).filter(Boolean))];
};
const cleanMime = (v: unknown) =>
  str(v)?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
export const mediaKindForMime = (m: string): Core.MediaKind =>
  (['image', 'audio', 'video'] as const).find((k) => m.startsWith(`${k}/`)) ?? 'document';
type Att = {
  partId: string;
  idx: number;
  filename: string;
  mimeType: string;
  attachmentId: string;
  size?: number;
};
export function extractMimeParts(payload: Rec | null) {
  const [plain, html, attachments] = [[] as string[], [] as string[], [] as Att[]];
  const walk = (part: Rec | null): void => {
    if (!part) return;
    const [b, filename, mimeType] = [
      asRec(part.body),
      str(part.filename),
      cleanMime(part.mimeType),
    ];
    const attachmentId = str(b?.attachmentId);
    if (filename && attachmentId) {
      const [partId, idx, size] = [str(part.partId) ?? '', attachments.length, nnInt(b?.size)];
      attachments.push({ partId, idx, filename, mimeType, attachmentId, size });
    } else if (typeof b?.data === 'string' && b.data.trim()) {
      const rawTxt = decodeBase64Url(b.data);
      const cte = partHeader(part, 'content-transfer-encoding')?.toLowerCase();
      const txt =
        cte === 'quoted-printable' || (rawTxt.includes('=3D') && /=[0-9A-F]{2}/.test(rawTxt))
          ? decodeQuotedPrintable(rawTxt)
          : rawTxt;
      if (mimeType === 'text/plain' && txt.trim()) plain.push(txt);
      else if (mimeType === 'text/html' && txt.trim()) html.push(txt);
    }
    for (const c of asRecs(part.parts)) walk(c);
  };
  walk(payload);
  return { plain, html, attachments };
}
type Parts = ReturnType<typeof extractMimeParts>;
export const isSmallTextAttachment = (a: Att) =>
  /^(?:text\/|application\/json$)/.test(a.mimeType) && (a.size ?? 0) <= GMAIL_INLINE_TEXT_MAX_BYTES;
export const makeDeletedTombstone = (external_id: string, nowMs: number): Core.NormalizedItem => ({
  part: PART,
  external_id,
  media_kind: 'email',
  message_kind: 'message',
  status: 'deleted',
  body_text: null,
  saved_at: Math.trunc(nowMs),
});
export function normalizeMessage(
  msg: Rec,
  parts: Parts,
  owner: string,
  nowMs: number,
  attBodies: ReadonlyMap<string, string>,
) {
  const id = idStr(msg.id);
  if (!id) return null;
  const tid = idStr(msg.threadId);
  const lids = (
    Array.isArray(msg.labelIds) ? msg.labelIds.map(str).filter(Boolean) : []
  ) as string[];
  const hdr = new Map<string, string>();
  for (const h of asRecs(asRec(msg.payload)?.headers)) {
    const [k, v] = [str(h.name)?.toLowerCase(), typeof h.value === 'string' ? h.value.trim() : ''];
    if (k && v && !hdr.has(k)) hdr.set(k, v);
  }
  const g = (k: string) => hdr.get(k);
  const sub = str(g('subject'));
  const seenR = new Set<string>();
  const recips = [...parseAddresses(g('to')), ...parseAddresses(g('cc'))].filter(
    (r) => !seenR.has(r.value_norm) && (seenR.add(r.value_norm), true),
  );
  const fb =
    owner && (lids.includes('SENT') || lids.includes('DRAFT')) ? owner : 'unknown@gmail.invalid';
  const from: Core.NormalizedSenderIdentity = parseAddresses(g('from'))[0] ?? {
    kind: 'email',
    value_norm: fb,
    display_name: null,
    name_source: 'raw',
  };
  const sender = { identities: [from], is_from_me: Boolean(owner && from.value_norm === owner) };
  const replies = [...new Set([...parseMsgIds(g('in-reply-to')), ...parseMsgIds(g('references'))])];
  const rInt = idStr(msg.internalDate);
  const intMs =
    rInt !== undefined && Number.isFinite(Number(rInt)) ? Math.trunc(Number(rInt)) : null;
  const pDate = g('date') ? Date.parse(g('date')!) : Number.NaN;
  const dMs = Number.isFinite(pDate) ? Math.trunc(pDate) : null;
  const [authored_at, saved_at] = [dMs ?? intMs, intMs ?? dMs ?? Math.trunc(nowMs)];
  const plain = parts.plain.join('\n\n').replace(/\r\n?/g, '\n').trim();
  const snip = str(msg.snippet) ? decodeHtmlEntities(str(msg.snippet)!) : null;
  const body_text = plain || (parts.html.length ? htmlToText(parts.html.join('\n')) : '') || snip;
  const meta = compact({
    message_id: parseMsgIds(g('message-id'))[0],
    in_reply_to: str(g('in-reply-to')),
    references: str(g('references')),
    history_id: idStr(msg.historyId),
    size_estimate: nnInt(msg.sizeEstimate),
  });
  const cP = tid ? { conversation_external_id: tid } : {};
  const base = {
    part: PART,
    message_kind: 'message' as const,
    sender,
    authored_at,
    saved_at,
    status: 'live' as const,
    ...cP,
  };
  const used = new Set<string>();
  const attItems = parts.attachments.map((a): Core.NormalizedItem => {
    let key = a.partId || String(a.idx);
    while (used.has(key)) key = `${key}-${a.idx}`;
    used.add(key);
    const szP = a.size !== undefined ? { size_bytes: a.size } : {};
    const fP = lids.length ? { folder_external_ids: lids } : {};
    const metadata = compact({
      attachment_id: a.attachmentId,
      part_id: a.partId || undefined,
      mime_type: a.mimeType,
    });
    const attachment_ref = { mime_type: a.mimeType, filename: a.filename, ...szP };
    const [external_id, media_kind, title] = [
      `${id}:att:${key}`,
      mediaKindForMime(a.mimeType),
      a.filename,
    ];
    const body = attBodies.get(a.attachmentId) ?? null;
    return {
      ...base,
      ...fP,
      external_id,
      parent_external_id: id,
      media_kind,
      title,
      body_text: body,
      attachment_ref,
      metadata,
    };
  });
  const rP = replies.length ? { reply_to_external_ids: replies } : {};
  const recP = recips.length ? { recipients: recips } : {};
  const mP = Object.keys(meta).length ? { metadata: meta } : {};
  const canonical_url = `https://mail.google.com/mail/u/0/#all/${id}`;
  const email: Core.NormalizedItem = {
    ...base,
    ...rP,
    ...recP,
    ...mP,
    external_id: id,
    folder_external_ids: lids,
    media_kind: 'email',
    title: sub ?? null,
    canonical_url,
    body_text,
  };
  const participants = [from, ...recips.filter((r) => r.value_norm !== from.value_norm)];
  const title = sub ?? '(no subject)';
  const conversation: Core.NormalizedConversation | null = tid
    ? { external_id: tid, kind: 'thread', title, last_item_at: saved_at, participants }
    : null;
  return { items: [email, ...attItems], conversation };
}
