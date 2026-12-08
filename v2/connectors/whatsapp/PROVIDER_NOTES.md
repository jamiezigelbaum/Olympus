# WhatsApp Provider Notes (`tools/whatsapp-bridge`)

Provider notes for the Olympus 2.0 WhatsApp connector (`v2/connectors/whatsapp/`) and its Go capture bridge (`tools/whatsapp-bridge/`).

## 1. Bridge Architecture, Build, and Licensing

- `tools/whatsapp-bridge` is a strictly receive-only Go daemon built on `whatsmeow` (MPL-2.0) and `go.mau.fi/libsignal` (GPL-3.0). It is compiled from source on the owner's machine (`CGO_ENABLED=1 go build`, Go >= 1.26, `mattn/go-sqlite3`) and never shipped as a prebuilt binary.
- Read-only guarantee: the daemon never calls `SendMessage`, `MarkRead`, or `SendPresence`. It exposes no HTTP API and only one owner-only local Unix socket (`media.sock`, pointed to by `media-download.json`) for deferred media downloads.
- State directory: `$OLYMPUS_WHATSAPP_STATE_DIR` (mode `0700`, default `~/.local/share/olympus/whatsapp-live`), holding `session.db` (whatsmeow device keys, Secret material), `spool/YYYY-MM-DD.jsonl`, `spool/capture-status.json`, `spool/group-names.json`, `history-pending/*.pb`, `media/{audio,images,video}/`, `qr.txt`, `qr.png`, `pairing-status.json`, and `native-service-readiness.json`.

## 2. Starting, Pairing, Listing Chats, and Unlinking

CLI flags are mutually exclusive (combining incompatible flags exits with `incompatible_modes`):

- **Pairing (`--pair-only`)**: connects (or verifies an already paired `session.db`), writes `qr.txt` / `qr.png` and content-free diagnostics to `pairing-status.json`, and exits without capturing:
  - QR codes rotate every 20s (initial code 60s; `RotateADVSecret` / `companion_reg_refresh` refreshes secrets in-place).
  - WhatsApp disconnects with status 515 right after pairing; the bridge waits up to 20s for `IsConnected() && IsLoggedIn()`, verifies the persisted device in `session.db`, then records `status: "ready"` with `proof: { authenticated: true, device_persisted: true }`.
  - Passkey-gated linking (`PairPasskeyRequest`, `PairPasskeyConfirmation`, `passkey_prologue_request`) removes the stale QR and stops with `unsupported_passkey_verification` / `unsupported_link_step`.
  - History-sync notifications arriving during `--pair-only` or `--list-chats` are saved undownloaded into `history-pending/*.pb` (`ManualHistorySyncDownload = true`) and drained when capture starts.
- **Listing chats (`--list-chats`)**: requires capture to be stopped first (concurrent sessions trigger `StreamReplaced`), reads `Contacts.GetAllContacts` and `GetJoinedGroups`, and emits one JSON `dialogs` line.
- **Unlinking (`--unlink`)**: logs the linked device out of WhatsApp and clears `session.db`. In `Connector.session.revoke`, a non-`ok` outcome or error body throws and leaves the local `sessionStore` intact.
- **Managed capture (`OLYMPUS_WHATSAPP_NATIVE_CAPTURE=true`)**: requires a canonical lower-case UUID in `OLYMPUS_NATIVE_SERVICE_INSTANCE_ID` (never echoed in logs), fails fast if unpaired, and publishes `native-service-readiness.json` (`0600`) after `events.Connected`.
- Fatal exits: `events.LoggedOut` and `events.StreamReplaced` exit crash-only so the supervisor marks the account `auth_expired` or restarts as appropriate; transient drops use whatsmeow auto-reconnect (2s to 5m exponential backoff).

## 3. Spool Stream, Record Versioning, Cursors, and Batching

- Messages are appended to `spool/YYYY-MM-DD.jsonl` named by UTC receive date (not message timestamp), fsynced per batch. Only the lexicographically newest file ever grows, giving append-only resumable cursors (`spool_file` + `spool_line` plus persisted `lid_map`, `group_names`, and `dm_conv_ids`).
- **One builder & schema version 2**: both live capture (`handleEvent` -> `recordFromMessage`) and history sync (`spoolHistorySync` -> `captureHistorySyncNamed`) construct spool lines through the single function `buildSpoolRecord` (`tools/whatsapp-bridge/record_facts.go`). Every new record carries `record_version: 2`; all new fields are optional additions, and nothing from v1 is renamed or removed so older unversioned spools still read cleanly.
- Version 2 lets the connector distinguish "absent because the message carried no quote/forward/edit" (`record_version >= 2`) from "not recorded by an older bridge" (absent `record_version`).
- Only `\n`-terminated lines are consumed; unterminated trailing bytes are treated as writes in progress and left for the next sync. Malformed JSON lines are skipped without wedging the cursor. If a spool file shrinks below `spool_line`, reading restarts cleanly from line 0; if the cursor file was rotated away, reading resumes at the next lexicographically newer file.
- Batch emission respects `ctx.limits.PUSH_BATCH_MAX_ITEMS` (from the merged frozen `ctx.limits` supplied by the spine under Amendment 8, never `DEFAULT_LIMITS`), committing the cursor only on the final batch of each file.
- `spool/capture-status.json` is rewritten every minute and on connect/disconnect with `connected`, `connected_through`, `dropped_messages`, `last_dropped_at`, and `media_waiting_for_disk` (counts/times only, no content or JIDs).

## 4. JIDs, LIDs, Names, Sender Facts, and Amendment 7 (Plan 8, R42)

- JID normalization: trim, lowercase, drop `:device` suffix before `@` (matching `normalizeChatJID` in `tools/whatsapp-bridge/main.go`).
  - Phone user: `<digits>@s.whatsapp.net` (or legacy `@c.us`) -> emits both `phone` (`+<digits>`) and `provider_id` (`<digits>@s.whatsapp.net`).
  - Hidden / LID user: `<digits>@lid` -> emits `whatsapp_lid` (`<digits>@lid`).
  - Group: `<id>@g.us` -> `conversation.kind = 'group'`. Broadcast/newsletter (`@broadcast`, `@newsletter`) -> `conversation.kind = 'channel'`.
- **Bridge sender & 1:1 chat alt IDs with provenance**: each version-2 record carries `sender_jid` as it arrived plus optional `sender_alt_jid` + `sender_alt_source` (`"message"` when carried on the provider envelope or incoming 1:1 DM header, `"bridge_map"` when resolved from the bridge's local LID store, own device JID/LID, or history-sync PN<->LID table). For 1:1 chats only (never groups or channels), it also emits `chat_alt_jid` + `chat_alt_source`. Counterparts are never guessed from names; unknown stays absent.
- **LID-to-phone mapping & single DM conversation ID**: the connector runs two-pass normalization and persists both `lid_map` and `dm_conv_ids` in the cursor:
  1. Learns explicit pairs (`sender_alt_jid`, `chat_alt_jid`, `quoted_author_jid` + `quoted_author_alt_jid`, legacy `sender_phone_jid` / `sender_lid`) and `!from_me` 1:1 DM pairs where `chat_jid` and `sender_jid` carry one LID and one phone JID.
  2. Pins one canonical `conversation_external_id` per 1:1 DM across pages so a chat first seen under `42@lid` and later resolved to `15550100@s.whatsapp.net` (or vice versa) never splits into two conversations.
  3. Never links by name alone and never assigns a group JID (`@g.us`) as a sender.
- **Names**: each spool line may carry `sender_contact_name` (`name_source: 'contact'`) and `sender_name` (`info.PushName`, `name_source: 'profile'`). Strings that look like raw JIDs are ignored. When neither exists, phone JIDs fall back to `+<digits>` and unmapped `@lid` senders fall back to `"Unsaved WhatsApp contact ·XXXX"` (last four digits, `name_source: 'raw'`).
- **Ownership**: `is_from_me` comes strictly from the bridge's `from_me` boolean (`info.IsFromMe`), never inferred from names or chat JIDs.
- **Quotes, forwards, edits, and reactions (R42 & Amendment 7)**:
  - **Quote**: the bridge records `quoted_message_id` (`ContextInfo.StanzaID`) and `quoted_author_jid` / `quoted_author_alt_jid` / `quoted_author_alt_source` (`ContextInfo.Participant`), **never** `ContextInfo.QuotedMessage` text. The connector drops `quoted_text` from metadata even when reading older spools or fixtures so a quoted Secret/Secure message never rides inside a Private reply; readers follow `reply_to_external_ids`.
  - **Forward**: the bridge records `forwarded: true` (from `IsForwarded`, `ForwardingScore > 0`, or `ForwardedNewsletterMessageInfo`) plus `forwarded_channel_jid` / `forwarded_channel_name` when WhatsApp names a newsletter/channel. `sender_jid` remains the forwarder; no origin is guessed. The connector maps named channel forwards to `forwarded_from` and bare forwards to `FORWARDED_ORIGIN_UNKNOWN` (`'[unknown]'`).
  - **Edit**: both live (`EditedMessage` / `ProtocolMessage_MESSAGE_EDIT`) and history-sync edits emit `message_kind: "edit"`, `edited_target_id`, and the new text (including caption edits without re-downloading media). The connector emits edits under `external_id = edited_target_id` with `message_kind: 'edit'` (never `parent_external_id`), keeping `edit_event_id` in metadata when distinct.
  - **Reaction**: points at `reaction_target_id` via `reply_to_external_ids` (never `parent_external_id`); `reaction_removed: true` emits `status: 'deleted'` with `body_text: null`.
  - **`unknown_facts`**: on `record_version >= 2`, `unknown_facts` records only genuinely unknown facts (`sender_phone_jid` for an unmapped LID; `quoted_author` only when a quote arrived without `Participant`). On older unversioned spools, missing forward/quote/edit fields stay flagged in `unknown_facts`.
- **`secret_redacted` Secret floor**: a spool line carrying `secret_redacted: true` is emitted with `status: 'live'`, `body_text: null`, `media_kind: 'text'`, no attachment/URL/quote/forward metadata, and `metadata: { secret_redacted: true, tier_floor: 30, tier_floor_basis: 'capture:secret_redacted' }` so replaying redacted lines always preserves the Secret floor.

## 5. Groups, Verbatim Titles, Media, and Voice Notes

- Group subjects are seeded on connect via `GetJoinedGroups`, updated on `GroupInfo` rename events and `HistorySync` conversation names, and persisted to `spool/group-names.json`. Chat and group titles preserve all accents, diacritics, punctuation, emoji decoration, and outer spaces verbatim (only empty/whitespace-only strings are ignored).
- Media types: `audio` (voice notes -> `media_kind: 'audio'`), `image` / `sticker` (`image`), `video` / `video_note` (`video`), `document` (`document`), and structured notes (`contact`, `location`, `poll`, `event` -> `text` with `metadata.media_type`). Captions ride on `text` for images/videos/documents.
- **Voice notes**: emitted with `media_kind: 'audio'`, `body_text: null`, and `attachment_ref: { local_path, mime_type, size_bytes }` so the shared extraction/transcription queue (`transcribe` job) transcribes them verbatim in whatever language was spoken. This connector never transcribes audio.
- **Disk floor**: below max(5 GB, 5% free), the bridge skips downloading and writes `download_status: "waiting_for_disk"` plus decryption/retry fields (`media_key`, `media_direct_path`, `media_file_sha256`, `media_file_enc_sha256`, `media_key_timestamp`). The connector preserves these fields in `item.metadata` without emitting a broken `local_path`; Olympus later fetches bytes over the bridge's `media.sock` Unix socket.

## 6. Facts Still Dropped by the Bridge Record (Unchanged from v1)

The table below lists every provider fact that `tools/whatsapp-bridge` still drops (either omitted from the spool record or dropped at `classifyPayload` with `ok=false`), together with what v1 (`src/workers/whatsapp/live-connector.ts`) did about each. None of these behaviours were changed in this pass:

| Provider fact / message type | What the bridge record drops | What v1 does about it |
|---|---|---|
| **View-once flag** (`ViewOnceMessage`, `V2`, `V2Extension`; `evt.IsViewOnce*`) | `whatsmeow`'s `UnwrapRaw()` unwraps the inner image/video/audio so media and caption spool normally, but `IsViewOnce` is dropped from the record. | No view-once handling; v1 ingests the unwrapped media/caption as a normal message/child media item. |
| **Ephemeral / disappearing flag & TTL** (`evt.IsEphemeral`, `ContextInfo.Expiration`, `DisappearingMode`, `ProtocolMessage_EPHEMERAL_SETTING`) | `UnwrapRaw()` unwraps the inner message so it spools normally, but ephemeral flags and expiration durations are dropped; setting-change protocol messages return `ok=false`. | No expiration or auto-delete; v1 keeps captured lines in the spool and store indefinitely. |
| **Polls & votes** (`PollCreationMessage` V1–V6, `PollUpdateMessage`, `PollResultSnapshotMessage`) | V1–V3 spool only `media_type: "poll"` with `text: ""` (question, options, and multi-select count dropped); V4–V6, votes (`PollUpdateMessage`), and snapshots return `ok=false` and are dropped completely. | Emits a `metadata_only` item with `mediaType: "poll"` for V1–V3; never sees poll text, options, or votes. |
| **Contacts / vCards** (`ContactMessage`, `ContactsArrayMessage`) | Spools only `media_type: "contact"` with `text: ""`; contact display names and vCard payloads are dropped. | Emits a `metadata_only` item with `mediaType: "contact"`. |
| **Locations & live locations** (`LocationMessage`, `LiveLocationMessage`) | Spools only `media_type: "location"` with `text: ""`; coordinates, place name, address, comment, and live updates are dropped. | Emits a `metadata_only` item with `mediaType: "location"`. |
| **Stickers & sticker packs** (`StickerMessage`, `LottieStickerMessage`, `StickerPackMessage`) | `StickerMessage` (and unwrapped `LottieStickerMessage`) spools only `media_type: "sticker"` with `text: ""` and no download (bytes, animated flag, pack metadata dropped); `StickerPackMessage` returns `ok=false`. | Emits a `metadata_only` item with `mediaType: "sticker"`. |
| **Calendar events & RSVPs** (`EventMessage`, `EventResponseMessage`, `EventInviteMessage`) | `EventMessage` spools only `media_type: "event"` with `text: ""` (title, description, start/end time, location, join link dropped); RSVPs and invites return `ok=false`. | Emits a `metadata_only` item with `mediaType: "event"`; never sees event details or RSVPs. |
| **Document bytes & metadata** (`DocumentMessage`, `DocumentWithCaptionMessage`) | Spools `media_type: "document"` plus caption in `text`, but does not download bytes and drops filename (`FileName`), title, MIME type, page count, and file size. | Indexes only the caption as text (or `metadata_only` when uncaptioned); never downloads document bytes. |
| **Interactive / business / payment / invite / album / pin / call / AI messages** (`Buttons*`, `List*`, `Template*`, `Interactive*`, `OrderMessage`, `ProductMessage`, `InvoiceMessage`, `*Payment*`, `GroupInviteMessage`, `NewsletterAdminInviteMessage`, `AlbumMessage`, `PinInChatMessage`, `KeepInChatMessage`, `CommentMessage`, `Call`, `BcallMessage`, `ScheduledCallCreationMessage`, `RichResponseMessage`, `GroupStatus*`, `Question*`) | All fall through `classifyPayload` with `ok=false` and are dropped before reaching the spool. | Never seen by v1. |
| **Group lifecycle & history system stubs** (`events.GroupInfo` joins/leaves/admin/description changes; `WebMessageInfo.MessageStubType`) | `GroupInfo` only updates `spool/group-names.json` (no system message line is spooled); history-sync stubs without a `Message` payload are dropped. | Reads updated group subjects from `group-names.json`; never indexes join/leave/rename/admin system events. |
| **Receipts, starred flag, forwarding score, cross-chat quote `RemoteJID`, verified business name** | Delivery/read/played receipts (`*events.Receipt`), `WebMessageInfo.Starred`, numeric `ForwardingScore` (collapsed to boolean `forwarded`), `ContextInfo.RemoteJID` (replying privately to a group message), and `Info.VerifiedName` are not spooled. | Ignored by v1 (v1 also ignored `reaction_sender_timestamp_ms`, ordering reactions by spool position). |

- **Delete for everyone:** A "delete for everyone" arrives as `ProtocolMessage` with `Type == ProtocolMessage_REVOKE` (or a `REVOKE`/`ADMIN_REVOKE` stub in history sync), falls through `classifyPayload` with `ok=false`, and is silently dropped by the bridge (never spooled), leaving the originally captured message untouched in both v1 and v2.

## 7. State-Directory Access Seam (`ConnectorContext`)

Under Olympus 2.0's strict connector boundary (`v2/scripts/check-boundaries.ts` rule 2), connector source imports only `@olympus/memory-core` and its own modules, never `node:*` or global `fetch`. Because `tools/whatsapp-bridge` exposes no HTTP API and communicates solely through its state directory, the connector reads the bridge's real state-directory files through `ctx.http` using `file://` URLs rooted at `state_dir_url` (from `sessionStore.get('state_dir_url')`, connector options, or `DEFAULT_STATE_DIR_URL`):

- `GET <root>/pairing-status.json`, `GET <root>/qr.txt`, `GET <root>/native-service-readiness.json`, `GET <root>/spool/capture-status.json` -> drive `session.begin`, `session.complete`, `session.validate`, and `identify`.
- `DELETE <root>/session.db` -> drives `session.revoke` (unlinking fails closed and preserves `sessionStore` unless the delete returns `ok` without an error payload).
- `GET <root>/spool/group-names.json`, `GET <root>/spool/`, `GET <root>/spool/<file>.jsonl` -> drive `sync` with append-only `spool_file`/`spool_line` cursors and `\n`-terminated line framing.

This keeps the connector deterministic, testable against real generated files with zero network calls through the frozen Connector conformance suite, and justifies `> 300 LOC` (under the 600-line connector ceiling, covering custom QR session lifecycle, bidirectional LID/phone & DM canonical-ID correlation, R42 + Amendment 7 versioned sender/quote/forward/edit/reaction facts, `secret_redacted` floor preservation, and state-dir spool replay).
