// X API v2 response parsing and bookmark normalization (note_tweet full text,
// expanded links, quoted posts, author identities, folders, dead-stub tombstones).

import type * as Core from '@olympus/memory-core';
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
const UNAVAILABLE_TAGS = [
  'resource-not-found',
  'not-authorized-for-resource',
  'not found',
  'authorization',
];

export const asRec = (v: unknown): JsonRec | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonRec) : null;
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
export const idStr = (v: unknown): string | undefined =>
  str(v) ?? (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
export const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
export const asRecs = (v: unknown): JsonRec[] =>
  Array.isArray(v) ? v.map(asRec).filter((r): r is JsonRec => r !== null) : [];
export const asIds = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(idStr).filter((x): x is string => x !== undefined) : [];
export const nextTokenOf = (p: JsonRec): string | undefined => str(asRec(p.meta)?.next_token);
export const compact = (o: JsonRec): JsonRec =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const indexRecs = (raw: unknown, keyOf: (r: JsonRec) => string | undefined): Map<string, JsonRec> =>
  new Map(asRecs(raw).flatMap((r): [string, JsonRec][] => (keyOf(r) ? [[keyOf(r)!, r]] : [])));

export function parseJsonRecord(bodyText: string): JsonRec | null {
  try {
    return asRec(bodyText.trim() ? JSON.parse(bodyText) : {});
  } catch {
    return null;
  }
}

export function folderPayloadError(payload: JsonRec): string | null {
  if (!Array.isArray(payload.errors) || payload.errors.length === 0) return null;
  const first = asRec(payload.errors[0]);
  return str(first?.detail) ?? str(first?.title) ?? str(first?.type) ?? 'X folder API error';
}

export function parseUserIdentity(payload: JsonRec): Core.ConnectorAccountIdentity | null {
  const data = asRec(payload.data);
  const id = data ? idStr(data.id) : undefined;
  if (!data || !id) return null;
  const display_name = str(data.name) ?? (str(data.username) ? `@${str(data.username)}` : id);
  return { external_account_id: id, display_name };
}

export function parsePostsPage(payload: JsonRec): ParsedPostsPage {
  const inc = asRec(payload.includes);
  const posts = asRecs(payload.data).filter((r) => idStr(r.id) !== undefined);
  const present = new Set(posts.map((r) => idStr(r.id)!));
  const deleted = new Set<string>();
  for (const e of asRecs(payload.errors)) {
    const rid = idStr(e.resource_id ?? e.value);
    const tag = `${str(e.type) ?? ''} ${str(e.title) ?? ''}`.toLowerCase();
    const isExp = EXPANSION_PARAMS.has(str(e.parameter) ?? '');
    if (rid && !present.has(rid) && !isExp && UNAVAILABLE_TAGS.some((t) => tag.includes(t))) {
      deleted.add(rid);
    }
  }
  return {
    posts,
    deletedIds: [...deleted],
    nextToken: nextTokenOf(payload),
    usersById: indexRecs(inc?.users, (u) => idStr(u.id)),
    tweetsById: indexRecs(inc?.tweets, (t) => idStr(t.id)),
    mediaByKey: indexRecs(inc?.media, (m) => str(m.media_key)),
  };
}

function expandTweetText(post: JsonRec, postId: string): { text: string; urls: string[] } {
  const note = asRec(post.note_tweet);
  let text = str(note?.text) ?? str(post.text) ?? '';
  const urls: string[] = [];
  for (const ent of [
    ...asRecs(asRec(note?.entities)?.urls),
    ...asRecs(asRec(post.entities)?.urls),
  ]) {
    const shortUrl = str(ent.url);
    const fullUrl = str(ent.unwound_url) ?? str(ent.expanded_url);
    if (!fullUrl) continue;
    if (shortUrl && text.includes(shortUrl)) text = text.split(shortUrl).join(fullUrl);
    if (!fullUrl.includes(`/status/${postId}`) && !urls.includes(fullUrl)) urls.push(fullUrl);
  }
  const missing = urls.filter((u) => !text.includes(u));
  return { text: missing.length > 0 ? [text, ...missing].filter(Boolean).join('\n') : text, urls };
}

const baseItem = (postId: string, savedAt?: number, folderIds?: readonly string[]) => ({
  part: X_PART_BOOKMARKS,
  external_id: postId,
  media_kind: 'bookmark' as const,
  message_kind: 'message' as const,
  canonical_url: `https://x.com/i/web/status/${postId}`,
  ...(savedAt !== undefined ? { saved_at: savedAt, saved_at_estimated: false } : {}),
  ...(folderIds !== undefined ? { folder_external_ids: [...folderIds] } : {}),
});

export const makeTombstone = (
  postId: string,
  savedAt: number | undefined,
  folderIds: readonly string[] | undefined,
  reason: string,
): Core.NormalizedItem =>
  ({
    ...baseItem(postId, savedAt, folderIds),
    status: 'deleted',
    body_text: null,
    metadata: { unavailable_reason: reason },
  }) as Core.NormalizedItem;

export function normalizeBookmarkPost(
  post: JsonRec,
  page: ParsedPostsPage,
  ownerUserId: string,
  savedAt?: number,
  folderIds?: readonly string[],
): Core.NormalizedItem {
  const postId = idStr(post.id)!;
  let { text: bodyText, urls } = expandTweetText(post, postId);
  let quotedAuthor: string | null = null;
  const quotedId = idStr(asRecs(post.referenced_tweets).find((r) => str(r.type) === 'quoted')?.id);
  const qt = quotedId ? page.tweetsById.get(quotedId) : undefined;
  if (quotedId && qt) {
    const qa = idStr(qt.author_id) ? page.usersById.get(idStr(qt.author_id)!) : undefined;
    quotedAuthor = str(qa?.username)
      ? `@${str(qa?.username)}`
      : (str(qa?.name) ?? idStr(qt.author_id) ?? null);
    const qExp = expandTweetText(qt, quotedId);
    urls = [...urls, ...qExp.urls.filter((u) => !urls.includes(u))];
    if (qExp.text && !bodyText.includes(qExp.text)) {
      const qLine = `Quoted from ${quotedAuthor ?? 'quoted post'}: ${qExp.text}`;
      bodyText = bodyText ? `${bodyText}\n\n${qLine}` : qLine;
    }
  }
  const media = asIds(asRec(post.attachments)?.media_keys).flatMap((k) => {
    const m = page.mediaByKey.get(k);
    if (!m) return [];
    const url = str(m.url) ?? str(m.preview_image_url);
    return [{ media_key: str(m.media_key), type: str(m.type), url, alt_text: str(m.alt_text) }];
  });
  if (!bodyText && media.length === 0)
    return makeTombstone(postId, savedAt, folderIds, 'empty_stub');
  const authorId = idStr(post.author_id);
  const author = authorId ? page.usersById.get(authorId) : undefined;
  const username = str(author?.username);
  const authorName = str(author?.name);
  const displayName = authorName ?? (username ? `@${username}` : null);
  const mkId = (
    kind: 'handle' | 'provider_id',
    value_norm: string,
  ): Core.NormalizedSenderIdentity => ({
    kind,
    value_norm,
    display_name: displayName,
    name_source: authorName ? 'profile' : 'raw',
  });
  const identities = [
    ...(username ? [mkId('handle', `@${username.toLowerCase()}`)] : []),
    ...(authorId ? [mkId('provider_id', authorId)] : []),
  ];
  const is_from_me = Boolean(ownerUserId && authorId === ownerUserId);
  const sender: Core.NormalizedSenderFact | undefined =
    identities.length > 0
      ? { identities, is_from_me, ...(quotedAuthor ? { quoted_author: quotedAuthor } : {}) }
      : undefined;
  const label = authorName && username ? `${authorName} (@${username})` : (displayName ?? '');
  const createdMs = str(post.created_at) ? Date.parse(str(post.created_at)!) : Number.NaN;
  return {
    ...baseItem(postId, savedAt, folderIds),
    status: 'live',
    title: label ? `${label} on X` : `X bookmark ${postId}`,
    body_text: bodyText,
    authored_at: Number.isFinite(createdMs) ? createdMs : null,
    ...(sender ? { sender } : {}),
    metadata: compact({
      lang: str(post.lang),
      conversation_id: idStr(post.conversation_id),
      quoted_post_id: quotedId,
      urls: urls.length > 0 ? urls : undefined,
      media: media.length > 0 ? media : undefined,
      author_handle: username ? `@${username}` : undefined,
      author_name: authorName,
    }),
  } as Core.NormalizedItem;
}
