// Declarative SourceDescriptor and cost table for X (Plan section 9, P7, R3, R34).

import type { SourceDescriptor } from '@olympus/memory-core';

export const X_API_BASE_URL = 'https://api.x.com/2';
export const X_PART_BOOKMARKS = 'bookmarks';
export const X_SPEND_BUCKET = 'x.bookmarks';
export const X_COST_MICROUSD_BY_CALL = Object.freeze({
  owned_read: 1_000, // number-ok: X API v2 owned-account read price ($0.001/resource)
  post_lookup: 5_000, // number-ok: X API v2 post-read price ($0.005/post)
  user_read: 10_000, // number-ok: X API v2 user-read price ($0.010/user)
} as const);
export type XCallKind = keyof typeof X_COST_MICROUSD_BY_CALL;

export const X_RICH_TWEET_QUERY: Readonly<Record<string, string>> = Object.freeze({
  'tweet.fields':
    'id,text,author_id,created_at,lang,attachments,entities,note_tweet,' +
    'referenced_tweets,conversation_id',
  expansions:
    'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id',
  'user.fields': 'id,name,username',
  'media.fields': 'media_key,type,url,alt_text',
});

export const X_SOURCE_DESCRIPTOR: SourceDescriptor = Object.freeze<SourceDescriptor>({
  sourceId: 'x',
  displayName: 'X',
  logoSvg:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
    '<path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 ' +
    '7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 ' +
    '3.24H4.298Z"/></svg>',
  auth: {
    kind: 'oauth2',
    pkce: true,
    clientAuth: 'header',
    authUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    revocationUrl: 'https://api.x.com/2/oauth2/revoke',
    scopes: ['tweet.read', 'users.read', 'bookmark.read', 'offline.access'],
  },
  capabilities: {
    folders: true,
    conversations: false,
    labels: false,
    senders: true,
    media: true,
    children: false,
  },
  ruleGroupings: ['source', 'account', 'folder', 'person', 'item'],
  parts: [
    {
      partId: X_PART_BOOKMARKS,
      displayName: 'Bookmarks',
      recordKind: 'bookmark',
      freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      costModel: {
        kind: 'metered',
        bucket: X_SPEND_BUCKET,
        estimated_microusd_per_item: X_COST_MICROUSD_BY_CALL.owned_read,
        daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
      },
    },
  ],
});
