// X API v2 response parsing and bookmark normalization.
import type * as Core from '@olympus/memory-core';

export type Rec = Readonly<Record<string, unknown>>;
type Item = Core.NormalizedItem;
type Page = ReturnType<typeof parsePostsPage>;
const EXP = new Set(['referenced_tweets.id', 'author_id', 'attachments.media_keys']);
const UNAVAIL = ['resource-not-found', 'not-authorized-for-resource', 'not found', 'authorization'];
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
  const [id, u] = [idStr(d?.id), str(d?.username)];
  if (!d || !id) return null;
  return { external_account_id: id, display_name: str(d.name) ?? (u ? `@${u}` : id) };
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
    status: 'deleted',
    body_text: null,
    metadata: { unavailable_reason: reason },
  });
export function normalizePost(
  post: Rec,
  page: Page,
  ownerId: string,
  ts: number,
  part: 'bookmarks' | 'posts' = 'bookmarks',
) {
  const id = idStr(post.id)!;
  let { text: body_text, urls } = expandText(post, id);
  let qAuthor: string | null = null;
  const qId = idStr(asRecs(post.referenced_tweets).find((r) => str(r.type) === 'quoted')?.id);
  const qt = qId ? page.tweets.get(qId) : undefined;
  if (qId && qt) {
    const qa = idStr(qt.author_id) ? page.users.get(idStr(qt.author_id)!) : undefined;
    const qu = str(qa?.username);
    qAuthor = qu ? `@${qu}` : (str(qa?.name) ?? idStr(qt.author_id) ?? null);
    const q = expandText(qt, qId);
    urls = [...urls, ...q.urls.filter((u) => !urls.includes(u))];
    if (q.text && !body_text.includes(q.text)) {
      const line = `Quoted from ${qAuthor ?? 'quoted post'}: ${q.text}`;
      body_text = body_text ? `${body_text}\n\n${line}` : line;
    }
  }
  const media = asIds(asRec(post.attachments)?.media_keys).flatMap((k) => {
    const m = page.media.get(k);
    if (!m) return [];
    const url = str(m.url) ?? str(m.preview_image_url);
    return [{ media_key: str(m.media_key), type: str(m.type), url, alt_text: str(m.alt_text) }];
  });
  if (!body_text && !media.length) return makeTombstone(id, ts, 'empty_stub', part);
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
  const isMe = Boolean(ownerId && aid === ownerId);
  const sender = ids.length ? { identities: ids, is_from_me: isMe, ...qp } : undefined;
  const label = n && u ? `${n} (@${u})` : (dn ?? '');
  const created = str(post.created_at) ? Date.parse(str(post.created_at)!) : Number.NaN;
  const title = label ? `${label} on X` : `X bookmark ${id}`;
  const authored_at = Number.isFinite(created) ? created : null;
  const metadata = compact({
    lang: str(post.lang),
    conversation_id: idStr(post.conversation_id),
    quoted_post_id: qId,
    urls: urls.length ? urls : undefined,
    media: media.length ? media : undefined,
    author_handle: u ? `@${u}` : undefined,
    author_name: n,
  });
  const sP = sender ? { sender } : {};
  return mkItem(id, ts, { part, status: 'live', title, body_text, authored_at, ...sP, metadata });
}
