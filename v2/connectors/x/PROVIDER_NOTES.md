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
  - **Signed & open HTTP hosts (Amendment 21):** Signed API calls target `https://api.x.com`
    (or the stand-in `apiBaseUrl` origin in tests), while public X media CDN downloads target
    `http.open: ['https://pbs.twimg.com']` (unsigned, so OAuth Bearer tokens are never sent to
    media CDN hosts; stand-in `apiBaseUrl` tests leave `open` empty unless `mediaBaseUrl` is
    passed). `apiBaseUrl` comes only from code (composition root or test), never from a settings
    file or the environment.
  - **Refresh-token rotation quirk:** X rotates refresh tokens on every refresh; a concurrent
    refresh revokes the live session. The spine's per-account refresh lock prevents races,
    and the connector never handles credentials.
- **Identity:** `GET https://api.x.com/2/users/me?user.fields=id,name,username` returns the
  immutable numeric user ID (`data.id`) used in all `/2/users/{id}/...` paths. Cached in
  `cursor.user_id` after first resolution.

## Endpoints, Provider Caps, and the Membership Door (Amendment 38)
- **Provider page and lookup maximum (`X_API_MAX_RESULTS = 100`):** X API v2 caps
  `max_results` at `100` on `GET /2/users/{id}/bookmarks` (range `1`–`100`),
  `GET /2/users/{id}/bookmarks/folders`, and
  `GET /2/users/{id}/bookmarks/folders/{folder_id}`, and caps `ids` at `100` comma-separated
  post IDs on `GET /2/tweets` (X API v2 docs: `https://docs.x.com/x-api/bookmarks/get-bookmarks`,
  `https://docs.x.com/x-api/posts/get-posts`). Held as a named constant in `src/index.ts`.
- **Bookmarks list:** `GET /2/users/{id}/bookmarks` (`max_results` up to `100`, forward
  paging via `meta.next_token` -> `pagination_token`). Bookmarks do **not** support
  `since_id`, so incremental sync stops paging once `ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS`
  (default `5`) contiguous known external IDs are seen.
- **Folder catalog:** `GET /2/users/{id}/bookmarks/folders` (`max_results` up to `100`,
  paginated) lists `{ id, name }` and emits `NormalizedFolder` rows (`grouping_kind: 'folder'`).
  Synced on first run and then once per `ctx.limits.SYNC_INTERVAL_DAILY_MS` (default 24 h) so
  `on_ask` head checks stay cheap. The folder list is user configuration and is held whole in
  `cursor.known_folder_ids`.
- **Folder membership door (`NormalizedBatch.folder_members`, Amendment 38):**
  `GET /2/users/{id}/bookmarks/folders/{folder_id}` sends `max_results` equal to the
  connector's page size and returns post IDs only (no tweet fields). Membership changes send
  **no item writes** and trigger **no `/2/tweets` lookups**. Each membership page emits
  `NormalizedFolderMembers` entries (`{ folder_external_id, part: 'bookmarks',
  item_external_ids, listing, last }`, chunked to `ctx.limits.PUSH_BATCH_MAX_ITEMS`) stamped
  with a fresh pass-wide `listing` UUID. `last: true` is sent only on a folder's final page,
  so the store removes un-stamped memberships in one set write. Removed folders (present in
  `known_folder_ids`, absent from the fresh catalog) are cleared at pass completion with an
  empty `last: true` entry without querying their deleted ID. Any HTTP error (including
  `item_bad` / 400), HTTP 200 payload with non-empty `errors[]`, or worker kill between pages
  stops before emitting `last: true`, leaving existing memberships intact until a resumed or
  retried pass finishes.
- **Explicit post lookup (`GET /2/tweets?ids=...`):** Runs only when posts are explicitly
  asked for by ID via `cursor.lookup_ids`, never for folder memberships. Total lookup IDs are
  bounded by the exported named constant `X_LOOKUP_MAX_IDS = 200` (refused with `item_bad`
  before any request if exceeded; never silently truncated), and per-call requests are bounded
  by the exported named constant `X_LOOKUP_BATCH_SIZE = 10` (holding at most $0.05 per call,
  1/10 of the $0.50 daily cap).
- **O(1) cursor (rule 8):** The cursor holds only `user_id`, `high_water_ms`,
  `folders_synced_at`, `known_folder_ids` (configuration), an in-progress bookmark walk
  (`phase`, `walk_anchor_ms`, `walk_offset`, `emitted_in_walk`, `next_token`,
  `consecutive_known`), an in-progress folder pass (`next_folder_ids`, `folder_index`,
  `folder_token`, `folder_listing`), and remaining explicit `lookup_ids` (at most
  `X_LOOKUP_MAX_IDS`). Nothing in the cursor or in memory is keyed by a bookmark or grows with
  bookmark or membership count.

## Rate Limits and Pay-Per-Use Pricing (Amendment 34)
- **Rate limits (`https://docs.x.com/x-api/fundamentals/rate-limits`):** 15-minute per-user
  windows: **180 req/15 min** on `/2/users/{id}/bookmarks` and **50 req/15 min** per folder
  endpoint (`/2/users/{id}/bookmarks/folders` and `/2/users/{id}/bookmarks/folders/{folder_id}`;
  headers `x-rate-limit-limit`, `x-rate-limit-remaining`, `x-rate-limit-reset`). On
  `rate_limited` (429) or `auth_expired` (401), the connector stops and returns that typed
  outcome; completed pages already emitted persist the active phase cursor for lossless resume.
- **Per-request spend declaration (Amendment 34, `https://docs.x.com/x-api/getting-started/pricing`):**
  Every paid request passes `spend: { max_cost_microusd, billed }` on `ctx.http(...)`. The
  spine reserves `max_cost_microusd` against `X_BOOKMARKS_DAILY_CAP_MICROUSD` ($0.50/day in
  `limits.ts`) before sending and settles actual `billed(res)` on `ok` responses. Call prices
  from `X_COST_MICROUSD_BY_CALL`:
  - `owned_read`: bookmarks, folder catalog, and folder membership pages declare
    `max_cost_microusd = pageSize * 1_000` ($0.001/resource) and bill `data.length * 1_000`
    (`0` on empty `data`).
  - `post_lookup`: `GET /2/tweets?ids=...` declares `max_cost_microusd = chunk.length * 5_000`
    ($0.005/post, <= $0.05 per call via `X_LOOKUP_BATCH_SIZE = 10`) and bills
    `data.length * 5_000` (`0` when all requested IDs are unavailable in `errors[]`).
  - `user_read`: `GET /2/users/me` declares `max_cost_microusd = 10_000` ($0.010/user) and
    bills `10_000` when a valid user is returned (`0` otherwise).
  X documents same-day UTC deduplication as a **soft guarantee**, so conservative spend
  tracking bills every returned resource. Freshness is `on_ask` + `SYNC_INTERVAL_DAILY_MS`
  (~$0.01/check + ~$0.01/day scheduled, <= $0.25/day typical).

## Save Order, Dead Stubs, and Rich Fields
- **Estimated monotonic `saved_at` (Amendment 38):** X returns bookmarks in reverse
  bookmark-save order (newest saved first) and omits any `bookmarked_at` field. Every emitted
  item carries `saved_at = walk_anchor_ms - walk_offset` with **`saved_at_estimated: true`**,
  advancing `walk_anchor_ms` past `high_water_ms` on new syncs so save order is preserved
  across pages and incremental runs. Under Amendment 38, a write with
  `saved_at_estimated: true` never replaces the save date of an item the store already holds,
  and an item write omitting `folder_external_ids` leaves its folders untouched.
  `authored_at` holds `Date.parse(created_at)`.
- **Dead stubs -> tombstones:** Deleted, suspended, or protected posts either arrive as empty
  stub rows (no text, no media, no quoted post) or appear in `errors[]` (`resource-not-found`
  / `not-authorized-for-resource`, excluding expansion errors on `referenced_tweets.id`,
  `author_id`, or `attachments.media_keys`). Both emit `status: 'deleted'` with
  `body_text: null` so zero dead stubs remain live.
- **Rich fields, own posts, and child media attachments:** Requests `tweet.fields`,
  `expansions` (including `referenced_tweets.id.attachments.media_keys`), `user.fields`, and
  `media.fields` (including `preview_image_url` and `alt_text`). Full text (`note_tweet.text`),
  expanded links, reposted/replied/quoted context (`post_kind` in metadata, `forwarded_from` on
  reposts, `quoted_author` on quotes), and image `alt_text` are folded into `body_text`. Each
  declared-origin media image or video preview emits a child `media_kind: 'image'` attachment
  item (`external_id: "<post_id>:media:<media_key>"`) so Olympus downloads and indexes X imagery
  through the standard vision/embedding pipeline. Own posts (`part: 'posts'`) sync from
  `GET /2/users/{id}/tweets` with `media_kind: 'text'` and exact `saved_at = authored_at`.

## Size Note
Connector `src/` is split into `index.ts` (descriptor, price table, HTTP/Amendment 34 spend,
paging, Amendment 38 folder membership door, and explicit lookups) and `normalize.ts` (X API
v2 payload parsing and rich normalization), under the 400-line target.
