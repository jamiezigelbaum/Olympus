# Gmail Provider Notes (`v2/connectors/gmail/`)

Source ID: `gmail` (display name `Gmail`, part `email`). Declarative OAuth 2.0 + PKCE connector
against the Gmail API v1 (`https://gmail.googleapis.com/gmail/v1`).

## Auth, Scopes, and Identity
- **OAuth 2.0 + PKCE (handled by spine):**
  - Authorize: `https://accounts.google.com/o/oauth2/v2/auth` (`access_type=offline`, `prompt=consent`)
  - Token: `https://oauth2.googleapis.com/token` (`clientAuth: 'body'`, `pkce: true`)
  - Revoke: `https://oauth2.googleapis.com/revoke`
  - Scopes: `https://www.googleapis.com/auth/gmail.readonly`, `openid`
  - Signed HTTP host: `https://gmail.googleapis.com` by default (or the `apiBaseUrl` origin when
    overridden in code for tests/stand-ins).
- **Identity:** `GET /gmail/v1/users/me/profile` returns `{ emailAddress, historyId }`.
  `external_account_id` is `emailAddress.toLowerCase()`, `display_name` is `emailAddress`.

## Quotas, `historyId` Expiry (`404`), and Catch-Up
- **Quotas:** Gmail API v1 enforces per-user quota units (250 units/second moving average):
  `users.getProfile` = 1, `labels.list` = 1, `history.list` = 2, `messages.list` = 5,
  `messages.get` = 5, `attachments.get` = 5. `maxResults` is capped at `500` (default `100`).
  On `429` (`rate_limited`) or `401` (`auth_expired`), the connector stops and returns that typed
  outcome while keeping any emitted page cursor for lossless resume.
- **Incremental sync (`historyId`):** When `cursor.historyId` is present, sync pages
  `GET /gmail/v1/users/me/history` for `messageAdded`, `messageDeleted`, `labelAdded`, and
  `labelRemoved`. Added and re-labeled messages are fetched (`format=full`); deleted messages emit
  `status: 'deleted'` tombstones. If Gmail returns `404` (expired `historyId`, typically older than
  ~7 days or purged), the connector falls back cleanly to newest-first list catch-up.
- **List catch-up & overlap stop:** Without a valid `historyId`, sync pages
  `GET /gmail/v1/users/me/messages` (newest-first) and stops as soon as
  `ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS` consecutive known external IDs are seen via
  `ctx.isKnownExternalId(id)`, avoiding full scans of large migrated mailboxes.

## MIME/HTML Normalization, Attachments, and Labels
- **IDs & threads:** `external_id` is the raw Gmail hex message ID (`msg.id`) to align with
  migrated v1 items. Each message links to its thread via `conversation_external_id: msg.threadId`
  and emits a `NormalizedConversation` (`kind: 'thread'`, `title: subject`).
- **MIME & HTML:** Body extraction prefers `text/plain` parts; when absent or empty, `text/html` is
  converted to clean text that preserves table rows as ` | `-separated lines (one newline per
  `<tr>`) and renders `<a href="URL">label</a>` as `label (URL)`.
- **Attachment child items:** Parts with `filename` and `body.attachmentId` emit child
  `NormalizedItem` rows (`external_id: "${msg.id}:att:${part.partId || idx}"`,
  `parent_external_id: msg.id`, `media_kind` in `image | audio | video | document`). Small UTF-8
  text attachments (`text/*`, `application/json`, `text/csv`, <= 256 KiB) are fetched via
  `/attachments/{attachmentId}` and decoded from base64url into `body_text`.
- **Labels:** `GET /gmail/v1/users/me/labels` maps every system and user label to a
  `NormalizedFolder` (`grouping_kind: 'label'`, `external_id: label.id`, `name: label.name`), and
  each message carries `folder_external_ids: msg.labelIds ?? []`.
