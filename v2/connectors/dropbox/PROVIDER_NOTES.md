# Dropbox Provider Notes (`v2/connectors/dropbox/`)

Source ID: `dropbox` (display name `Dropbox`, part `files`). Connects to Dropbox API v2
using declarative OAuth 2.0 + PKCE managed by the spine.

## Auth, Hosts, and Identity

- **OAuth 2.0 + PKCE:**
  - Authorize: `https://www.dropbox.com/oauth2/authorize` with `token_access_type=offline`
    (required by Dropbox to issue refresh tokens; otherwise tokens are short-lived only).
  - Token: `https://api.dropboxapi.com/oauth2/token` (`clientAuth: 'body'`, `pkce: true`).
  - Revoke: `https://api.dropboxapi.com/2/auth/token/revoke`.
  - Scopes: `files.metadata.read`, `files.content.read`, `sharing.read`, `account_info.read`.
- **Two signed API origins:** Dropbox splits RPC metadata endpoints (`https://api.dropboxapi.com`)
  from file-download endpoints (`https://content.dropboxapi.com`). Both origins are declared in
  `http.signed`. When constructed in code with custom `apiBaseUrl` / `contentBaseUrl` stand-ins,
  only those stand-in origins are declared and signed.
- **Identity:** `POST /2/users/get_current_account` (JSON `null` body) returns `account_id`,
  `email`, and `name.display_name`. Mapped to `{ external_account_id: account_id,
  display_name: email || name.display_name || account_id }`.

## Recursive Listing, Cursors, and `409 reset` Recovery

- **Initial walk:** `POST /2/files/list_folder` with `{ path: "", recursive: true,
  include_deleted: true, limit }`, where `limit` is capped by `pageSize`, `ctx.limits.PUSH_BATCH_MAX_ITEMS`,
  and Dropbox's `2000` maximum.
- **Incremental resume:** Subsequent pages and future syncs call `POST /2/files/list_folder/continue`
  with `{ cursor: dropbox_cursor }`. Every page is emitted immediately with
  `cursor: { dropbox_cursor: resp.cursor }` so interrupted syncs resume without repeating
  committed pages.
- **`409 reset` recovery:** Dropbox invalidates long-idle or restructured cursors by returning
  HTTP `409` with a `reset` error on `/2/files/list_folder/continue` (which the spine HTTP layer
  surfaces as `item_bad` with `status: 409`). On a `409` reset from `list_folder/continue`, the
  connector clears `dropbox_cursor` and restarts once from a fresh `POST /2/files/list_folder`.

## `Dropbox-API-Arg` Header Escaping and File Content Handling

- **Strict ASCII header encoding:** Dropbox requires the `Dropbox-API-Arg` HTTP header on
  `POST https://content.dropboxapi.com/2/files/download` to contain only printable ASCII
  (`0x20`–`0x7e`). Any character outside that range is escaped as `\uXXXX` before sending.
- **Inline text vs. deferred extraction:**
  - Plain-text files (`.md`, `.txt`, `.json`, `.csv`, `.tsv`, `.yaml`, `.yml`, `.xml`, `.html`,
    `.ts`, `.js`, `.py`, `.sh`, `.log`, `.org`, `.rst`, `.tex`) at or below `2 MiB` are
    downloaded inline into `body_text` using `{ path: entry.id }`.
  - Extractable binary files (`.pdf`, `.docx`, `.xlsx`, `.pptx`, `.rtf`, images, and audio)
    at or below `ctx.limits.EXTRACT_MAX_FILE_BYTES` are emitted with `attachment_ref.url`
    pointing to `${contentBase}/files/download?arg=<encoded {"path": entry.id}>` so the extract
    stage downloads and extracts them asynchronously.

## Folders and Deleted Entries

- **Folders are never items:** Entries with `.tag === "folder"` are emitted exclusively as
  `NormalizedFolder` rows (`grouping_kind: "folder"`, `external_id` and `path` set to the
  normalized path, `parent_external_id` set to the parent path or `null`). Emitting folders as
  bare `items` would pollute search results and retrieval chunks with empty directory records.
  Missing ancestor folders for any emitted file or nested folder are synthesized in parent-first
  order within the same batch so `folder_external_ids` always resolve cleanly on incremental runs.
- **Deleted entries:** Entries with `.tag === "deleted"` emit a tombstone (`status: "deleted"`)
  when `entry.id` is present. Dropbox's `list_folder` delta responses often omit `id` on deleted
  entries (carrying only `path_lower` / `path_display`); because items are keyed by `entry.id`,
  id-less deleted entries are skipped gracefully and counted in `items_skipped`.
