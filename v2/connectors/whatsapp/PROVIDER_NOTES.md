# WhatsApp Provider Notes (`tools/whatsapp-bridge`)

Provider notes for the Olympus 2.0 WhatsApp connector (`v2/connectors/whatsapp/`), reading the carried Go daemon in `tools/whatsapp-bridge` unchanged.

## 1. Bridge Architecture, Build, and Licensing

- `tools/whatsapp-bridge` is a strictly receive-only Go daemon built on `whatsmeow` (MPL-2.0) and `go.mau.fi/libsignal` (GPL-3.0). It is carried unchanged, compiled from source on the owner's machine (`CGO_ENABLED=1 go build`, Go >= 1.26, `mattn/go-sqlite3`), and never shipped as a prebuilt binary.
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

## 3. Spool Stream, Cursors, and Batching

- Messages are appended to `spool/YYYY-MM-DD.jsonl` named by UTC receive date (not message timestamp), fsynced per batch. Only the lexicographically newest file ever grows, giving append-only resumable cursors (`spool_file` + `spool_line` plus persisted `lid_map`, `group_names`, and `dm_conv_ids`).
- Only `\n`-terminated lines are consumed; unterminated trailing bytes are treated as writes in progress and left for the next sync. Malformed JSON lines are skipped without wedging the cursor. If a spool file shrinks below `spool_line`, reading restarts cleanly from line 0; if the cursor file was rotated away, reading resumes at the next lexicographically newer file.
- Batch emission respects `ctx.limits.PUSH_BATCH_MAX_ITEMS` (from the merged frozen `ctx.limits` supplied by the spine under Amendment 8, never `DEFAULT_LIMITS`), committing the cursor only on the final batch of each file.
- `spool/capture-status.json` is rewritten every minute and on connect/disconnect with `connected`, `connected_through`, `dropped_messages`, `last_dropped_at`, and `media_waiting_for_disk` (counts/times only, no content or JIDs).

## 4. JIDs, LIDs, Names, Sender Facts, and Unknown Fields (Plan 8, R42, Amendment 7)

- JID normalization: trim, lowercase, drop `:device` suffix before `@` (matching `normalizeChatJID` in `tools/whatsapp-bridge/main.go`).
  - Phone user: `<digits>@s.whatsapp.net` (or legacy `@c.us`) -> emits both `phone` (`+<digits>`) and `provider_id` (`<digits>@s.whatsapp.net`).
  - Hidden / LID user: `<digits>@lid` -> emits `whatsapp_lid` (`<digits>@lid`).
  - Group: `<id>@g.us` -> `conversation.kind = 'group'`. Broadcast/newsletter (`@broadcast`, `@newsletter`) -> `conversation.kind = 'channel'`.
- **LID-to-phone mapping & single DM conversation ID**: WhatsApp can deliver messages from the same person under either their `@s.whatsapp.net` phone JID or their `@lid` hidden ID. The connector runs two-pass normalization and persists both `lid_map` and `dm_conv_ids` in the cursor:
  1. Learns explicit inline pairs (`sender_phone_jid`, `sender_alt_jid`, `sender_lid`) and `!from_me` 1:1 DM pairs where `chat_jid` and `sender_jid` carry one LID and one phone JID.
  2. Pins one canonical `conversation_external_id` per 1:1 DM across pages so a chat first seen under `42@lid` and later resolved to `15550100@s.whatsapp.net` (or vice versa) never splits into two conversations.
  3. Never links by name alone and never assigns a group JID (`@g.us`) as a sender.
- **Names**: each spool line may carry `sender_contact_name` (`name_source: 'contact'`) and `sender_name` (`info.PushName`, `name_source: 'profile'`). Strings that look like raw JIDs are ignored. When neither exists, phone JIDs fall back to `+<digits>` and unmapped `@lid` senders fall back to `"Unsaved WhatsApp contact ·XXXX"` (last four digits, `name_source: 'raw'`).
- **Ownership**: `is_from_me` comes strictly from the bridge's `from_me` boolean (`info.IsFromMe`), never inferred from names or chat JIDs.
- **Message kinds & Amendment 7**:
  - `reaction`: points at `reaction_target_id` via `reply_to_external_ids` (never `parent_external_id`); `reaction_removed: true` emits `status: 'deleted'` with `body_text: null`.
  - `edit`: targets the edited message via `external_id = edited_target_id` with `message_kind: 'edit'` (never `parent_external_id`), keeping `edit_event_id` in metadata when distinct.
  - `forwarded_from` and `quoted_author` are emitted separately on `NormalizedSenderFact`; a bare `forwarded: true` / `is_forwarded: true` flag with no origin emits `FORWARDED_ORIGIN_UNKNOWN` (`'[unknown]'`).
- **Carried-bridge field gaps**: the carried Go bridge (`tools/whatsapp-bridge/main.go`) does not yet emit quote, forward, edit, or standalone LID-mapping fields on live spool lines. Until the bridge schema is extended, the connector emits every fact present in the spool, never guesses missing fields from text or display names, and records omitted facts in `metadata.unknown_facts` (`forwarded_from`, `quoted_author`, `edit_state`, `sender_phone_jid`).
- **`secret_redacted` Secret floor**: a spool line carrying `secret_redacted: true` is emitted with `status: 'live'`, `body_text: null`, `media_kind: 'text'`, no attachment/URL/quote/forward metadata, and `metadata: { secret_redacted: true, tier_floor: 30, tier_floor_basis: 'capture:secret_redacted' }` so replaying redacted lines always preserves the Secret floor.

## 5. Groups, Verbatim Titles, Media, and Voice Notes

- Group subjects are seeded on connect via `GetJoinedGroups`, updated on `GroupInfo` rename events and `HistorySync` conversation names, and persisted to `spool/group-names.json`. Chat and group titles preserve all accents, diacritics, punctuation, emoji decoration, and outer spaces verbatim (only empty/whitespace-only strings are ignored).
- Media types: `audio` (voice notes -> `media_kind: 'audio'`), `image` / `sticker` (`image`), `video` / `video_note` (`video`), `document` (`document`), and structured notes (`contact`, `location`, `poll`, `event` -> `text` with `metadata.media_type`). Captions ride on `text` for images/videos/documents.
- **Voice notes**: emitted with `media_kind: 'audio'`, `body_text: null`, and `attachment_ref: { local_path, mime_type, size_bytes }` so the shared extraction/transcription queue (`transcribe` job) transcribes them verbatim in whatever language was spoken. This connector never transcribes audio.
- **Disk floor**: below max(5 GB, 5% free), the bridge skips downloading and writes `download_status: "waiting_for_disk"` plus decryption/retry fields (`media_key`, `media_direct_path`, `media_file_sha256`, `media_file_enc_sha256`, `media_key_timestamp`). The connector preserves these fields in `item.metadata` without emitting a broken `local_path`; Olympus later fetches bytes over the bridge's `media.sock` Unix socket.

## 6. State-Directory Access Seam (`ConnectorContext`)

Under Olympus 2.0's strict connector boundary (`v2/scripts/check-boundaries.ts` rule 2), connector source imports only `@olympus/memory-core` and its own modules, never `node:*` or global `fetch`. Because `tools/whatsapp-bridge` exposes no HTTP API and communicates solely through its state directory, the connector reads the bridge's real state-directory files through `ctx.http` using `file://` URLs rooted at `state_dir_url` (from `sessionStore.get('state_dir_url')`, connector options, or `DEFAULT_STATE_DIR_URL`):

- `GET <root>/pairing-status.json`, `GET <root>/qr.txt`, `GET <root>/native-service-readiness.json`, `GET <root>/spool/capture-status.json` -> drive `session.begin`, `session.complete`, `session.validate`, and `identify`.
- `DELETE <root>/session.db` -> drives `session.revoke` (unlinking fails closed and preserves `sessionStore` unless the delete returns `ok` without an error payload).
- `GET <root>/spool/group-names.json`, `GET <root>/spool/`, `GET <root>/spool/<file>.jsonl` -> drive `sync` with append-only `spool_file`/`spool_line` cursors and `\n`-terminated line framing.

This keeps the connector deterministic, testable against real generated files with zero network calls through the frozen Connector conformance suite, and justifies `> 300 LOC` (under the 600-line connector ceiling, covering custom QR session lifecycle, bidirectional LID/phone & DM canonical-ID correlation, R42 + Amendment 7 sender/edit/reaction/forward facts, `secret_redacted` floor preservation, and state-dir spool replay).
