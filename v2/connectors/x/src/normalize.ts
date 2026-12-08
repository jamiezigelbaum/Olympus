// X API v2 response parsing and bookmark normalization (note_tweet full text,
// expanded links, quoted posts, author identities, folders, dead-stub tombstones).

import type {
  ConnectorAccountIdentity, NormalizedFolder, NormalizedItem,
  NormalizedSenderFact, NormalizedSenderIdentity,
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
const UNAVAILABLE_TAGS = [
  'resource-not-found', 'not-authorized-for-resource', 'not found', 'authorization',
];

export const asRec = (v: unknown): JsonRec | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonRec) : null;
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
export const idStr = (v: unknown): string | undefined =>
  str(v) ?? (typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
export const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const asRecs = (v: unknown): JsonRec[] =>
  Array.isArray(v) ? v.map(asRec).filter((r): r is JsonRec => r !== null) : [];
const nextTokenOf = (p: JsonRec): string | undefined => str(asRec(p.meta)?.next_token);
const indexRecs = (raw: unknown, keyOf: (r: JsonRec) => string | undefined): Map<string, JsonRec> =>
  new Map(asRecs(raw).flatMap((r): [string, JsonRec][] => (keyOf(r) ? [[keyOf(r)!, r]] : [])));

export function parseJsonRecord(bodyText: string): JsonRec | null {
  try {
    return asRec(bodyText.trim() ? JSON.parse(bodyText) : {});
  } catch {
    return null;
  }
}

export function parseUserIdentity(payload: JsonRec): ConnectorAccountIdentity | null {
  const data = asRec(payload.data);
  const id = data ? idStr(data.id) : undefined;
  return data && id
    ? {
        external_account_id: id,
        display_name: str(data.name) ?? (str(data.username) ? `@${str(data.username)}` : id),
      }
    : null;
}

export const parseFoldersPage = (p: JsonRec): { folders: NormalizedFolder[]; nextToken?: string } =>
  ({
    folders: asRecs(p.data).flatMap((r): NormalizedFolder[] =>
      idStr(r.id) && str(r.name)
        ? [{ external_id: idStr(r.id)!, grouping_kind: 'folder', name: str(r.name)! }] : []),
    nextToken: nextTokenOf(p),
  });

export const parseFolderPostIdsPage = (p: JsonRec): { postIds: string[]; nextToken?: string } => ({
  postIds: asRecs(p.data).map((r) => idStr(r.id)).filter((id): id is string => id !== undefined),
  nextToken: nextTokenOf(p),
});

export function parsePostsPage(payload: JsonRec): ParsedPostsPage {
  const inc = asRec(payload.includes);
  const posts = asRecs(payload.data).filter((r) => idStr(r.id) !== undefined);
  const present = new Set(posts.map((r) => idStr(r.id)!));
  const deletedIds = [...new Set(
    asRecs(payload.errors)
      .filter((e) => {
        const tag = `${str(e.type) ?? ''} ${str(e.title) ?? ''}`.toLowerCase();
        return !EXPANSION_PARAMS.has(str(e.parameter) ?? '') &&
          UNAVAILABLE_TAGS.some((t) => tag.includes(t));
      })
      .map((e) => idStr(e.resource_id ?? e.value))
      .filter((rid): rid is string => Boolean(rid && !present.has(rid))),
  )];
  return {
    posts, deletedIds, nextToken: nextTokenOf(payload),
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
    ...asRecs(asRec(note?.entities)?.urls), ...asRecs(asRec(post.entities)?.urls),
  ]) {
    const shortUrl = str(ent.url);
    const fullUrl = str(ent.unwound_url) ?? str(ent.expanded_url);
    if (!fullUrl) {
      continue;
    }
    if (shortUrl && text.includes(shortUrl)) {
      text = text.split(shortUrl).join(fullUrl);
    }
    if (!fullUrl.includes(`/status/${postId}`) && !urls.includes(fullUrl)) {
      urls.push(fullUrl);
    }
  }
  const missing = urls.filter((u) => !text.includes(u));
  return { text: missing.length > 0 ? [text, ...missing].filter(Boolean).join('\n') : text, urls };
}

export const makeTombstone = (
  postId: string, savedAt: number, folderIds: readonly string[] | undefined, reason: string,
): NormalizedItem => ({
  part: X_PART_BOOKMARKS, external_id: postId, media_kind: 'bookmark', message_kind: 'message',
  status: 'deleted', canonical_url: `https://x.com/i/web/status/${postId}`, body_text: null,
  saved_at: savedAt, saved_at_estimated: false,
  ...(folderIds !== undefined ? { folder_external_ids: [...folderIds] } : {}),
  metadata: { unavailable_reason: reason },
});

export function normalizeBookmarkPost(
  post: JsonRec, page: ParsedPostsPage, ownerUserId: string,
  savedAt: number, folderIds?: readonly string[],
): NormalizedItem {
  const postId = idStr(post.id)!;
  const expanded = expandTweetText(post, postId);
  let bodyText = expanded.text;
  let quotedAuthor: string | null = null;
  const urls = [...expanded.urls];
  const quotedId = idStr(asRecs(post.referenced_tweets).find((r) => str(r.type) === 'quoted')?.id);
  const qt = quotedId ? page.tweetsById.get(quotedId) : undefined;
  if (quotedId && qt) {
    const qa = idStr(qt.author_id) ? page.usersById.get(idStr(qt.author_id)!) : undefined;
    quotedAuthor = str(qa?.username)
      ? `@${str(qa?.username)}` : (str(qa?.name) ?? idStr(qt.author_id) ?? null);
    const qExp = expandTweetText(qt, quotedId);
    urls.push(...qExp.urls.filter((u) => !urls.includes(u)));
    if (qExp.text && !bodyText.includes(qExp.text)) {
      const qLine = `Quoted from ${quotedAuthor ?? 'quoted post'}: ${qExp.text}`;
      bodyText = bodyText ? `${bodyText}\n\n${qLine}` : qLine;
    }
  }
  const rawKeys = asRec(post.attachments)?.media_keys;
  const media = (Array.isArray(rawKeys) ? rawKeys : []).flatMap((rawKey) => {
    const m = str(rawKey) ? page.mediaByKey.get(str(rawKey)!) : undefined;
    return m ? [{
      media_key: str(m.media_key), type: str(m.type),
      url: str(m.url) ?? str(m.preview_image_url), alt_text: str(m.alt_text),
    }] : [];
  });
  if (!bodyText && media.length === 0) {
    return makeTombstone(postId, savedAt, folderIds, 'empty_stub');
  }
  const authorId = idStr(post.author_id);
  const author = authorId ? page.usersById.get(authorId) : undefined;
  const username = str(author?.username);
  const authorName = str(author?.name);
  const displayName = authorName ?? (username ? `@${username}` : null);
  const nameSource: 'profile' | 'raw' = authorName ? 'profile' : 'raw';
  const identities: NormalizedSenderIdentity[] = [
    ...(username ? [{ kind: 'handle' as const, value_norm: `@${username.toLowerCase()}`,
      display_name: displayName, name_source: nameSource }] : []),
    ...(authorId ? [{ kind: 'provider_id' as const, value_norm: authorId,
      display_name: displayName, name_source: nameSource }] : []),
  ];
  const sender: NormalizedSenderFact | undefined = identities.length > 0
    ? {
        identities, is_from_me: Boolean(ownerUserId && authorId === ownerUserId),
        ...(quotedAuthor ? { quoted_author: quotedAuthor } : {}),
      }
    : undefined;
  const title = authorName && username ? `${authorName} (@${username}) on X`
    : username ? `@${username} on X` : authorName ? `${authorName} on X` : `X bookmark ${postId}`;
  const createdMs = str(post.created_at) ? Date.parse(str(post.created_at)!) : Number.NaN;
  return {
    part: X_PART_BOOKMARKS, external_id: postId, media_kind: 'bookmark', message_kind: 'message',
    status: 'live', title, canonical_url: `https://x.com/i/web/status/${postId}`,
    body_text: bodyText, authored_at: Number.isFinite(createdMs) ? createdMs : null,
    saved_at: savedAt, saved_at_estimated: false,
    ...(sender ? { sender } : {}),
    ...(folderIds !== undefined ? { folder_external_ids: [...folderIds] } : {}),
    metadata: {
      ...(str(post.lang) ? { lang: str(post.lang) } : {}),
      ...(idStr(post.conversation_id) ? { conversation_id: idStr(post.conversation_id) } : {}),
      ...(quotedId ? { quoted_post_id: quotedId } : {}), ...(urls.length > 0 ? { urls } : {}),
      ...(media.length > 0 ? { media } : {}),
      ...(username ? { author_handle: `@${username}` } : {}),
      ...(authorName ? { author_name: authorName } : {}),
    },
  };
}
