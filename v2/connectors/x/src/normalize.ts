// X API v2 response parsing and bookmark normalization (note_tweet full text,
// expanded links, quoted posts, author identities, folders, dead-stub tombstones).

import type {
  ConnectorAccountIdentity, NormalizedFolder, NormalizedItem, NormalizedSenderFact, NormalizedSenderIdentity,
} from '@olympus/memory-core';
import { X_PART_BOOKMARKS } from './descriptor.ts';

export type JsonRec = Readonly<Record<string, unknown>>;
export interface ParsedPostsPage {
  readonly posts: readonly JsonRec[];
  readonly usersById: ReadonlyMap<string, JsonRec>;
  readonly tweetsById: ReadonlyMap<string, JsonRec>;
  readonly mediaByKey: ReadonlyMap<string, JsonRec>;
  readonly deletedIds: readonly string[];
  readonly nextToken?: string;
}

const EXPANSION_PARAMS = new Set(['referenced_tweets.id', 'author_id', 'attachments.media_keys']);
export const asRec = (v: unknown): JsonRec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonRec) : null);
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
export const idStr = (v: unknown): string | undefined => str(v) ?? (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const asRecs = (v: unknown): JsonRec[] => (Array.isArray(v) ? v.map(asRec).filter((r): r is JsonRec => r !== null) : []);
const nextTokenOf = (p: JsonRec): string | undefined => str(asRec(p.meta)?.next_token);

export function parseJsonRecord(bodyText: string): JsonRec | null {
  try { return asRec(bodyText.trim() ? JSON.parse(bodyText) : {}); } catch { return null; }
}

export function parseUserIdentity(payload: JsonRec): ConnectorAccountIdentity | null {
  const data = asRec(payload.data), id = data ? idStr(data.id) : undefined;
  if (!data || !id) return null;
  const username = str(data.username);
  return { external_account_id: id, display_name: str(data.name) ?? (username ? `@${username}` : id) };
}

export function parseFoldersPage(payload: JsonRec): { folders: NormalizedFolder[]; nextToken?: string } {
  const folders = asRecs(payload.data)
    .map((r) => ({ id: idStr(r.id), name: str(r.name) }))
    .filter((f): f is { id: string; name: string } => Boolean(f.id && f.name))
    .map((f): NormalizedFolder => ({ external_id: f.id, grouping_kind: 'folder', name: f.name }));
  return { folders, nextToken: nextTokenOf(payload) };
}

export function parseFolderPostIdsPage(payload: JsonRec): { postIds: string[]; nextToken?: string } {
  return { postIds: asRecs(payload.data).map((r) => idStr(r.id)).filter((id): id is string => id !== undefined), nextToken: nextTokenOf(payload) };
}

export function parsePostsPage(payload: JsonRec): ParsedPostsPage {
  const usersById = new Map<string, JsonRec>(), tweetsById = new Map<string, JsonRec>(), mediaByKey = new Map<string, JsonRec>();
  const inc = asRec(payload.includes);
  if (inc) {
    for (const u of asRecs(inc.users)) { const id = idStr(u.id); if (id) usersById.set(id, u); }
    for (const t of asRecs(inc.tweets)) { const id = idStr(t.id); if (id) tweetsById.set(id, t); }
    for (const m of asRecs(inc.media)) { const k = str(m.media_key); if (k) mediaByKey.set(k, m); }
  }
  const posts = asRecs(payload.data).filter((r) => idStr(r.id) !== undefined);
  const presentIds = new Set(posts.map((r) => idStr(r.id)!)), deletedIds: string[] = [], seenDel = new Set<string>();
  for (const err of asRecs(payload.errors)) {
    const param = str(err.parameter);
    if (param && EXPANSION_PARAMS.has(param)) continue;
    const tag = `${str(err.type) ?? ''} ${str(err.title) ?? ''}`.toLowerCase();
    const unavailable = tag.includes('resource-not-found') || tag.includes('not-authorized-for-resource') || tag.includes('not found') || tag.includes('authorization');
    const rid = idStr(err.resource_id ?? err.value);
    if (unavailable && rid && !presentIds.has(rid) && !seenDel.has(rid)) { seenDel.add(rid); deletedIds.push(rid); }
  }
  return { posts, usersById, tweetsById, mediaByKey, deletedIds, nextToken: nextTokenOf(payload) };
}

function expandTweetText(post: JsonRec, postId: string): { text: string; urls: string[] } {
  const note = asRec(post.note_tweet);
  let text = str(note?.text) ?? str(post.text) ?? '';
  const entities = [...asRecs(asRec(note?.entities)?.urls), ...asRecs(asRec(post.entities)?.urls)];
  const urls: string[] = [], seen = new Set<string>();
  for (const ent of entities) {
    const shortUrl = str(ent.url);
    const fullUrl = str(ent.unwound_url) ?? str(ent.expanded_url);
    if (!fullUrl) continue;
    if (shortUrl && text.includes(shortUrl)) text = text.split(shortUrl).join(fullUrl);
    if (!fullUrl.includes(`/status/${postId}`) && !seen.has(fullUrl)) { seen.add(fullUrl); urls.push(fullUrl); }
  }
  for (const u of urls) if (!text.includes(u)) text = text ? `${text}\n${u}` : u;
  return { text, urls };
}

export function makeTombstone(postId: string, savedAt: number, folderIds: readonly string[] | undefined, reason: string): NormalizedItem {
  return {
    part: X_PART_BOOKMARKS, external_id: postId, media_kind: 'bookmark', message_kind: 'message', status: 'deleted',
    canonical_url: `https://x.com/i/web/status/${postId}`, body_text: null, saved_at: savedAt, saved_at_estimated: false,
    ...(folderIds !== undefined ? { folder_external_ids: [...folderIds] } : {}),
    metadata: { unavailable_reason: reason },
  };
}

export function normalizeBookmarkPost(
  post: JsonRec, page: ParsedPostsPage, ownerUserId: string, savedAt: number, folderIds?: readonly string[],
): NormalizedItem {
  const postId = idStr(post.id)!;
  const expanded = expandTweetText(post, postId);
  let bodyText = expanded.text, quotedAuthor: string | null = null;
  const urls = [...expanded.urls];
  const quotedId = idStr(asRecs(post.referenced_tweets).find((r) => str(r.type) === 'quoted')?.id);
  const qt = quotedId ? page.tweetsById.get(quotedId) : undefined;
  if (quotedId && qt) {
    const qaId = idStr(qt.author_id);
    const qa = qaId ? page.usersById.get(qaId) : undefined;
    quotedAuthor = str(qa?.username) ? `@${str(qa?.username)}` : str(qa?.name) ?? qaId ?? null;
    const qExp = expandTweetText(qt, quotedId);
    for (const u of qExp.urls) if (!urls.includes(u)) urls.push(u);
    if (qExp.text && !bodyText.includes(qExp.text)) {
      const qLine = `Quoted from ${quotedAuthor ?? 'quoted post'}: ${qExp.text}`;
      bodyText = bodyText ? `${bodyText}\n\n${qLine}` : qLine;
    }
  }
  const rawKeys = asRec(post.attachments)?.media_keys;
  const media = (Array.isArray(rawKeys) ? rawKeys.map(str).filter((k): k is string => k !== undefined) : [])
    .map((k) => page.mediaByKey.get(k))
    .filter((m): m is JsonRec => m !== undefined)
    .map((m) => ({ media_key: str(m.media_key), type: str(m.type), url: str(m.url) ?? str(m.preview_image_url), alt_text: str(m.alt_text) }));
  if (!bodyText && media.length === 0) return makeTombstone(postId, savedAt, folderIds, 'empty_stub');

  const authorId = idStr(post.author_id), author = authorId ? page.usersById.get(authorId) : undefined;
  const username = str(author?.username), authorName = str(author?.name);
  const displayName = authorName ?? (username ? `@${username}` : null), nameSource = authorName ? 'profile' : 'raw';
  const identities: NormalizedSenderIdentity[] = [];
  if (username) identities.push({ kind: 'handle', value_norm: `@${username.toLowerCase()}`, display_name: displayName, name_source: nameSource });
  if (authorId) identities.push({ kind: 'provider_id', value_norm: authorId, display_name: displayName, name_source: nameSource });
  const sender: NormalizedSenderFact | undefined = identities.length > 0
    ? { identities, is_from_me: Boolean(ownerUserId && authorId === ownerUserId), ...(quotedAuthor ? { quoted_author: quotedAuthor } : {}) }
    : undefined;
  const title = authorName && username ? `${authorName} (@${username}) on X` : username ? `@${username} on X` : authorName ? `${authorName} on X` : `X bookmark ${postId}`;
  const createdMs = str(post.created_at) ? Date.parse(str(post.created_at)!) : Number.NaN;
  const lang = str(post.lang), conversationId = idStr(post.conversation_id);
  return {
    part: X_PART_BOOKMARKS, external_id: postId, media_kind: 'bookmark', message_kind: 'message', status: 'live',
    title, canonical_url: `https://x.com/i/web/status/${postId}`, body_text: bodyText,
    authored_at: Number.isFinite(createdMs) ? createdMs : null, saved_at: savedAt, saved_at_estimated: false,
    ...(sender ? { sender } : {}),
    ...(folderIds !== undefined ? { folder_external_ids: [...folderIds] } : {}),
    metadata: {
      ...(lang ? { lang } : {}), ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(quotedId ? { quoted_post_id: quotedId } : {}), ...(urls.length > 0 ? { urls } : {}),
      ...(media.length > 0 ? { media } : {}), ...(username ? { author_handle: `@${username}` } : {}),
      ...(authorName ? { author_name: authorName } : {}),
    },
  };
}
