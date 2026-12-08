# X Provider Notes (`v2/connectors/x/`)

Source ID: `x` (display name `X`, first part `bookmarks`; future `posts` part shares the
same OAuth 2.0 sign-in). Lessons carried from v1 (`olympus-v1/src/workers/x-bookmarks/` and
`src/core/connect.ts`) and X API v2 documentation.

## Auth, Scopes, and Identity
- **OAuth 2.0 + PKCE (declarative, handled by spine):**
  - Authorize: `https://x.com/i/oauth2/authorize`
  - Token: `https://api.x.com/2/oauth2/token`
  - Revoke: `https://api.x.com/2/oauth2/revoke`
  - Client auth: HTTP Basic header (`clientAuth: 'header'`) for confidential X apps, PKCE
    required (`pkce: true`).
  - Scopes (matching v1): `tweet.read`, `users.read`, `bookmark.read`, `offline.access`.
  - **Refresh-token rotation quirk:** X rotates refresh tokens on every refresh; a concurrent
    refresh revokes the live session. The spine's per-account refresh lock prevents races,
    and the connector never handles credentials.
- **Identity:** `GET https://api.x.com/2/users/me?user.fields=id,name,username` returns the
  immutable numeric user ID (`data.id`) used in all `/2/users/{id}/...` paths. Cached in
  `cursor.user_id` after first resolution.

## Endpoints, Provider Caps, and Paging
- **Provider page and lookup maximum (`X_API_MAX_RESULTS = 100`):** X API v2 caps
  `max_results` at `100` on `GET /2/users/{id}/bookmarks` (range `1`–`100`) and
  `GET /2/users/{id}/bookmarks/folders`, and caps `ids` at `100` comma-separated post IDs on
  `GET /2/tweets` (X API v2 docs: `https://docs.x.com/x-api/bookmarks/get-bookmarks`,
  `https://docs.x.com/x-api/posts/get-posts`). This is a provider fact, held as a named
  constant in `src/index.ts` (not a limits row or descriptor field).
- **Bookmarks list:** `GET /2/users/{id}/bookmarks` (`max_results` up to `100`, forward
  paging via `meta.next_token` -> `pagination_token`). Bookmarks do **not** support
  `since_id`, so incremental sync stops paging once `ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS`
  (default `5`) contiguous known external IDs are seen.
- **Bookmark folders:** `GET /2/users/{id}/bookmarks/folders` (`max_results` up to `100`,
  paginated) lists `{ id, name }`.
- **Folder memberships:** `GET /2/users/{id}/bookmarks/folders/{folder_id}` (paginated)
  returns post IDs only (no tweet fields). Synced on first run and then once per
  `ctx.limits.SYNC_INTERVAL_DAILY_MS` (default 24 h) so `on_ask` head checks stay cheap. Any
  HTTP error (including `item_bad` / 400) or HTTP 200 payload containing a non-empty `errors[]`
  array on a folder or folder-membership page fails the folder refresh and reports `item_bad`
  rather than clearing existing memberships.
- **Post lookup (dead-stub / folder-only recovery):** `GET /2/tweets?ids=...` (up to `100`
  IDs) resolves unseen or changed folder IDs and surfaces unavailable posts in `errors[]`.

## Rate Limits and Pay-Per-Use Pricing
- **Rate limits (`https://docs.x.com/x-api/fundamentals/rate-limits`):** 15-minute per-user
  windows: **180 req/15 min** on `/2/users/{id}/bookmarks` and **50 req/15 min** per folder
  endpoint (`/2/users/{id}/bookmarks/folders` and `/2/users/{id}/bookmarks/folders/{folder_id}`;
  headers `x-rate-limit-limit`, `x-rate-limit-remaining`, `x-rate-limit-reset`). On
  `rate_limited` (429) or `auth_expired` (401), the connector stops and returns that typed
  outcome; completed pages already emitted persist `phase`, `next_token`, `walk_anchor_ms`,
  `walk_offset`, `lookup_ids`, and pending folder deltas in the cursor for lossless resume.
- **Pricing (`https://docs.x.com/x-api/getting-started/pricing`, Plan P7 / R3 / R34):**
  Each call is priced by kind from `X_COST_MICROUSD_BY_CALL`:
  - `owned_read`: owned-account bookmark and folder reads bill at **$0.001 per returned
    resource** (`1_000` microUSD/resource).
  - `post_lookup`: `GET /2/tweets?ids=...` lookups bill at the post-read rate of **$0.005 per
    returned post** (`5_000` microUSD/post).
  - `user_read`: `GET /2/users/me` bills at the user-read rate of **$0.010 per returned user**
    (`10_000` microUSD/user; X omits `/2/users/me` from owned-account reads).
  X documents same-day UTC deduplication as a **soft guarantee**, so conservative spend
  tracking accounts for every returned resource. Freshness is `on_ask` +
  `SYNC_INTERVAL_DAILY_MS` (~$0.01/check + ~$0.01/day scheduled, <= $0.25/day typical). Every
  paid call reports spend through `ctx.recordSpend`; the $0.50/day hard cap is
  `X_BOOKMARKS_DAILY_CAP_MICROUSD` in `limits.ts`, enforced by the spine.

## Save Order, Folders, Dead Stubs, and Rich Fields
- **Monotonic `saved_at`:** X returns bookmarks in reverse bookmark-save order (newest saved
  first) and omits any `bookmarked_at` field. For newly discovered bookmarks, the connector
  assigns strictly decreasing millisecond timestamps `walk_anchor_ms - walk_offset`
  (`saved_at_estimated: false`), advancing `walk_anchor_ms` past `high_water_ms` on new syncs
  so live save order is preserved across pages and incremental runs. Already-known bookmarks
  re-emitted for folder membership changes keep their original `saved_at` from `known_saved_at`
  (never bumped to the new walk's anchor or rewritten); if the stored date is absent from
  `known_saved_at`, `saved_at` is omitted so the store keeps its stored date. `authored_at`
  holds `Date.parse(created_at)`.
- **Dead stubs -> tombstones:** Deleted, suspended, or protected posts either arrive as empty
  stub rows (no text, no media, no quoted post) or appear in `errors[]` (`resource-not-found`
  / `not-authorized-for-resource`, excluding expansion errors on `referenced_tweets.id`,
  `author_id`, or `attachments.media_keys`). Both emit `status: 'deleted'` with
  `body_text: null` so zero dead stubs remain live.
- **Rich fields for asks:** Requests `tweet.fields`, `expansions`, `user.fields`, and
  `media.fields` for full text (`note_tweet.text`), expanded links (`unwound_url ??
  expanded_url` on post and quoted post), quoted posts (`includes.tweets` + `includes.users`,
  setting `sender.quoted_author`), author identities (`sender.identities` with `handle` and
  `provider_id`, `display_name`, and `is_from_me`), and `folder_external_ids` +
  `NormalizedFolder` rows (`grouping_kind: 'folder'`).

## Size Note
Connector `src/` is split into `descriptor.ts` (declarative metadata and call-kind price
table), `normalize.ts` (X API v2 payload parsing and rich normalization), and `index.ts`
(paging, monotonic `saved_at`, daily folder refresh, spend reporting, and error propagation),
against the 400-line soft target and 600-line ceiling.
