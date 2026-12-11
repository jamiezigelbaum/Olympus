# Google Drive Provider Notes (`v2/connectors/gdrive/`)

Source ID: `gdrive` (display name `Google Drive`, part `docs`). Uses Google Drive API v3
over declarative OAuth 2.0 + PKCE managed by the spine.

## Auth, Scopes, and Identity
- **OAuth 2.0 + PKCE (declarative):**
  - Authorize: `https://accounts.google.com/o/oauth2/v2/auth` (`access_type=offline`, `prompt=consent`)
  - Token: `https://oauth2.googleapis.com/token` (`clientAuth: 'body'`)
  - Revoke: `https://oauth2.googleapis.com/revoke`
  - Scopes: `https://www.googleapis.com/auth/drive.readonly`, `openid`
  - Signed HTTP origin: `https://www.googleapis.com` (derived from `apiBaseUrl` origin when
    overridden in code/tests).
- **Identity:** `GET /drive/v3/about?fields=user(emailAddress,displayName,permissionId)`
  returns `external_account_id = (emailAddress || permissionId).toLowerCase()` and
  `display_name = emailAddress || displayName`.

## Sync Model (`startPageToken`, Initial Catch-Up, and `changes.list`)
- **Initial catch-up (no `cursor.pageToken`):**
  1. Calls `GET /drive/v3/changes/startPageToken` first so any edits during catch-up are
     captured by the first incremental pass.
  2. Pages `GET /drive/v3/files?q=trashed%3Dfalse&orderBy=modifiedTime%20desc` (page size
     clamped to Drive's 1,000 cap and `ctx.limits.PUSH_BATCH_MAX_ITEMS`).
  3. Stops early once `ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS` consecutive known non-folder
     `external_id`s are observed via `ctx.isKnownExternalId(file.id)` (avoids re-scanning
     already-migrated Drive corpora).
  4. Persists `{ pendingStartPageToken, filesPageToken, consecutiveKnown }` mid-walk for
     lossless resume after `429` / `401`, and commits `{ pageToken: startPageToken }` on finish.
- **Incremental sync (`cursor.pageToken` present):**
  - Pages `GET /drive/v3/changes?pageToken=<t>&includeRemoved=true&spaces=drive`.
  - Saves `nextPageToken` while paging and `newStartPageToken` when caught up.

## Content, Exports, Folders, and Tombstones
- **Folder hierarchy (`parents[]`):** Items with `mimeType === 'application/vnd.google-apps.folder'`
  (not trashed/removed) emit exclusively as `NormalizedFolder` (`grouping_kind: 'folder'`,
  `parent_external_id: parents[0] ?? null`) and are never emitted as `items`. Files carry
  `folder_external_ids: parents ?? []`.
- **Google Workspace exports:** Docs (`text/plain`), Sheets (`text/csv`), and Slides
  (`text/plain`) export via `GET /drive/v3/files/{id}/export?mimeType=...` into `body_text`.
  Shortcuts are skipped; non-exportable Workspace files (Forms, Maps, Drawings) and `400`/`403`
  export failures (such as the 10 MiB export limit) degrade gracefully to metadata-only items
  without aborting the sync.
- **Regular files (`alt=media`):** Plain text (`text/*`, `application/json`) up to 2 MiB
  downloads directly into `body_text`. Binary extractable files (PDF, Office, OpenDocument,
  RTF, EPUB, images, audio) up to `ctx.limits.EXTRACT_MAX_FILE_BYTES` emit `attachment_ref.url`
  pointing to `${base}/files/{id}?alt=media` for downstream extraction.
- **Tombstones:** Change rows with `removed === true` or `file.trashed === true` (excluding
  known folders) emit `{ part: 'docs', external_id: fileId, media_kind: 'document', saved_at,
  status: 'deleted' }`.
