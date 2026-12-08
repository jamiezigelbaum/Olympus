# X Provider Notes (`v2/connectors/x/`)

Source ID: `x` (display name `X`, first part `bookmarks`; future `posts` part shares the same OAuth 2.0 sign-in). Lessons carried from v1 (`olympus-v1/src/workers/x-bookmarks/` and `src/core/connect.ts`) and X API v2 documentation.

## Auth, Scopes, and Identity
- **OAuth 2.0 + PKCE (declarative, handled by spine):**
  - Authorize: `https://x.com/i/oauth2/authorize`
  - Token: `https://api.x.com/2/oauth2/token`
  - Revoke: `https://api.x.com/2/oauth2/revoke`
  - Client auth: HTTP Basic header (`clientAuth: 'header'`) for confidential X apps, PKCE required (`pkce: true`).
  - Scopes (matching v1): `tweet.read`, `users.read`, `bookmark.read`, `offline.access`.
  - **Refresh-token rotation quirk:** X rotates refresh tokens on every refresh; a concurrent refresh revokes the live session. The spine's per-account refresh lock prevents races, and the connector never handles credentials.
- **Identity:** `GET https://api.x.com/2/users/me?user.fields=id,name,username` returns the immutable numeric user ID (`data.id`) used in all `/2/users/{id}/...` paths. Cached in `cursor.user_id` after first resolution.

## Endpoints and Paging
- **Bookmarks list:** `GET /2/users/{id}/bookmarks` (`max_results` up to 100, forward paging via `meta.next_token` -> `pagination_token`). Unlike `/2/users/{id}/tweets`, bookmarks do **not** support `since_id`, so incremental sync stops paging once `CONNECTOR_OVERLAP_STOP_ITEMS` (5) contiguous known external IDs are seen.
- **Bookmark folders:** `GET /2/users/{id}/bookmarks/folders` (paginated) lists `{ id, name }`.
- **Folder memberships:** `GET /2/users/{id}/bookmarks/folders/{folder_id}` (paginated) returns post IDs only (no tweet fields). Synced on first run and then once per `SYNC_INTERVAL_DAILY_MS` (24 h) so `on_ask` head checks stay cheap.
- **Post lookup (dead-stub / folder-only recovery):** `GET /2/tweets?ids=...` (up to 100 IDs) resolves unseen folder IDs and surfaces unavailable posts in `errors[]`.

## Rate Limits and Pay-Per-Use Pricing
- **Rate limits:** 15-minute per-user windows: **180 req/15 min** on `/2/users/{id}/bookmarks` and **50 req/15 min** per folder endpoint (`/2/users/{id}/bookmarks/folders` and `/2/users/{id}/bookmarks/folders/{folder_id}`; headers `x-rate-limit-limit`, `x-rate-limit-remaining`, `x-rate-limit-reset`). On `rate_limited` (429) or `auth_expired` (401), the connector stops and returns that typed outcome; any completed pages already emitted persist `phase`, `next_token`, `walk_anchor_ms`, `walk_offset`, `lookup_ids`, and pending folder deltas in the cursor for lossless resume.
- **Pricing (Plan P7 / R3 / R34):** Owned-account bookmark and folder reads on an owner-registered app bill at **$0.001 per returned resource** (`1_000` microUSD/item), while post lookups (`GET /2/tweets?ids=...`) bill at the post-read rate of **$0.005 per returned post** (`5_000` microUSD/post). X documents same-day UTC deduplication as a **soft guarantee** (not a hard guarantee, so conservative spend tracking accounts for every returned resource). Freshness is `on_ask` + `SYNC_INTERVAL_DAILY_MS` (~$0.01/check + ~$0.01/day scheduled, <= $0.25/day typical). Every paid call reports spend through `ctx.recordSpend`; the $0.50/day hard cap is `X_BOOKMARKS_DAILY_CAP_MICROUSD` in `limits.ts`, enforced by the spine.

## Save Order, Folders, Dead Stubs, and Rich Fields
- **Monotonic `saved_at`:** X returns bookmarks in reverse bookmark-save order (newest saved first) and omits any `bookmarked_at` field. The connector assigns strictly decreasing integer millisecond timestamps `walk_anchor_ms - walk_offset` (`saved_at_estimated: false`), advancing `walk_anchor_ms` past `high_water_ms` on every new sync so live save order is preserved 100% across pages and incremental runs. `authored_at` holds `Date.parse(created_at)`.
- **Dead stubs -> tombstones:** Deleted, suspended, or protected posts either arrive as empty stub rows (no text, no media, no quoted post) or appear in `errors[]` (`resource-not-found` / `not-authorized-for-resource`, excluding expansion errors on `referenced_tweets.id`, `author_id`, or `attachments.media_keys`). Both emit `status: 'deleted'` with `body_text: null` so zero dead stubs remain live.
- **Rich fields for asks:** Requests `tweet.fields=id,text,author_id,created_at,lang,attachments,entities,note_tweet,referenced_tweets,conversation_id`, `expansions=author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id`, `user.fields=id,name,username`, and `media.fields=media_key,type,url,alt_text`.
  - **Full text:** Prefers `note_tweet.text` over truncated `text`.
  - **Expanded links:** Rewrites every shortened `url` with `unwound_url ?? expanded_url` (and appends any external expanded URL missing from the text) for both the post and its quoted post.
  - **Quoted post:** Resolves `referenced_tweets[type='quoted']` from `includes.tweets` and `includes.users`, appends the quoted post text and its expanded links to `body_text`, and sets `sender.quoted_author`.
  - **Author identity:** Emits `sender` (`is_from_me` plus `handle` and `provider_id` identities carrying `display_name` and `name_source`) so asks filtering by author name or `@handle` resolve directly.
  - **Folder membership:** Emits `NormalizedFolder` rows (`grouping_kind: 'folder'`) and attaches `folder_external_ids` to every bookmark item.

## Size Note
Connector `src/` is split into `descriptor.ts` (declarative metadata), `normalize.ts` (X API v2 payload parsing, note_tweet/URL/quote/media/author/dead-stub normalization), and `index.ts` (paging, monotonic `saved_at`, daily folder refresh, spend reporting, and error propagation), targeting <= 400 LOC (ceiling 600).
