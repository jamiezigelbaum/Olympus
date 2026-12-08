# WhatsApp Provider Notes (`tools/whatsapp-bridge`)

Provider notes for the Olympus 2.0 WhatsApp connector (`v2/connectors/whatsapp/`), wrapping the carried Go daemon in `tools/whatsapp-bridge` unchanged.

## 1. Bridge Architecture, Build, and Licensing

- `tools/whatsapp-bridge` is a strictly receive-only Go daemon built on `whatsmeow` (MPL-2.0) and `go.mau.fi/libsignal` (GPL-3.0). It is carried unchanged, compiled from source on the owner's machine (`CGO_ENABLED=1 go build`, Go >= 1.26, `mattn/go-sqlite3`), and never shipped as a prebuilt binary.
- Read-only guarantee: the daemon never calls `SendMessage`, `MarkRead`, or `SendPresence`. It exposes no HTTP API and only one owner-only local Unix socket (`media.sock`, pointed to by `media-download.json`) for deferred media downloads.
- State directory: `$OLYMPUS_WHATSAPP_STATE_DIR` (mode `0700`, default `~/.local/share/olympus/whatsapp-live`), holding `session.db` (whatsmeow device keys, Secret material), `spool/YYYY-MM-DD.jsonl`, `spool/capture-status.json`, `spool/group-names.json`, `history-pending/*.pb`, `media/{audio,images,video}/`, `pairing-status.json`, and `native-service-readiness.json`.

## 2. Starting, Pairing, Listing Chats, and Unlinking

CLI flags are mutually exclusive (combining incompatible flags exits with `incompatible_modes`):

- **Pairing (`--pair-only`)**: connects (or verifies an already paired `session.db`), emits newline-delimited JSON events on stdout, writes content-free diagnostics to `pairing-status.json`, and exits without capturing:
  - `{"event":"qr","path":".../qr.png",...}` (QR codes rotate every 20s; initial code 60s; `RotateADVSecret` / `companion_reg_refresh` refreshes secrets in-place without closing the flow; `OLYMPUS_WHATSAPP_PAIR_TTY_QR=false` suppresses TTY output).
  - `{"event":"linked"}` as soon as `events.PairSuccess` fires (so the spent QR is cleared immediately and a later failure can run `--unlink`).
  - WhatsApp intentionally disconnects with status 515 right after pairing; the bridge waits up to 20s for `IsConnected() && IsLoggedIn()`, verifies the persisted device in `session.db`, then emits `{"event":"ready","status":"ready","proof":{"authenticated":true,"device_persisted":true},"capture_started":false}`.
  - Passkey-gated linking (`PairPasskeyRequest`, `PairPasskeyConfirmation`, `passkey_prologue_request`) removes the stale QR and stops explicitly with `unsupported_passkey_verification` / `unsupported_passkey_prologue_request`.
  - History-sync notifications arriving during `--pair-only` or `--list-chats` are saved undownloaded into `history-pending/*.pb` (`ManualHistorySyncDownload = true`) and drained when capture starts, because WhatsApp deletes history blobs from its servers after download.
- **Listing chats (`--list-chats`)**: requires capture to be stopped first (concurrent sessions trigger `StreamReplaced`), reads `Contacts.GetAllContacts` and `GetJoinedGroups`, and prints one JSON `{"event":"dialogs","coverage":"contacts_and_joined_groups","dialogs":[...]}` line.
- **Unlinking (`--unlink`)**: logs the linked device out of WhatsApp and clears local device state.
- **Managed capture (`OLYMPUS_WHATSAPP_NATIVE_CAPTURE=true`)**: requires a canonical lower-case UUID in `OLYMPUS_NATIVE_SERVICE_INSTANCE_ID` (never echoed in logs). Never initiates QR pairing; an unpaired `session.db` fails fast. Publishes `native-service-readiness.json` (`0600`) strictly after `events.Connected` with authenticated state. Combines with `--capture-approved` + `OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS` (`*`, comma-separated JIDs, or `kind:dm` / `kind:group` / `kind:community`).
- Fatal exits: `events.LoggedOut` and `events.StreamReplaced` exit crash-only so the supervisor marks the account `auth_error` or restarts as appropriate; transient drops use whatsmeow auto-reconnect (2s to 5m exponential backoff).

## 3. Spool Stream and Cursors

- Messages are appended to `spool/YYYY-MM-DD.jsonl` named by UTC receive date (not message timestamp), fsynced per batch. Only the lexicographically newest file ever grows, giving append-only resumable cursors (`<file>:<offset>` or opaque token).
- Only `\n`-terminated lines are consumed (unterminated trailing bytes are writes in progress). Malformed JSON lines are skipped and counted without wedging the cursor.
- Restarts may re-deliver recent offline messages; downstream upserts on `external_id` collapse duplicates idempotently.
- `spool/capture-status.json` is rewritten every minute and on connect/disconnect with `connected`, `connected_through`, `dropped_messages`, `last_dropped_at`, and `media_waiting_for_disk` (counts/times only, no content or JIDs).

## 4. JIDs, LIDs, Names, and Sender Facts (Plan 8, R42)

- JID normalization: trim, lowercase, drop `:device` suffix before `@` (matching `normalizeChatJID` in `tools/whatsapp-bridge/main.go`).
  - Phone user: `<digits>@s.whatsapp.net` (or legacy `@c.us`) -> emits both `phone` (`+<digits>`) and `provider_id` (`<digits>@s.whatsapp.net`).
  - Hidden / LID user: `<digits>@lid` -> emits `whatsapp_lid` (`<digits>@lid`).
  - Group: `<id>@g.us` -> `conversation.kind = 'group'`. Broadcast/newsletter (`@broadcast`, `@newsletter`) -> `conversation.kind = 'channel'`.
- **LID-to-phone mapping**: WhatsApp can deliver messages from the same person under either their `@s.whatsapp.net` phone JID or their `@lid` hidden ID (even inside the same DM or across a DM and a group). The bridge resolves saved names via `client.Store.LIDs.GetPNForLID`. The connector runs two-pass batch normalization and persists `lid_map` in the cursor:
  1. Ingests any explicit `lid_map` from the bridge directory/envelope and inline `sender_phone_jid` / `sender_alt_jid` / `sender_lid` fields.
  2. Correlates `!from_me` messages in 1:1 DMs where `chat_jid` is `@s.whatsapp.net` and `sender_jid` is `@lid` (or the reverse), linking the `@lid` to the peer's phone JID with `link_reason: 'whatsapp_lid_map'`.
  3. Never links by name alone and never assigns a group JID (`@g.us`) as a sender.
- **Names**: each spool line may carry `sender_contact_name` (saved in the phone's contacts; absent for the owner and unsaved senders -> `name_source: 'contact'`) and `sender_name` (`info.PushName`, sender's own profile -> `name_source: 'profile'`). Strings that look like raw JIDs are ignored as display names. When no contact or profile name exists, phone JIDs fall back to `+<digits>` and unmapped `@lid` senders fall back to `"Unsaved WhatsApp contact ·XXXX"` (last four digits, `name_source: 'raw'`).
- **Ownership**: `is_from_me` comes strictly from the bridge's `from_me` boolean (`info.IsFromMe`), never inferred from names or chat JIDs.
- **Message kinds & attribution**: supports `message`, `reaction` (`media_type: "reaction"`, `reaction_target_id`, `reaction_key`, `reaction_removed`), `edit` (`message_kind: "edit"`, `edited_target_id`), and `system`. `forwarded_from` and `quoted_author` are emitted separately on `NormalizedSenderFact`; `reply_to_id` emits `reply_to_external_ids`.

## 5. Groups, Accents, Media, and Voice Notes

- Group subjects are seeded on connect via `GetJoinedGroups`, updated on `GroupInfo` rename events and `HistorySync` conversation names, and persisted to `spool/group-names.json`. Chat and group titles preserve all accents, diacritics, punctuation, and emoji decoration verbatim (only outer whitespace trimmed).
- Media types: `audio` (voice notes -> `media_kind: 'audio'`), `image` / `sticker` (`image`), `video` / `video_note` (`video`), `document` (`document`), and structured notes (`contact`, `location`, `poll`, `event` -> `text` with `metadata.media_type`). Captions ride on `text` for images/videos/documents.
- **Voice notes**: emitted with `media_kind: 'audio'`, `body_text: null`, and `attachment_ref: { local_path, mime_type, size_bytes }` so the shared extraction/transcription queue (`transcribe` job) transcribes them verbatim in whatever language was spoken. This connector never transcribes audio.
- **Disk floor**: below max(5 GB, 5% free), the bridge skips downloading and writes `download_status: "waiting_for_disk"` plus decryption/retry fields (`media_key`, `media_direct_path`, `media_file_sha256`, `media_file_enc_sha256`, `media_key_timestamp`). The connector preserves these fields in `item.metadata` without emitting a broken `local_path`; Olympus later fetches bytes over the bridge's `media.sock` Unix socket.

## 6. Spine Bridge-Host Seam (`ConnectorContext`)

Under Olympus 2.0's strict connector boundary (`v2/scripts/check-boundaries.ts` rule 2), connector source imports only `@olympus/memory-core` and its own modules, never `node:*` or global `fetch`. Because `tools/whatsapp-bridge` speaks CLI/JSONL/Unix-socket rather than HTTP, the connector drives the bridge through `ctx.http` + `ctx.sessionStore` against a spine-hosted local bridge endpoint (default `http://127.0.0.1/bridge/whatsapp`, overridable via `sessionStore.get('bridge_url')` or connector options):

- `POST /session/pair` -> runs `--pair-only` and returns QR payload/path or unsupported-passkey notice.
- `POST /session/complete` -> confirms `ready` receipt (`authenticated && device_persisted`) and linked JID/LID.
- `GET /session/status` -> reads `capture-status.json`, `native-service-readiness.json`, and `session.db` pairing state.
- `POST /session/unlink` -> runs `--unlink`.
- `GET /events?cursor=<opaque>` -> serves either raw newline-delimited spool lines (`application/x-ndjson`, exact `spool/YYYY-MM-DD.jsonl` shape, with optional `x-wa-next-cursor`, `x-wa-done`, `x-wa-lid-map`, `x-wa-group-names` headers) or a JSON envelope (`{ events, next_cursor, done, lid_map, group_names, self_jid, self_lid }`).

This keeps the connector deterministic, testable with zero OS/network calls through the frozen Connector conformance suite, and clean under `> 300 LOC` justification (covering custom QR session lifecycle, LID/phone bidirectional correlation, R42 sender facts, and all bridge payload/media/reaction/edit shapes).
