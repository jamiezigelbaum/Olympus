# WhatsApp Provider Notes (`tools/whatsapp-bridge`)

Provider notes for the Olympus 2.0 WhatsApp connector (`v2/connectors/whatsapp/`) and its Go capture bridge (`tools/whatsapp-bridge/`).

## 1. Bridge Architecture, Build, and Licensing

- `tools/whatsapp-bridge` is a strictly receive-only Go daemon built on `whatsmeow` (MPL-2.0) and `go.mau.fi/libsignal` (GPL-3.0). It is compiled from source on the owner's machine (`CGO_ENABLED=1 go build`, Go >= 1.26, `mattn/go-sqlite3`) and never shipped as a prebuilt binary.
- Read-only guarantee: the daemon never calls `SendMessage`, `MarkRead`, or `SendPresence`. It exposes no HTTP API and no IPC socket (`media.sock` and `media-download.json` were removed in 2.0).
- Helper folder: the engine owns one owner-only (`0700`) folder per account (`<data_dir>/accounts/<account>/helper`) and passes it to the bridge in `OLYMPUS_WHATSAPP_STATE_DIR`. The connector never learns its path and reaches it only through `ctx.local` (Amendment 17).
  - **Helper-owned state** (holds no message text and no media): `session.db` (whatsmeow device keys), `spool-seq` (monotonic hand-over batch counter), `media-waiting.json` (bridge's own waiting list when disk space hits the floor), `group-names.json`, `capture-status.json`, `pairing-status.json`, `native-service-readiness.json`, `qr.png`, and `history-pending/*.pb` (undownloaded history-sync notifications kept during `--pair-only` until drained on capture start).
  - **Hand-over (`spool/`)**: the only place message text and downloaded media live in the helper folder (`spool/<20-digit-seq>.jsonl` and `spool/media/{audio,images,video}/*`). Every file is written to a dot-prefixed temp file, synced, and atomically renamed into place. The connector drains whole files after `emit` commits and removes the media files then the record file, leaving `spool/` empty.
- **History and `session.db`:** during history sync, the `whatsmeow` SDK writes its own LID mappings, push names, salts, and session keys into its own `session.db` under the bridge's session lock; this is the SDK's normal behaviour and matches v1, and the bridge's own code adds no SQL writes.

## 2. Starting, Pairing, Chat Scope, Listing Chats, and Unlinking

CLI flags are mutually exclusive (combining incompatible flags exits with `incompatible_modes`):

- **Pairing (`--pair-only`, helper action `pair`)**: started by `session.begin` via `ctx.local.run('pair')` (never by asking the owner to run the bridge by hand). Connects (or verifies an already paired `session.db`), writes `qr.png` and emits `{"event":"qr","qr_png_path":"<stateDir>/qr.png"}` on stdout, and exits without capturing:
  - QR codes rotate every 20s (initial code 60s; `RotateADVSecret` / `companion_reg_refresh` refreshes secrets in-place).
  - WhatsApp disconnects with status 515 right after pairing; the bridge waits up to 20s for `IsConnected() && IsLoggedIn()`, verifies the persisted device in `session.db`, removes `qr.png`, emits `{"event":"ready","status":"ready","proof":{"authenticated":true,"device_persisted":true},"capture_started":false}` on stdout, and writes `{"status":"linked"}` to `pairing-status.json` (or `{"status":"failed","reason":"..."}` on failure).
  - Passkey-gated linking (`PairPasskeyRequest`, `PairPasskeyConfirmation`, `passkey_prologue_request`) removes the stale QR and stops with `unsupported_passkey_verification` / `unsupported_link_step`.
  - History-sync notifications arriving during `--pair-only` or `--list-chats` are saved undownloaded into `history-pending/*.pb` (`ManualHistorySyncDownload = true`) and drained (and deleted) when capture starts.
- **Approved-scope capture (`--capture-approved`)**: 2.0 starts capture in `--capture-approved` only, passing the account's `capture_scope` (`config_json`) via `OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS`. Without a scope, capture does not start; the account is linked and idle, and the connector reports `"No chats chosen"` (`status: 'ok'` / `outcome: 'ok'`, not an error).
- **Listing chats (`--list-chats`)**: requires capture to be stopped first (concurrent sessions trigger `StreamReplaced`), reads `Contacts.GetAllContacts` and `GetJoinedGroups`, and emits one JSON `dialogs` line.
- **Unlinking (`--unlink`, helper action `unlink`)**: takes the bridge session lock (`session_busy` if capture holds it), logs the linked device out of WhatsApp, clears `session.db` and helper state files, and prints `{"unlinked":true}` on stdout. `Connector.session.revoke` runs `ctx.local.run('unlink')`, checks both `exit_code === 0` and the JSON receipt (`unlinked: true` or `status: "unlinked"`), and clears `sessionStore` only on success.
- **Managed capture (`OLYMPUS_WHATSAPP_NATIVE_CAPTURE=true`)**: requires a canonical lower-case UUID in `OLYMPUS_NATIVE_SERVICE_INSTANCE_ID` (never echoed in logs), fails fast if unpaired, and publishes `native-service-readiness.json` (`0600`) after `events.Connected`.
- Fatal exits: `events.LoggedOut` and `events.StreamReplaced` exit crash-only so the supervisor marks the account `auth_expired` or restarts as appropriate; transient drops use whatsmeow auto-reconnect (2s to 5m exponential backoff).

## 3. Hand-Over Stream, Record Versioning, and Batching

- Each batch becomes one complete file `spool/<20-digit-seq>.jsonl` written under `.batch-*.tmp`, synced, and renamed in. Names come from the monotonic counter in `spool-seq` beside `session.db`, so filenames always increase in byte order across restarts, clock rollbacks, and an emptied `spool/`.
- **One builder & schema version 2**: both live capture (`handleEvent` -> `recordFromMessage`) and history sync (`spoolHistorySync` -> `captureHistorySyncNamed`) construct records through `buildSpoolRecord` (`tools/whatsapp-bridge/record_facts.go`). Every new record carries `record_version: 2`.
- **No media keys or redaction flags on records**: `media_key`, `media_direct_path`, `media_file_sha256`, `media_file_enc_sha256`, `media_key_timestamp`, and `secret_redacted` are absent from `spoolRecord` and omitted from `PASS_META` in `normalize.ts`.
- **Whole-file drain**: the connector lists `spool` via `ctx.local.list('spool')`, takes regular `.jsonl` files in byte order, emits normalized batches respecting `ctx.limits.PUSH_BATCH_MAX_ITEMS`, and after `emit` returns removes each media file inside `spool/` named by that file, then removes the `.jsonl` file itself. No `spool_file`, `spool_line`, `lid_map`, `dm_conv_ids`, or message text is stored in the cursor; a crash before `remove` replays the same file cleanly.
- `capture-status.json` lives in the helper root (outside `spool/`) and carries counts and timestamps only (`connected`, `connected_through`, `dropped_messages`, `last_dropped_at`, `media_waiting_for_disk`).

## 4. JIDs, LIDs, Conversation Aliases, Sender Facts, and Amendments 7 & 18

- JID normalization: trim, lowercase, drop `:device` suffix before `@` (matching `normalizeChatJID` in `tools/whatsapp-bridge/main.go`).
  - Phone user: `<digits>@s.whatsapp.net` (or legacy `@c.us`) -> emits both `phone` (`+<digits>`) and `provider_id` (`<digits>@s.whatsapp.net`).
  - Hidden / LID user: `<digits>@lid` -> emits `whatsapp_lid` (`<digits>@lid`).
  - Group: `<id>@g.us` -> `conversation.kind = 'group'`. Broadcast/newsletter (`@broadcast`, `@newsletter`) -> `conversation.kind = 'channel'`.
- **Bridge sender & 1:1 chat alt IDs with provenance**: each version-2 record carries `sender_jid` as it arrived plus optional `sender_alt_jid` + `sender_alt_source` (`"message"` or `"bridge_map"`). For 1:1 chats only (never groups or channels), it also emits `chat_alt_jid` + `chat_alt_source`. Counterparts are never guessed from names; unknown stays absent.
- **Stateless `alias_external_ids` (Amendment 18)**: the connector keeps no LID directory and never rereads prior spool files. Whenever a 1:1 DM record carries both provider addresses (phone JID and LID), the connector emits one `NormalizedConversation` with the phone JID as `external_id` and the LID in `alias_external_ids`; the store joins conversations transactionally. Sender identities on the record carry both addresses with their stated link reason.
- **Names**: `sender_contact_name` (`name_source: 'contact'`) and `sender_name` (`name_source: 'profile'`), falling back to `+<digits>` or `"Unsaved WhatsApp contact ·XXXX"` (`name_source: 'raw'`).
- **Ownership**: `is_from_me` comes strictly from the bridge's `from_me` boolean (`info.IsFromMe`).
- **Quotes, forwards, edits, and reactions (R42 & Amendment 7)**:
  - **Quote**: `quoted_message_id` + `quoted_author_jid` / `quoted_author_alt_jid` / `quoted_author_alt_source`, never `quoted_text` (dropped even on legacy inputs).
  - **Forward**: `forwarded: true` plus optional `forwarded_channel_jid` / `forwarded_channel_name`; bare forwards map to `FORWARDED_ORIGIN_UNKNOWN` (`'[unknown]'`).
  - **Edit**: `message_kind: 'edit'` emitted under `external_id = edited_target_id` (never `parent_external_id`), keeping `edit_event_id` in metadata when distinct.
  - **Reaction**: points at `reaction_target_id` via `reply_to_external_ids` (never `parent_external_id`); `reaction_removed: true` emits `status: 'deleted'` with `body_text: null`.
- **Skipped legacy records**: if a legacy input still carries `secret_redacted: true`, the connector skips it without upserting and counts it in `ConnectorSyncResult.items_skipped` (never in `message`), still removing any hand-over file it named.

## 5. Groups, Verbatim Titles, Media, and Waiting List

- Group subjects are carried in each group record (`chat_name`) by the bridge (and a learned or renamed group emits a standalone group-name record); `group-names.json` stays the bridge's own memory and is never read by the connector, and `group_names` is never kept in the cursor. A group with no `chat_name` yet has an empty title until a name record arrives. The connector preserves all accents, diacritics, punctuation, emoji decoration, and outer spaces verbatim (only empty/whitespace-only strings are ignored).
- **FOLLOW-UP (Go bridge group titles):** `tools/whatsapp-bridge/group_names.go:59` (`sanitizeGroupName`) currently strips outer spaces and collapses internal whitespace via `strings.Fields` before caching/writing group titles. Tracked as a follow-up.
- **Media in the hand-over**: voice notes, images, and videos download into `spool/media/{audio,images,video}/` under dot-prefixed temp files, fsynced and linked into place before the record that names them is written, and named in `media_path` as a POSIX path relative to the helper folder (`spool/media/...`).
- **Voice notes**: emitted with `media_kind: 'audio'`, `body_text: null`, and `attachment_ref: { local_path, mime_type, size_bytes }` so the shared extraction/transcription queue (`transcribe` job) transcribes them verbatim in whatever language was spoken. This connector never transcribes audio.
- **Disk floor & bridge waiting list**: below `max(5 GB, 5% free)`, the bridge records `download_status: "waiting_for_disk"` (with NO keys on the record) and saves the fetch entry (with NO message text) in `media-waiting.json` beside `session.db`. When disk room returns and at bridge start, the bridge downloads each waiting entry into `spool/media/...`, hands over a follow-up record for the same message `id` naming the file, and clears the entry.

## 6. Facts Still Dropped by the Bridge Record (Unchanged from v1)

| Provider fact / message type | What the bridge record drops | What v1 does about it |
|---|---|---|
| **View-once flag** (`ViewOnceMessage`, `V2`, `V2Extension`; `evt.IsViewOnce*`) | `whatsmeow`'s `UnwrapRaw()` unwraps the inner image/video/audio so media and caption spool normally, but `IsViewOnce` is dropped from the record. | No view-once handling; v1 ingests the unwrapped media/caption as a normal message/child media item. |
| **Ephemeral / disappearing flag & TTL** (`evt.IsEphemeral`, `ContextInfo.Expiration`, `DisappearingMode`, `ProtocolMessage_EPHEMERAL_SETTING`) | `UnwrapRaw()` unwraps the inner message so it spools normally, but ephemeral flags and expiration durations are dropped; setting-change protocol messages return `ok=false`. | No expiration or auto-delete; v1 keeps captured lines indefinitely. |
| **Polls & votes** (`PollCreationMessage` V1–V6, `PollUpdateMessage`, `PollResultSnapshotMessage`) | V1–V3 spool only `media_type: "poll"` with `text: ""`; V4–V6, votes, and snapshots return `ok=false`. | Emits a `metadata_only` item with `mediaType: "poll"` for V1–V3. |
| **Contacts / vCards** (`ContactMessage`, `ContactsArrayMessage`) | Spools only `media_type: "contact"` with `text: ""`. | Emits a `metadata_only` item with `mediaType: "contact"`. |
| **Locations & live locations** (`LocationMessage`, `LiveLocationMessage`) | Spools only `media_type: "location"` with `text: ""`. | Emits a `metadata_only` item with `mediaType: "location"`. |
| **Stickers & sticker packs** (`StickerMessage`, `LottieStickerMessage`, `StickerPackMessage`) | `StickerMessage` spools only `media_type: "sticker"` with `text: ""` and no download; `StickerPackMessage` returns `ok=false`. | Emits a `metadata_only` item with `mediaType: "sticker"`. |
| **Calendar events & RSVPs** (`EventMessage`, `EventResponseMessage`, `EventInviteMessage`) | `EventMessage` spools only `media_type: "event"` with `text: ""`; RSVPs and invites return `ok=false`. | Emits a `metadata_only` item with `mediaType: "event"`. |
| **Document bytes & metadata** (`DocumentMessage`, `DocumentWithCaptionMessage`) | Spools `media_type: "document"` plus caption in `text`, without downloading document bytes. | Indexes only the caption as text. |
| **Interactive / business / payment / invite / album / pin / call / AI messages** | All fall through `classifyPayload` with `ok=false` and are dropped before reaching the spool. | Never seen by v1. |
| **Group lifecycle & history system stubs** (`events.GroupInfo`; `WebMessageInfo.MessageStubType`) | `GroupInfo` updates the bridge's `group-names.json` memory and emits a standalone group-name record into `spool/`; history stubs without a `Message` payload are dropped. | Reads updated group subjects from `group-names.json`. |
| **Receipts, starred flag, forwarding score, cross-chat quote `RemoteJID`, verified business name** | Dropped before spooling. | Ignored by v1. |

- **Delete for everyone:** `ProtocolMessage_REVOKE` (or `REVOKE`/`ADMIN_REVOKE` stub) falls through `classifyPayload` with `ok=false`.

## 7. Local Helper Access (`ctx.local`, Amendment 17)

Under Olympus 2.0's connector boundary (`v2/scripts/boundaries/rule-imports.ts`), connector source imports only `@olympus/memory-core` and its own modules, never `node:*` or global `fetch`, and never builds `file:` URLs or calls `ctx.http`.

- `WHATSAPP_DESCRIPTOR.local = { helper: 'whatsapp-bridge', handover: 'spool' }`.
- `ctx.local.read`: reads `pairing-status.json`, `native-service-readiness.json`, `capture-status.json`, `qr.png`, and `spool/<batch>.jsonl` (when building a batch, reads only the record files in `spool/`).
- `ctx.local.list('spool')`: lists complete hand-over files in byte order (excluding dotfiles).
- `ctx.local.remove(rel)`: removes media files and record files strictly inside `spool/` (`localRelInside`) after `emit` returns.
- `ctx.local.run('pair')` / `ctx.local.run('unlink')`: invokes the engine's fixed helper actions by name with zero connector-supplied arguments or environment variables.
