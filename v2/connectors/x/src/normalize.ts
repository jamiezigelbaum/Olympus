// X API v2 response parsing and bookmark/post normalization.
import * as Core from '@olympus/memory-core';

export type Rec = Readonly<Record<string, unknown>>;
type Item = Core.NormalizedItem;
type Page = ReturnType<typeof parsePostsPage>;
type MediaInfo = {
  readonly media_key?: string;
  readonly type?: string;
  readonly url?: string;
  readonly alt_text?: string;
};
const EXP = new Set([
  'referenced_tweets.id',
  'author_id',
  'attachments.media_keys',
  'referenced_tweets.id.attachments.media_keys',
]);
const UNAVAIL = ['resource-not-found', 'not-authorized-for-resource', 'not found', 'authorization'];
const ALT_TITLE_MAX_CHARS = 80; // number-ok: concise child attachment title snippet cap
const isRec = (v: unknown): v is Rec => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const asRec = (v: unknown) => (isRec(v) ? v : null);
export const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const idStr = (v: unknown) => str(v) ?? (num(v) !== null ? String(v) : undefined);
export const asRecs = (v: unknown) => (Array.isArray(v) ? v.filter(isRec) : []);
export const asIds = (v: unknown) =>
  (Array.isArray(v) ? v.map(idStr).filter(Boolean) : []) as string[];
export const nextTok = (p: Rec) => str(asRec(p.meta)?.next_token);
export const compact = (o: Rec) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const idx = (raw: unknown, k: string) =>
  new Map(asRecs(raw).flatMap((r): [string, Rec][] => (idStr(r[k]) ? [[idStr(r[k])!, r]] : [])));
export function parseJson(body: string) {
  try {
    return asRec(body.trim() ? JSON.parse(body) : {});
  } catch {
    return null;
  }
}
export function parseUser(p: Rec): Core.ConnectorAccountIdentity | null {
  const d = asRec(p.data);
  const [id, n, u] = [idStr(d?.id), str(d?.name), str(d?.username)];
  if (!d || !id) return null;
  const display_name = n && u ? `${n} (@${u})` : u ? `@${u}` : (n ?? id);
  return { external_account_id: id, display_name };
}
export function parsePostsPage(p: Rec) {
  const inc = asRec(p.includes);
  const posts = asRecs(p.data).filter((r) => idStr(r.id) !== undefined);
  const seen = new Set(posts.map((r) => idStr(r.id)!));
  const del = new Set<string>();
  for (const e of asRecs(p.errors)) {
    const rid = idStr(e.resource_id ?? e.value);
    const tag = `${str(e.type) ?? ''} ${str(e.title) ?? ''}`.toLowerCase();
    const ok = rid && !seen.has(rid) && !EXP.has(str(e.parameter) ?? '');
    if (ok && UNAVAIL.some((t) => tag.includes(t))) del.add(rid);
  }
  const [users, tweets] = [idx(inc?.users, 'id'), idx(inc?.tweets, 'id')];
  const media = idx(inc?.media, 'media_key');
  return { posts, deletedIds: [...del], nextToken: nextTok(p), users, tweets, media };
}
function expandText(post: Rec, id: string) {
  const note = asRec(post.note_tweet);
  let text = str(note?.text) ?? str(post.text) ?? '';
  const urls: string[] = [];
  const ents = [...asRecs(asRec(note?.entities)?.urls), ...asRecs(asRec(post.entities)?.urls)];
  for (const e of ents) {
    const [s, f] = [str(e.url), str(e.unwound_url) ?? str(e.expanded_url)];
    if (!f) continue;
    if (s && text.includes(s)) text = text.split(s).join(f);
    if (!f.includes(`/status/${id}`) && !urls.includes(f)) urls.push(f);
  }
  const extra = urls.filter((u) => !text.includes(u));
  return { text: extra.length ? [text, ...extra].filter(Boolean).join('\n') : text, urls };
}
function authorLabel(authorId: string | undefined, page: Page): string | null {
  if (!authorId) return null;
  const user = page.users.get(authorId);
  const u = str(user?.username);
  return u ? `@${u}` : (str(user?.name) ?? authorId);
}
function collectMedia(posts: readonly (Rec | undefined)[], page: Page): MediaInfo[] {
  const seen = new Set<string>();
  const out: MediaInfo[] = [];
  for (const p of posts) {
    if (!p) continue;
    for (const k of asIds(asRec(p.attachments)?.media_keys)) {
      if (seen.has(k)) continue;
      const m = page.media.get(k);
      if (!m) continue;
      seen.add(k);
      const url = str(m.url) ?? str(m.preview_image_url);
      out.push(
        compact({
          media_key: str(m.media_key) ?? k,
          type: str(m.type),
          url,
          alt_text: str(m.alt_text),
        }) as MediaInfo,
      );
    }
  }
  return out;
}
function inferMediaFile(url: string, mediaKey: string): { mime_type: string; filename: string } {
  let pathname = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }
  if (pathname.endsWith('.png')) return { mime_type: 'image/png', filename: `${mediaKey}.png` };
  if (pathname.endsWith('.webp')) return { mime_type: 'image/webp', filename: `${mediaKey}.webp` };
  if (pathname.endsWith('.gif')) return { mime_type: 'image/gif', filename: `${mediaKey}.gif` };
  return { mime_type: 'image/jpeg', filename: `${mediaKey}.jpg` };
}
const BASE = {
  part: 'bookmarks',
  media_kind: 'bookmark',
  message_kind: 'message',
  saved_at_estimated: true,
} as const;
function mkItem(id: string, ts: number, rest: Partial<Item>): Item {
  const canonical_url = `https://x.com/i/web/status/${id}`;
  return { ...BASE, external_id: id, canonical_url, saved_at: ts, ...rest };
}
export const makeTombstone = (
  id: string,
  ts: number,
  reason: string,
  part: 'bookmarks' | 'posts' = 'bookmarks',
) =>
  mkItem(id, ts, {
    part,
    media_kind: part === 'posts' ? 'text' : 'bookmark',
    status: 'deleted',
    body_text: null,
    metadata: { unavailable_reason: reason },
  });
export function normalizePostItems(
  post: Rec,
  page: Page,
  ownerId: string,
  ts: number,
  part: 'bookmarks' | 'posts' = 'bookmarks',
  httpSpec?: Core.SourceHttpSpec,
): Item[] {
  const id = idStr(post.id)!;
  let { text: body_text, urls } = expandText(post, id);
  const refs = asRecs(post.referenced_tweets);
  const rtId = idStr(refs.find((r) => str(r.type) === 'retweeted')?.id);
  const replyId = idStr(refs.find((r) => str(r.type) === 'replied_to')?.id);
  const qId = idStr(refs.find((r) => str(r.type) === 'quoted')?.id);
  const postKind = rtId ? 'repost' : replyId ? 'reply' : qId ? 'quote' : 'post';

  const rt = rtId ? page.tweets.get(rtId) : undefined;
  const rtAuthor = rt ? authorLabel(idStr(rt.author_id), page) : null;
  if (rtId && rt) {
    const r = expandText(rt, rtId);
    urls = [...urls, ...r.urls.filter((u) => !urls.includes(u))];
    if (r.text) {
      body_text = rtAuthor ? `Reposted from ${rtAuthor}: ${r.text}` : r.text;
    }
  }

  const parentTweet = replyId ? page.tweets.get(replyId) : undefined;
  const replyAuthor = parentTweet ? authorLabel(idStr(parentTweet.author_id), page) : null;
  if (replyId && parentTweet) {
    const p = expandText(parentTweet, replyId);
    urls = [...urls, ...p.urls.filter((u) => !urls.includes(u))];
    if (p.text && !body_text.includes(p.text)) {
      const line = `In reply to ${replyAuthor ?? 'parent post'}: ${p.text}`;
      body_text = body_text ? `${body_text}\n\n${line}` : line;
    }
  }

  let qAuthor: string | null = null;
  const qt = qId ? page.tweets.get(qId) : undefined;
  if (qId && qt) {
    qAuthor = authorLabel(idStr(qt.author_id), page);
    const q = expandText(qt, qId);
    urls = [...urls, ...q.urls.filter((u) => !urls.includes(u))];
    if (q.text && !body_text.includes(q.text)) {
      const line = `Quoted from ${qAuthor ?? 'quoted post'}: ${q.text}`;
      body_text = body_text ? `${body_text}\n\n${line}` : line;
    }
  }

  const media = collectMedia([post, rt, qt], page);
  for (const m of media) {
    if (m.alt_text && !body_text.includes(m.alt_text)) {
      const altLine = `[Image alt text: ${m.alt_text}]`;
      body_text = body_text ? `${body_text}\n\n${altLine}` : altLine;
    }
  }
  if (!body_text && !media.length) return [makeTombstone(id, ts, 'empty_stub', part)];

  const aid = idStr(post.author_id);
  const a = aid ? page.users.get(aid) : undefined;
  const [u, n] = [str(a?.username), str(a?.name)];
  const [dn, ns] = [n ?? (u ? `@${u}` : null), (n ? 'profile' : 'raw') as 'profile' | 'raw'];
  const ids: Core.NormalizedSenderIdentity[] = [];
  const add = (kind: 'handle' | 'provider_id', value_norm?: string) =>
    value_norm && ids.push({ kind, value_norm, display_name: dn, name_source: ns });
  add('handle', u && `@${u.toLowerCase()}`);
  add('provider_id', aid);
  const qp = qAuthor ? { quoted_author: qAuthor } : {};
  const fp = rtAuthor ? { forwarded_from: rtAuthor } : {};
  const isMe = Boolean(ownerId && aid === ownerId);
  const sender = ids.length ? { identities: ids, is_from_me: isMe, ...fp, ...qp } : undefined;
  const label = n && u ? `${n} (@${u})` : (dn ?? '');
  const created = str(post.created_at) ? Date.parse(str(post.created_at)!) : Number.NaN;
  const authored_at = Number.isFinite(created) ? created : null;
  const isPosts = part === 'posts';
  const saved_at = isPosts ? (authored_at ?? ts) : ts;
  const saved_at_estimated = isPosts ? authored_at === null : true;
  const media_kind: 'text' | 'bookmark' = isPosts ? 'text' : 'bookmark';
  const title =
    rtAuthor && label
      ? `${label} reposted ${rtAuthor} on X`
      : replyAuthor && label && isPosts
        ? `${label} replied to ${replyAuthor} on X`
        : label
          ? `${label} on X`
          : isPosts
            ? `X post ${id}`
            : `X bookmark ${id}`;
  const metadata = compact({
    lang: str(post.lang),
    conversation_id: idStr(post.conversation_id),
    post_kind: postKind,
    reposted_post_id: rtId,
    reposted_author: rtAuthor ?? undefined,
    replied_to_post_id: replyId,
    replied_to_author: replyAuthor ?? undefined,
    quoted_post_id: qId,
    urls: urls.length ? urls : undefined,
    media: media.length ? media : undefined,
    author_handle: u ? `@${u}` : undefined,
    author_name: n,
  });
  const sP = sender ? { sender } : {};
  const parent = mkItem(id, saved_at, {
    part,
    media_kind,
    saved_at_estimated,
    status: 'live',
    title,
    body_text,
    authored_at,
    ...sP,
    metadata,
  });
  const out: Item[] = [parent];
  if (httpSpec) {
    for (const m of media) {
      if (!m.url || !m.media_key) continue;
      if (!Core.checkConnectorUrl(httpSpec, m.url).ok) continue;
      const { mime_type, filename } = inferMediaFile(m.url, m.media_key);
      const kindLabel = m.type === 'video' ? 'video preview' : (m.type ?? 'image');
      const altSnippet = m.alt_text ? m.alt_text.slice(0, ALT_TITLE_MAX_CHARS) : undefined;
      out.push({
        part,
        external_id: `${id}:media:${m.media_key}`,
        parent_external_id: id,
        media_kind: 'image',
        message_kind: 'message',
        title: altSnippet ? `${title} — ${altSnippet}` : `${title} (${kindLabel})`,
        body_text: m.alt_text ?? null,
        canonical_url: `https://x.com/i/web/status/${id}`,
        authored_at,
        saved_at,
        saved_at_estimated,
        status: 'live',
        ...sP,
        attachment_ref: { url: m.url, mime_type, filename },
        metadata: compact({
          media_key: m.media_key,
          media_type: m.type,
          alt_text: m.alt_text,
        }),
      });
    }
  }
  return out;
}
export function normalizePost(
  post: Rec,
  page: Page,
  ownerId: string,
  ts: number,
  part: 'bookmarks' | 'posts' = 'bookmarks',
) {
  return normalizePostItems(post, page, ownerId, ts, part)[0]!;
}
