# Changelog

## 2.0.4 - 2026-12-24

### Evernote resumable sync, withheld attribution, WhatsApp chat titles, SQLite query performance, and migration UX

- **Query & startup performance at 1.5M+ items (`@olympus/memory-core`):** Eliminated full-table scans on recursive item deletes (`write_delete_descendants` `CROSS JOIN`), `top_level_only` dated-first lists (`+parent_item_id IS NULL`), `/v1/verbs/answer` coverage stats (`read_cov_*` partial indexes, `9.2s → 13ms`), ingestion audit/reconciler queries (literal `tier != 30` partial-index bindings; startup readiness `28s → 3.3s`), and common-term FTS queries (exact two-stage BM25 pre-ranking `read_fts_top` + deferred `people`/`folders` facet joins in `cnt_srch_all`).
- **Privacy judge & ingestion audit hardening (`@olympus/memory-core`, `@olympus/olympus`):** Evaluated effective Confidential level (`ownRecord && secureKind !== 'none'`) before category normalization in `readJudgeReply` while preserving fail-closed Private validation, added explicit enum guidance to the judge prompt, and recognized `encrypted_pdf` and `migrated_unextracted` as explained skip reasons in `getIngestionAudit` (`olympus doctor --ingestion`).
- **Evernote notebooks-first & resumable sync (`@olympus/connector-evernote`):** Emits owned notebook folders (and persists them to cursor state) immediately after notebook discovery—including partial notebooks discovered before a `429` during `>100`-notebook fan-out—so per-notebook privacy rules and sync modes are available right away. Syncs owned notebooks incrementally notebook-by-notebook, skips `listNotes()` for `skip`-mode notebooks, and checkpoints `pass_done_notebooks` in the cursor so rate-limited backfills resume cleanly instead of restarting from scratch.
- **Withheld attribution across verbs, MCP, and Dashboard (`@olympus/memory-core`, `@olympus/olympus`, `@olympus/dashboard`):** Added `tier_source` to `SearchHit`, `ReadItemPayload`, and `FormattedMessage`, plus `withheld_by_source` counts on `list`, `search`, and `read` (and MCP verbatim read headers) so agents and owners can immediately distinguish `pending` sort-queue items from `owner_rule`, `judge`, and `manual` holds. Updated **Privacy → Your items** to display `Waiting to sort`, `Waiting to sort (Confidential)`, `By rule`, `By judge`, `Set manually`, and pending counts on chat bursts.
- **WhatsApp chat title protection, DM self-healing, and `migrate-v1` names (`@olympus/memory-core`, `@olympus/migrate-v1`):** Prevented raw JID, phone, unsaved-LID, and attachment-filename fallbacks from overwriting real conversation titles; backfilled empty/fallback DM titles from non-owner, non-Secret participants and item senders (including an automatic one-time heal on upgrade via reconciler v7); and updated `migrate-v1` to load WhatsApp group names from `whatsapp-live/group-names.json` and non-owner DM sender labels instead of locking attachment filenames or raw JIDs as chat titles.
- **Post-migration reconnect & headless macOS `doctor` hints (`@olympus/migrate-v1`, `@olympus/olympus`):** Added `sources_needing_sign_in` and a post-migration reconnect checklist to `migrate-v1`, distinguished migrated-never-synced sources in **Home → Needs you**, and added a `macos_headless_keychain` warning in `olympus doctor` pointing headless/SSH macOS users to `olympus credentials rekey --backend key-file && olympus setup --system`.
- **Tinfoil SDK v2.1.0 (`@olympus/models`):** Upgraded `tinfoil` to `v2.1.0` with V3 attestation and `RouterHTTPClient`.

## 2.0.3 - 2026-12-21

### Connectors, multi-user tokens, headless macOS, and query performance

- **Evernote MCP OAuth 2.1 + PKCE + DCR connector (`@olympus/connector-evernote`, `@olympus/memory-core`, `@olympus/olympus`):** Replaced the API-key placeholder with the official Evernote MCP OAuth connector (`https://mcp.evernote.com/mcp`, `read` scope, Dynamic Client Registration, RFC 8707 `resource` indicator). Supports Streamable HTTP JSON & SSE responses, `readOnlyHint` enforcement, owned-notebook filtering, >100 notebook fragment enumeration, 2,000-cap date splitting, `full`/`names_only`/`skip` notebook sync modes, shared-note exclusion, ENML-to-text, safe deletion caps, and attachment `fetchOriginal` with MD5 verification.
- **Per-agent tokens & separate-user MCP (`@olympus/olympus`, `@olympus/dashboard`):** Added `/v1/tokens` list/issue/revoke endpoints (with fresh passkey touch on dashboard mint/revoke, dashboard-only gating for secure-model agents, no delegated CLI token minting, and `approval_channels: []` on delegated MCP/relay tokens), `olympus token list|create|revoke`, Dashboard **Settings → Connected agents & tokens**, and `olympus mcp --token-file` / `OLYMPUS_TOKEN_FILE` / `OLYMPUS_TOKEN` so agents running under another OS user account can connect directly to `127.0.0.1:41900` without filesystem access to the owner's data directory.
- **Headless macOS `LaunchDaemon` & offline credential re-key (`@olympus/lifecycle`, `@olympus/olympus`):** Wired `OLYMPUS_KEY_BACKEND` into the engine daemon, added offline `olympus credentials rekey --backend <key-file|keyring|systemd-cred>` to migrate `credentials.enc` without losing stored secrets, and added `olympus setup --system` (`renderLaunchdDaemonPlist` with `UserName` + `OLYMPUS_KEY_BACKEND=key-file`).
- **Remote HTTPS dashboard & mobile approvals (`@olympus/olympus`, `@olympus/dashboard`):** Added `--dashboard-url <https://...>` to `olympus setup` (persisting `OLYMPUS_DASHBOARD_BASE_URL` for Tailscale Serve HTTPS + WebAuthn passkeys) and made `/approvals/:approval_id` mobile-friendly with full-width touch buttons.
- **Query performance, MCP source registration, Messages idle heartbeat, and shutdown safety (`@olympus/memory-core`, `@olympus/olympus`):** Added migration `0014` dated-first list/FTS indexes eliminating temp B-tree sorts, wired registered sources into MCP tool schemas, added Apple Messages idle heartbeat, and fixed unhandled rejections on background source/status pre-warm `.finally()` chains during engine shutdown.

## 2.0.2 - 2026-12-20

### Ingestion reliability, extractors, and performance

- **Fast vs. slow extraction lanes & write-path hardening (`@olympus/memory-core`):** Separated fast CPU document extraction (`pdftotext`, OOXML, text) from slow model-backed media extraction (`see`, `transcribe`) so slow images or audio never starve PDFs, screening, or embeddings. Fixed destructive `body_text: null` metadata re-upserts, re-extraction on binary revision changes, parent-to-child deletion cascading, empty-string embed skipping, sticky wake-timer retries, and typed `fetchOriginal` error handling (`too_large`, `transient`, `not_found`, `auth_expired`).
- **WAL read worker pool & main-thread responsiveness (`@olympus/memory-core`, `@olympus/olympus`):** Offloaded heavy SQLite read operations to a dedicated read-only WAL worker pool, eliminated startup folder scans via `folder_sync_dirty` (schema v13), added `2.5s` resilient `/v1/limits` fallback for MCP `tools/list`, added `Connection: close` on loopback model server calls, and fixed `rearmWakeTimer` livelock and queue-loop yields.
- **Fair & prioritized privacy judging + streaming export (`@olympus/memory-core`):** Added fair per-source judge lanes, short-item judge batching, priority judge targeting, and scoped streaming JSONL export.
- **Extractor upgrades (`@olympus/extract`):**
  - Added scanned-PDF OCR fallback via batched sandboxed `pdftoppm` (4 pages per call) routed through the single P9-audited image extractor, plus `encrypted_pdf` skip classification.
  - Added dynamic **HEIC / HEIF / AVIF** decoding inside the Wall 1 + Wall 2 sandbox using `heif-convert` (Linux/macOS when installed) or FFmpeg 7+ (macOS/Linux), and added `libheif-examples` to Linux CI.
  - Lowered the prepared PNG cap to `6 MiB` with a `960px` tertiary downscale fallback so dense high-megapixel photos never exceed provider JSON body limits.
  - Added **ZIP64** and OLE2 detection to OOXML extraction, inline Excel `xl/sharedStrings.xml` resolution, safe XML entity decoding, Apple `.caf` and zero-padded MP3 sniffing, Linux `/usr/share/poppler` and Intel macOS `/usr/local/Cellar` sandbox reads, and Linux `bwrap` `128+signal` retry classification.
  - Fixed multi-chunk audio retries so transient or preempted chunk errors retry instead of permanently committing partial transcripts.
- **Self-healing reconciler v5 & folder promotion (`@olympus/memory-core`, `@olympus/olympus`):** Removed the 2,048-row pagination cap on reconciler upgrades, healed v1 failed items without stored originals when `fetchOriginal` is supported, auto-backfilled `names_only` → `full` promoted subtrees, auto-triggered full recrawls on `skip` → `full`/`names_only` folder promotions, and cleaned up legacy parked empty-text `embed` rows.
- **Connector hardening across all sources:**
  - **Captioned media extraction:** WhatsApp, Telegram, and Apple Messages media items with captions now extract attachment content and merge it with the caption instead of skipping extraction.
  - **Apple Messages:** Added local attachment staging into `spool/media/` (`attachment_ref` + multi-attachment child items), preserved Contacts across all message chunks, added local scheduled sync when the local macOS reader is present without forging `last_success_at` on Linux push servers, and updated `/v1/ingest` to refresh `last_success_at` on accepted push batches.
  - **Archive imports:** Added full MIME decoding for `mbox` archives (RFC 2047 headers, base64/quoted-printable, recursive multipart, text & binary attachment child items), `chunkArchiveBatch` / `parseArchiveContentBatches`, and guarded JSON parsing (`ArchiveParseError`).
  - **X:** Fixed `posts` part labeling, ignored partial per-item `p.errors` in bookmark folders when `p.data` is returned, and chunked folder lists/members to `PUSH_BATCH_MAX_ITEMS`.
  - **Dropbox, Gmail, Google Drive, Readwise, Evernote, WhatsApp, Local Files:** Fixed HTTP `403`/`409` and transient OAuth refresh classification, out-of-order folder placeholder hydration, Dropbox post-409 re-emit and 2–64 MiB text handling, Gmail incremental history streaming, GDrive `410` token reset and `getFolderSyncMode`, Evernote chunking and `retry_after_ms`, Readwise multi-batch folders, WhatsApp/Local Files poison-pill `.jsonl` quarantine, and capture helper pipe draining + uptime backoff resets.
  - **Scheduler & freshness:** Dynamically refreshed `knownAccounts` on schedule re-arm and account lifecycle changes, skipped `paused`/`auth_error` accounts in non-forced freshness requests, and used fresh account state on failure catches.

## 2.0.1 - 2026-12-16

### Security & packaging fixes

- **Hardened `olympus_export` symlink checks (`@olympus/olympus`):** Rejects symlinks at every path segment (including the final file target and dangling symlinks), enforces case-insensitive protected workspace roots (`.git`, `.openclaw`, `SOUL.md`, `AGENTS.md`, etc.), re-verifies parent `realpath` after directory creation, and opens export files with `O_NOFOLLOW` to prevent TOCTOU symlink writes outside the agent workspace.
- **Packaged plugin icon (`assets/icon.png`):** Includes the approved 512×512 crowned mountain & summit palace icon in the OpenClaw / ClawHub package tarball (`olympus-2.0.1.tgz`).
- **Installer & site polish:** Updated post-install instructions to link to `https://olympusplugin.ai/install` and removed the stale `open-private.js` script on `/open/private/`.

## 2.0.0 - 2026-12-14

Olympus 2.0 is a ground-up architectural rebuild of Olympus on one unified SQLite spine, strict package boundaries, OS-sandboxed local extraction, passkey-protected local controls, and a clean five-verb surface across OpenClaw, MCP, CLI, and remote relay apps.

### Highlights

- **Single SQLite spine & derived work queue (`@olympus/memory-core`).** All 11 sources (Gmail, Google Drive, Dropbox, Local files, Archive imports, X bookmarks, Telegram, WhatsApp, Readwise, Evernote, and Apple Messages on macOS) flow through one transactional write path (`store.upsertItem`), one unified FTS5 + packed binary/exact float32 vector index, and a bounded background queue (`extract` → `screen` → `judge` → `embed`).
- **Per-item privacy tiers: Internal, Confidential, and Secret.** Every item is judged individually on its own content (automatic labels can be wrong), with explicit owner rules overriding by specificity (`item` > narrowest folder/chat > `account` > `source` > `judge`). Once recognized as Secret, an item's body is cleared (`NULL`), zero chunks/FTS/vectors are stored, and it is never sent or answered from (recognition can miss secrets that do not match known patterns).
- **Explicit Confidential disclosure gate & local audit log.** Supports **Send it** (default) and **Ask me first** modes. In **Send it**, direct owner chats receive Confidential items when asked with a clear marker and a per-turn raw read cap (10 distinct items), while background/group/untrusted callers remain blocked. In **Ask me first**, non-secure AI apps receive only a withheld notice until explicit owner approval (OpenClaw inline approval or local dashboard approval page). Disclosures are logged locally in `audit.jsonl`.
- **No-network OS-sandboxed extraction (`@olympus/extract`).** File, PDF, and media extraction runs inside a no-network OS child sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux) restricted to the single input file, minimal OS runtime libraries, and an isolated scratch directory.
- **Passkey-protected local dashboard (`@olympus/dashboard`).** Served on loopback (`127.0.0.1:41900` by default) with WebAuthn passkeys (`@simplewebauthn/server`, requiring user verification), optional scrypt passphrase fallback, CSRF protection, fresh-touch confirmation for sensitive privacy changes, drill-down folder/label sync-mode pickers (`full` / `names_only` / `skip`), inline per-item privacy controls, People merge/rename, and Activity log.
- **Six-job secure model router (`@olympus/models`).** Declarative `models.yaml` catalog supporting local models on your computer, Tinfoil sealed hardware (TEE attestation verified on each connection), and Venice (under Venice's own terms), with per-provider daily spend tracking.
- **Five clean agent verbs + binary export.** Thin OpenClaw plugin (`dist/index.js`, `openclaw.plugin.json`, `openclaw >=2026.12.5`), stdio MCP server (`olympus mcp`), remote MCP relay bridge (`olympus relay`), and CLI (`olympus`) all share `olympus_list`, `olympus_read`, `olympus_search`, `olympus_answer`, `olympus_manage`, plus `olympus_export` for exporting original files to an agent workspace.
- **Self-healing ingestion & diagnostics.** Versioned ingestion reconciler, typed skip/failure reasons, `olympus doctor --ingestion` completeness audit, `olympus folder-mode`, and `olympus prune` for safely removing junk files and skipped-folder items.
- **Read-only v1 → v2 migrator (`olympus migrate-v1`).** Streams existing Olympus 1.x data roots strictly read-only with a mandatory pre-migration backup, carries compatible embeddings and owner rules forward without ever lowering a v1 privacy tier, and verifies row-by-row parity with `--verify-only`. See [docs/UPGRADE_V1_TO_V2.md](docs/UPGRADE_V1_TO_V2.md).

### Breaking changes & removed 1.x features

- Default data directory moved to `~/Library/Application Support/Olympus2` (macOS) and `~/.local/share/olympus2` (Linux), with default loopback port `41900`. Existing 1.x data directories are never modified automatically; migrate with `olympus migrate-v1`.
- Tier labels renamed from `Personal` / `Private` / `Secret` to `Internal` / `Confidential` / `Secret`.
- Minimum OpenClaw host version is now `>=2026.12.5`; minimum Bun runtime is `1.4.5`.
- Removed 1.x features that are intentionally not part of 2.0: `zkAPI` anonymous questions, source watches, in-app ChatGPT Private-questions panels, four sovereignty presets, and staged install rollbacks.

### Known issues / notes in 2.0.0

- On macOS headless or synthetic-`HOME` environments without an accessible Keychain, `credentials.enc` requires `OLYMPUS_KEY_BACKEND=key-file` (owner-only `0600` key file) instead of the default macOS Keychain backend.
- The ChatGPT directory reviewer path (`/openai/mcp`) on `connect-relay` remains pinned to the submitted listing while review is open; Olympus 2.0 remote MCP apps connect via `/mcp`.
- Connecting WhatsApp uses an unofficial linked-device client (`whatsmeow`), which WhatsApp's terms do not allow; it is shipped as Go source and built locally.

## 1.5.0 - 2026-12-09

Olympus 1.5 is the last feature release of Olympus. After it, Olympus gets security fixes only.

- **A source never stops quietly.** When Gmail, Google Drive, Dropbox or another connected source stops accepting Olympus's sign-in, Olympus refreshes it once, then shows Needs reconnect on the source, on Home and to your agents, with one Reconnect button. Reconnecting the same account picks up where it left off, with the same choices. A source that has gone quiet for too long is flagged, and retries wait at most an hour. A source waiting for you to choose which mail or folders to include says so on Home, on Sources and to your agents, with its Choose button.
- **WhatsApp tells you apart from the other person.** Your own messages show as You, and the sender is kept apart from the chat's name in answers, the dashboard and for your agents. Messages imported before 1.5 keep their old labels.
- **Pick several notebooks or folders at once.** The Evernote notebook picker and the folder pickers have checkboxes, a filter, Select all, Select none and one Save.
- **Model downloads don't hang.** A download that stops sending data is retried and resumes where it stopped, the file is checked when it finishes, and a failed download has Try again on the dashboard. When you update, the new private model is downloaded before Olympus switches to the new version.
- **Better answers.** The private model reads more per answer, including several files for one question and the right passage inside a long file; chats bring in the neighbouring messages; and a weak first search gets a follow-up.
- **Set a whole source as Private yourself.** A privacy rule can now cover a source, and Olympus rechecks items when you lower one.
- **Answers find recent things and read whole items.** Questions about what was saved or said lately search by date as well as by words; an answer can read a whole long item when an excerpt isn't enough, and its citations line up with what it says. Voice notes keep their titles, X bookmarks their save dates, and WhatsApp groups their names.
- **Calmer Home and Sources.** A source that is caught up shows as caught up, without warnings for files that are only waiting.
- **A failed update is undone safely**, and Olympus no longer stalls the dashboard or drops work because a clock ran out.
- Claude: after this update, Claude may ask once more before it uses Olympus's answer tool. Choose Always allow again and it stays allowed.

Known issues in 1.5:

- Privacy judging can fall behind while you ask many questions in a row; it catches up when you stop.
- After you unpair WhatsApp or Telegram, Olympus restarts its background service once.
- A WhatsApp contact you renamed may still show its older name in answers.
- The Evernote picker still says "folders" where it means notebooks.
- In ChatGPT, a slow Private answer's panel gives up after 2 minutes; Try again opens the finished answer.
- On Linux, some setup text still says "Mac" and "up to a minute".
- The small built-in private model can miss a fact that a larger model finds.

- **After updating from 1.4.x, run `olympus dashboard` once to unlock the dashboard.** A browser that last opened 1.4.x shows "Dashboard controls are locked" until then: the dashboard now also needs a per-browser unlock key, so a server on another port of this computer can't use the owner's cookie (#1187).

## 1.4.4 - 2026-11-10

- **On a Mac, only the account that runs Olympus gets the owner controls.** Another standard account on the same Mac could open the dashboard as the owner. Olympus now checks that a local dashboard session comes from the account that runs it, and refuses any other (#1153, #1179).
- **A forwarded owner socket no longer unlocks the dashboard on its own.** On Linux, `olympus remote open` forwards the owner socket to another computer; unlocking the local owner controls now also needs the owner's signed dashboard session, as on the Mac. Each normal way of opening the dashboard already carries one (#1188, #1196).
- **Approving an AI app's connection needs the owner.** The Connect button on Olympus's own approval page now works only from the browser holding the owner's dashboard session, or over the Linux owner socket, so another account on the same computer can't approve a connection (#1186, #1197).

## 1.4.3 - 2026-11-10

- **Ask answers while Olympus is busy judging.** On a large install that was judging privacy, an Ask could freeze the dashboard for over a minute and then say every source was left out. Search no longer rebuilds each store's hidden copies on every question, a source isn't dropped just because the engine was busy when its time ran out, and the dashboard status no longer rebuilds them on each refresh either (#1079, #1091, #1056).
- When sources were too busy to search in time, the answer names them and says to ask again; when no source could be searched, it says so instead of saying the answer isn't there. Sources that were never set up are no longer listed as left out (#1091).

## 1.4.2 - 2026-11-08

- **`olympus settings show`**: your agent can read every dashboard setting as JSON, so it no longer has to ask you what's on screen (#1051).

## 1.4.1 - 2026-11-08

- **Upgrading a large install no longer rolls back.** `olympus worker upgrade` waited only 15 seconds for the new worker to answer. On a big archive the worker takes longer to open its stores, so the upgrade gave up and rolled back to the previous version, which can't open the newer stores and kept restarting. The upgrade now waits up to 3 minutes while the new worker's service stays active (#1040, #1041).

## 1.4.0 - 2026-11-08

- **A new dashboard.** Four tabs across the top: Home, Sources, Privacy and Settings. Home shows one status line, what needs you and what is in progress (#996). Sources shows each source with its logo, a ··· menu per source and an Add a source sheet (#993). Privacy splits into Private questions and Privacy rules, and Privacy rules has model pickers: the models you can use as choices, plus Add a model (#981, #988). Settings holds the rest (#990). Dialogs close with X, Esc or a click outside.
- **Privacy is judged message by message.** Telegram no longer files messages Private because of which chat they came from: the judge decides each one by what it says (#599). Mentioning a record, a whiteboard photo and an unrelated Secret no longer make an item Private on their own (#995, #633, #636, #715). Direct chats and small groups are judged before large groups (#958), and trivial text of your own is settled without the judge (#931).
- **Faster privacy judging.** Likely Personal items are cleared using their embeddings before the judge runs, the prefilter learns from labels the judge already settled, and store scans no longer hold up the judge (#960, #941, #989, #999). You can choose cloud judging on Venice with a hard spending limit and see estimates first (#933).
- **Answers come first.** A question from ChatGPT or another app is answered as soon as it is ready, without waiting for privacy judging, and every question is answered with no hourly allowance (#620). Built-in models run off the main thread, so the dashboard keeps answering while a model loads or a first import runs (#784). The "still checking" note shows when a Private answer is handed off (#603). New items no longer wait behind a steady stream of questions to be checked for privacy, and an app is told when new items are still being checked instead of getting no results (#1030, #1035).
- **Search finds a message by one distinctive word** shared with the question (#710). `olympus source answer` works on an install without OpenClaw, keeping the answer route you chose (#725).
- **Linux.** The built-in models start on machines without a usable GPU instead of crashing on the GPU attempt (#719), "Confirm it's you" works when the ChatGPT browser isn't the default browser (#631), and the installer says when it cannot run systemctl instead of asking you to upgrade systemd (#1006).
- The Telegram chat picker is on the card, with each chat labelled (#712). OpenClaw installs get an `olympus` command (#774). A restart shows as a restart, not first-run setup (#720). A dropped folder imports even when the browser can't read one entry (#783). The Gmail picker shows its count only when the whole list loaded (#779). On Linux, `worker.env` writes its PATH quoted, and an upgrade fixes an older unquoted line (#711).

## 1.3.4 - 2026-11-05

- **The dashboard stays available on a busy, large install.** Building status, counting unreadable files and rebuilding a store's hidden copies no longer hold the engine for seconds at a time, so reads keep answering while big sources import (#797, #798, #804, #805, #808, #809, #811, #813, #817, #830, #834, #838, #839, #858, #859, #860). Long requests between Olympus's own parts no longer drop after 10 seconds (#857).
- **Ingestion keeps moving, and only real failures are called errors.** Retries and repairs show as progress; a file Olympus truly cannot read says why. Files still waiting to be read are not counted as unreadable (#818, #821, #831, #836). Large scanned PDFs get OCR time in proportion to their size (#820). Attachment extraction pauses when Google's request budget runs out instead of failing items, and Gmail's daily budget is now 1,000,000 requests (#810, #835).
- **Privacy judging keeps up.** Every source's privacy questions take turns, a local model can take several at once, and items filed Private only because their question went missing are judged again (#802, #822, #823, #826, #827, #832, #853).
- **Connect on WhatsApp and Telegram pairs right on the card.** WhatsApp pairing survives a slow first build, finds Go and a C compiler on its own, and says when Go is missing (#850, #851, #854).
- A source's Details for support stays open when the page refreshes (#856). A used or expired dashboard link opens the dashboard (#848).

## 1.3.3 - 2026-11-03

- **The dashboard keeps answering while sources import.** A first import of several large sources could hold the engine at full load, so the dashboard said Olympus could not reach your computer until the imports ended (#786).
- A Mac in server mode can turn server mode off from the dashboard. If no one is signed in to the Mac's desktop, the dashboard says to sign in first, and Olympus keeps running (#785, #788).

## 1.3.2 - 2026-11-03

- **Run Olympus on an always-on Mac.** Choose "Always on, as a server" on the dashboard, or turn on Keep Olympus running when no one is logged in. Your Mac asks for an administrator password once; after that Olympus starts after a restart without anyone logging in (#751). A new help page covers accounts, FileVault, the network and agents for this setup (#753).
- **Agents on another account or your tailnet.** On the Agents page, choose Agent on another account of this computer or Agent on my tailnet. Each agent gets its own address and key, which you can revoke. Neither opens Olympus to your local network or the internet (#764).
- **No Terminal after install.** Remote access has a switch on the dashboard (#748). Every failed source card has Copy details, and the Help page has Copy system report, with no names, messages or file paths (#747). Built-in model downloads show their progress (#750), and the Private-answer mode you chose is shown and can be changed on screen (#749). The Mac installer's closing text no longer assumes ChatGPT (#752).
- Paired WhatsApp and Telegram cards name the linked account and lead with Choose chats; Pair again stays as a secondary button (#762).
- The dashboard header names this computer and the account Olympus runs as.
- Linux upgrades from older installs keep working, and anonymous questions held by an interrupted payment are recovered (#734, #735, #740).

## 1.3.1 - 2026-11-03

- **WhatsApp pairing works again.** After the scan, Olympus could not read the chat list when someone was in two of your groups, so pairing failed although your phone showed Olympus as linked (#744). Olympus also now reports WhatsApp's current version, which WhatsApp requires to link a device; with the old one, the phone said "Couldn't link device" (#759).
- If a WhatsApp pairing fails or you cancel it after scanning, Olympus removes itself from your phone's linked devices and says whether it could (#746).
- A failed pairing says which step failed and has Copy details, a short report with no names, numbers or chats, to send to support (#745, #747).
- Evernote's Choose folders loads for accounts with more than 100 notebooks (#743).
- Privacy follow-up questions are written from your own description (#742).

## 1.3.0 - 2026-10-31

- **Files on this computer reads Desktop, Documents, Downloads and iCloud Drive on a Mac.** The installer brings a signed, notarized Olympus Engine helper, so macOS asks you once to allow each folder (#654).
- **A new install asks how to answer with Private items.** Local first (recommended) or local only. Until you choose, nothing leaves your computer and no source is read remotely. Without a Venice key, the built-in model answers on your computer (#591).
- **Guided setup on the dashboard.** Dropbox, Venice, Google (with your own Google app, step by step), Telegram and X each open a short step sheet with Back and Next, and check what you paste before saving.
- **Pair Telegram and WhatsApp from the dashboard, and choose which chats Olympus reads.** Pairing alone reads nothing. Choosing chats never decides what is private: each message is still judged on its own. Pairing again with a different WhatsApp account asks for its chats again.
- **Privacy in your own words, on the main page.** What you write is shown in full with Edit, follow-up questions sit beside it, and always-private rules apply as soon as you add them (#618).
- **Secrets are named.** When only a Secret matches, ChatGPT and other apps say to look on your computer, and the Inbox shows the matching Secret's location (#611, #612, #622).
- Answers in ChatGPT and other apps name their sources instead of showing bare [E1] (#590).
- Chat search ranks the message that answers the question ahead of the newest ones (#619).
- The "Private check still running" notice stays when an answer takes longer (#623). Waiting Private questions record why they retry and stop after a limit (#594).
- On a Mac, `olympus doctor` checks the runtimes Olympus actually uses (#578, #624).
- The dashboard sign-in link stays available in Safari (#579).
- The dashboard shows when another worker owns your data, with a fix (#630). A deliberate engine restart no longer counts as a crash.
- Anonymous answers are not offered to remote apps while they are off (#617).
- Disconnected sources' data can still be opened and deleted (#615).
- Connecting Evernote says to leave only View ticked on Evernote's consent screen (#616).

## 1.2.2 - 2026-10-30

- Olympus supports Ubuntu 24.04 LTS on x86_64. On Ubuntu, restarting or stopping Olympus could be refused because it checked too early that the previous engine had stopped. It now waits for systemd to finish (#642).
- Run `olympus zkapi check-confinement` to check whether anonymous answers are ready and see any steps needed (#639).

## 1.2.1 - 2026-10-29

- On Linux, an Olympus link opened right after another Olympus window now opens. Before, a second open within ten seconds was refused, so the link did nothing until it was clicked again.
- When you describe what is private to you, only the kinds you name are Private. A message about a child's check-up stays Personal if you said appointments are fine to share (#625).
- Telegram keeps syncing when its private Python environment is removed, for example by clearing the cache: Olympus installs it again on its own. If it cannot, the dashboard says Telegram capture could not start, instead of Telegram going quiet.

## 1.2.0 - 2026-10-28

- **Confirm it's you works from any browser.** The confirmation window shows a code, and you approve when it matches (#631).
- Olympus sets no limit of its own on how much you use it: no caps on questions or on Inbox answers.
- On the small built-in model, text that reads like your own records stays Private.
- **Import your archives.** Each source's card has Import an archive, with a picker for that source's own exports. Drop an export or a whole folder onto the dashboard and Olympus imports a copy of it; your original is never touched. Exports from anywhere else go under Other archives.
- **One history per account.** A Gmail Takeout export joins your Gmail source, a Telegram Desktop export joins your live Telegram, and a WhatsApp chat export joins the WhatsApp history it overlaps. What both bring is stored once.
- **Reflect, Roam and Evernote** are sources of their own. Evernote exports come with their attachments.
- **Choose which Evernote notebooks Olympus reads.** Only notebooks you own are offered, and a notebook can be marked always Private. An Evernote account connected before this update waits until its notebooks are chosen once (#601).
- **Attachments and media are items of their own.** Gmail attachments (live mail and Takeout alike), Evernote attachments and WhatsApp pictures and videos are each read and judged on their own, so a payslip attached to a friendly email can be Private while the email stays Personal. Telegram photos and files, from live capture and from exports, are read the same way.
- **An archive import reads everything it can,** including Telegram account details and service messages, and the dashboard tells what could not be read apart from how it was read.
- **WhatsApp pairs on a Mac without developer tools.** The installer brings a prebuilt, checksummed WhatsApp bridge, so pairing no longer needs Go and a C compiler on Apple silicon.
- **Live Telegram and WhatsApp capture is sturdier.** Any size of backlog is read, a lost position is recovered, dropped messages are counted, and the dashboard tells a quiet account from one that stopped.
- **Each source keeps its data in its own folder.** Existing accounts move into their folders when Olympus starts after the update. Delete, Export and uninstall work from the same record of what each account owns.
- **Every store indexes for meaning the same way,** whatever source filled it, and catches up on items still missing vectors (#600).
- Answers: a question with no matching evidence says so instead of failing, and a Private file matched only by its name, or a file Olympus never read, no longer withholds the whole answer.
- The privacy check no longer counts files still waiting to be read as missing a question.
- An Inbox delete that removed nothing says so and keeps the answer.
- The archive picker hides hidden (dot) folders.
- Every dashboard press says what happened: Ask with no question asks for one, a disabled Save says why, Connect keeps saying the sign-in opened in another tab, and a signed-out page reloads instead of going quiet.
- Delete indexed data no longer stops the Gmail source when it runs before the source has started.
- Open on this computer works for files whose path has spaces or other special characters.
- **Telegram pairing installs what it needs.** The first `olympus connect telegram --pair` sets up Telethon in Olympus's own Python environment; nothing has to be installed by hand.
- **Pairing Telegram or WhatsApp reads every chat** with no chat question to answer. Each message is still judged Personal, Private or Secret by what it says. Telegram reads your most recent chats, up to 200; a chat started later is read after you pair again.
- A disconnected source keeps offering Delete indexed data while its items are still stored.
- Asking the same Private question again later gets a fresh answer instead of the earlier one.
- Index status names Files on this computer.

Known issues:

- Telegram and WhatsApp search can rank the newest messages level with the best match, so an older message that answers the question may be missed (#619).
- Answers on your computer can take several minutes while sources are syncing (#620).

## 1.1.0 - 2026-10-16

- Questions agents send that need your Private items are answered on your computer automatically; the agent links you to the answer in Olympus, and answers wait in the new inbox.
- Ask a question in Olympus and choose which model answers: the local model on your computer, a zkAPI model that reads only your question and isn't told who's asking (what you ask can still identify you), or a Venice model. Every answer lands in the inbox on your computer.

## 1.0.1 - 2026-10-15

- On Linux, signing out ends the owner session, saving settings keeps your Olympus window working, Olympus opens in one window without a flash, computers without IPv6 keep their dashboard, Confirm continues the original page automatically, and browser confirmation opens are capped at six per hour.
- On Linux, fixed a way for another account on the same computer to intercept the one-time sign-in that opens the Olympus window. Olympus 1.0.0 had it.
- Connecting an agent no longer shows an expired approval after it worked.
- Private search finds items when not every word matches, keeping readable content ahead of title-only matches. For longer questions, one shared common word is not enough to report a Private match to your AI app.
- Progress finishes when names-only copies have content elsewhere; items settled without readable content appear under problems with a way to find them.
- Private items can be found by meaning, on your computer only. Installs still on the 1.0.0 default privacy settings switch over automatically, keeping your other settings; privacy settings managed by OpenClaw stay as they are.
- Fixed content and prepared answers remaining available after an item moves from Personal to Private: the Personal copy's text and search vectors are removed, and an answer prepared from the item before the move is withheld. Copies 1.0.0 left behind are removed after you update, once the Private copy is confirmed to hold the content.

## 1.0.0 - 2026-10-14

- ChatGPT connection steps now start in Plugins and explain when to turn on Developer mode.
- Anonymous answers show Add zkAPI before the turn-on switch when zkAPI is not set up; adding it asks you to finish setup without repeating the key step.

- An out-of-date Linux dashboard window asks you to close it and open Olympus again.

- Progress finishes when everything allowed by your privacy settings is ready. Private items kept out of search indexing no longer leave it stuck at 0%; unmeasured progress stays unmeasured.

- On Linux, the Olympus window keeps working after you change a setting.

- Olympus tells you when a new version is available, with the command to update.

- **Stuck privacy checks recover automatically.** Missing questions are restored from stored text when possible; otherwise items settle as Private. Deleted items stop waiting. While privacy checks hold search indexing, the dashboard says Waiting to be checked.

- Linux upgrades preserve privacy preferences and keep settings inside the installation so purge removes them.
- **Missing Dropbox folders.** Names a missing chosen folder and offers Choose folders. Other folders keep syncing; missing folders are checked once a day.
- **Olympus 1.0.** The first full release, for Mac and for Omarchy Linux.
- **Olympus on Linux.** A standalone engine that runs as your user (Omarchy
  first): an installer and uninstaller, an Omarchy launcher and status
  widget, keys in the desktop keyring, and the same dashboard as on a Mac.
  On Omarchy the dashboard opens in its own app window, and the app launcher shows the Olympus mountain icon.
  Anonymous answers (zkAPI) work on supported Linux x64 computers after the
  network isolation checks pass, using zkAPI 0.1.6-olympus4 or a later
  reviewed build. Older Linux builds show the existing update guidance.
  Other Linux hosts stay unavailable.
- **Anonymous answer startup failures name the wallet companion** when zkAPI reports that it stopped, without saving its output or wallet details.
- **Linux full removal cleans up empty cache and state folders** when the
  installer recorded creating them. Pre-existing folders and other files stay.
- **Linux install rollback removes the service link it created**, including
  when the home folder contains spaces and configuration uses a custom folder.
- **Better sorting for new items.** An item with nothing that marks it as
  your own record goes to Personal at once, and the local model checks it in
  the background, moving it up if it is Private. Your privacy settings
  decide the tiers. Secret detection is stricter about real credentials
  (including encoded links) and no longer flags ordinary example links.
  New priority checks no longer wait behind a blocked sorting backlog.
- **Google sign-in happens on your computer**, directly with Google. Google
  connections made with a release candidate need Reconnect Google.
  On a headless Linux server, `olympus connect finish '<address>'` reaches
  the running engine to finish sign-in when the browser cannot reach it.
- **An item that becomes Secret keeps only a record of where it is** in
  Olympus's index (its location, a screened title and the kinds of secret
  found), so you can still find it. If you mark it not Secret, what
  Olympus hid comes back, including unchanged files whose reading stopped
  because it found a Secret.
- **Remote document reading rechecks privacy after local OCR and model preparation.**
  An item that becomes Secret during that work is withheld from the model.
- **Model downloads use bounded memory.** The private and search models
  download in pieces and retry a dropped connection; the private model
  resumes where it stopped when the server supports it, or safely restarts
  from zero when it does not.
- **No Public tier on any new install.** Every privacy posture now sets up
  Personal, Private and Secret only, on OpenClaw as on ChatGPT: anything
  that would have been Public is Personal. Installs made before 1.0 keep
  their Public tier unchanged; Olympus does not rewrite an existing privacy
  policy, and the operator drift check no longer counts that kept tier as
  drift.

- Known issue, fixed in 1.0.1: if an AI app read an item while it was Personal and the check then moves it to Private, an answer already being prepared can still be delivered, and a copy made on your computer stays there (it is never sent anywhere).

## 1.0.0-rc.6 - 2026-10-12

- **Claude and Grok connect through the Olympus relay.** Claude custom
  connectors (web, desktop and phone) and Grok connectors add
  `https://mcp.olympusplugin.ai/mcp` and are approved with one click in a
  browser on the computer, as ChatGPT is; no tunnel and no pairing code.
  They get Olympus's remote tools only, never ChatGPT's surface or the
  directory endpoint, and their anonymous answers never go to a model from
  their own provider (no Anthropic model for Claude, no xAI model for Grok).
- **Setup steps say what the screens say.** The approval button is
  **Connect**; the Agents page (On this computer → Agents) gives each agent
  steps that work through the relay, says which agents need a tunnel of your
  own, and no longer offers Muse until an Olympus connector exists in Meta's
  catalog. The Claude Code and Codex prompt works on a Mac install without
  OpenClaw (`~/.local/bin/olympus serve`). Install guides and setup output
  describe the one dashboard, and the local-models prompt points at Keys.

## 1.0.0-rc.5 - 2026-10-12

- **OpenClaw core updates are no longer blocked by Olympus.** Before an
  OpenClaw update swaps versions, its updater reads every installed plugin's
  code under Node. rc.4's command-line bundle used Bun's `import.meta.dir`,
  which that reader rejects, so updating OpenClaw from 2026.9.5 stopped at
  the state snapshot with "Cannot use 'import.meta' outside a module". The
  bundle now finds its install folder the standard way, and a test keeps
  Bun-only `import.meta.dir` out of the bundles Node loads.

## 1.0.0-rc.4 - 2026-10-12

- **Search uses EmbeddingGemma 2, built in.** The model that indexes and
  searches your sources is now Google's EmbeddingGemma 2, run on the machine
  through LiteRT-LM. It downloads itself once on first use; nothing to
  install, no key, nothing leaves the machine. On a Mac it also reads
  pictures, so photos are searchable by what is in them.
- **Audio is transcribed on the machine.** Dropbox audio files, voice notes
  and the sound of videos are transcribed by Qwen3-ASR 0.6B on the built-in
  `llama-server`; the model downloads only when an approved source holds
  audio.
- **A Google account keeps its sources after an address change.** Google
  connections are bound to the account's permanent id, not only its email
  address.


- **Ask anonymously works on Linux hosts.** The built-in question writer
  (levels Standard with **Lightly cleaned**, and Strict) checks the
  machine's memory before it starts. On Linux that check never had a
  pressure reading, so it always refused and the ask failed with "Your
  model could not prepare the question, so nothing was sent." It now reads
  free memory from `MemAvailable` in /proc/meminfo (reclaimable cache
  counts as free) and pressure from /proc/pressure/memory (`some avg10`:
  under 10 normal, from 10 warn, from 40 critical). Without either file it
  still refuses. macOS is unchanged.
- **Anonymous answers work on a fresh install again.** The one-click install
  of Tor and zkAPI now fetches zkAPI 0.1.6-olympus4, the Olympus build the
  anonymous route requires, from its published, checksummed and attested
  release, instead of upstream 0.1.6, which the route refuses. An existing
  Olympus install of 0.1.6 shows **Update zkAPI** on the dashboard (or run
  `olympus zkapi install-tools`); the update replaces it and removes the
  old copy. A too-old zkAPI found elsewhere on the computer is named, with a
  one-click install of Olympus's own build.
- **One account per file source.** Reconnecting Dropbox, Google Drive or
  Gmail with a different account no longer keeps syncing the previous
  account on a cached access token: a reconnect retires every token minted
  from the old grant at once. Each grant now records which account it
  belongs to (Dropbox asks for `account_info.read`, which every Dropbox app
  already has), and before any sync the worker checks that the token, the
  connected grant and the items already stored name the same account. When
  a reconnect changed the account, the source stops and says why. Nothing is
  deleted for you: reconnect the previous account to carry on, or Disconnect,
  run `olympus data delete --source <id>`, and connect again to start over
  with the new one.
- **One X account per bookmarks source.** Reconnecting X with a different
  account over bookmarks already stored stops X bookmarks before anything
  syncs, as Dropbox, Google Drive and Gmail do, and says how to carry on:
  reconnect the previous account, or Disconnect, run
  `olympus data delete --source x.bookmarks`, and connect again. Sync now and
  bookmark text recovery pass the same check, and no X run reads with a
  credential for an account other than the one it was started for. That
  delete now also clears the previous account's reconcile state and sync
  checkpoints, so the next account's first syncs start from its own bookmarks.
- **X bookmarks stop at a reconnect too.** A bookmarks sync already running
  when X is reconnected stops at its next page and stores nothing it read
  with the previous connection; the next run uses the new one. Recovering
  missing bookmark text and the X window diagnostic stop the same way.
- **Olympus on a server opens on your computer.** When the engine runs on a
  server (`olympus server-mode on --ssh-target you@your-server`, or found
  automatically on a Linux host with no screen), Connect and "Fix this on
  your computer" in ChatGPT show "Ask your assistant: Open Olympus on my
  computer" (OpenClaw) and the two lines to copy instead: an SSH tunnel on
  the engine's own port, and `olympus dashboard --no-open --target ...` for
  a one-time link. The /open/ pages carry the same lines. OpenClaw's
  assistant does it for you with the new `olympus_open_remote` tool through
  your paired computer, after you approve the tunnel. Setup:
  docs/openclaw-node-setup.md.
- **"Do this on your computer" opens Olympus there, with no Terminal step.**
  Connect for X bookmarks, Readwise, Telegram and WhatsApp, and every "Fix
  this on your computer" link in ChatGPT, open an olympusplugin.ai/open/ page
  that opens Olympus on the computer at that source's Connect panel (or
  Models) through a new `olympus://` link handler, which `olympus engine
  install` sets up (`olympus open-handler install|uninstall|status` by hand;
  the uninstaller removes it). A link only opens a page; it changes nothing.
  The page keeps the two steps by hand for a phone or an older install.
- **"Fix" only where something is broken.** Beside a control that only
  works on the computer while nothing is wrong (Models' Change, a Connect),
  the link now says "Do this on your computer"; "Fix this on your computer"
  stays beside real problems. Landing from an open link unfolds the place
  and outlines it briefly (the Models section, or the source's Connect
  panel), and `olympus dashboard` names the command as plain `olympus` when
  that is on PATH (else this install's own bin/olympus).
- **See why names the files that can't be read.** Under a source's See
  why, ChatGPT and the computer now list the newest unreadable files by name
  (up to 5, then "and N more", which opens the full list on the computer).
  On the computer each file opens: a Dropbox file's synced copy if there is
  one, else its web page, a Drive file's web page; a long list pages 200
  at a time. Files judged Secrets (an `olympus tier set … secrets` included)
  never show as unreadable anywhere, from the moment they are judged; they
  count with the files Olympus leaves out by policy. `olympus dashboard --target unreadable/dropbox`
  opens the same list from Terminal.
- **A full disk says how much to free.** A model download that failed for
  space reads "Free up 3 GB, then Try again", and Models no longer repeats
  the Needs-you line.

## 1.0.0-rc.3 - 2026-10-04

- **A first question before anything is connected says so.** With no source
  connected, an empty `olympus_search` tells ChatGPT nothing is connected yet
  and how to connect one, instead of "no evidence in 4 searched sources".

## 1.0.0-rc.2 - unreleased

- **A leftover OpenClaw entry no longer leaves search unset.** The engine
  skips writing its default model policy only when OpenClaw really runs an
  Olympus plugin (installed, enabled), not when an old `olympus` entry is all
  that is left; that case left a new install with no search model.
- **The uninstaller waits for the engine to stop** (up to 30 seconds) instead
  of refusing after 3.

## 1.0.0-rc.1

First release candidate of Olympus 1.0, the ChatGPT plugin release (see the
release plan, docs/V0_4_RELEASE.md). The 0.4 beta line ended at beta.11.

- **One-line Mac installer.** `curl -fsSL https://olympusplugin.ai/install.sh | sh`
  installs Olympus for the current macOS user (Apple silicon, macOS 13 or
  later; no administrator password), verifies Bun and the Olympus release
  against pinned SHA-256 digests before using them, starts the engine as a
  LaunchAgent and waits for proof it is healthy, and adds the `olympus`
  command. Re-running repairs; a new release upgrades and puts the previous
  version back if it does not start. `curl -fsSL https://olympusplugin.ai/uninstall.sh | sh`
  removes it and keeps your data.
- **Privacy settings are the only privacy path; the sensitivity map is
  retired.** What you mark in the dashboard's **Privacy** section (or with
  ChatGPT's `olympus_privacy_set`), your own words and always-Private folders,
  labels and senders, is the only privacy configuration Olympus reads.
  `~/.olympus/sensitivity-map.json`, `OLYMPUS_SENSITIVITY_MAP_PATH` and
  `olympus sensitivity validate` are gone. An existing install's map file is
  no longer read and is left where it is: re-add its rules in the Privacy
  editor.

## 0.4.0-beta.11 - 2026-10-01

Re-reading PDFs now works while another file source is still waiting for
approval, and the dashboard speaks in plainer words.

- **PDF re-read skips sources awaiting approval (#123, fixes #122).**
  `olympus source extract-pdfs --run` used to stop with an error whenever any
  connected file source had not yet been approved, so approved Dropbox PDFs
  could not be re-read while Google Drive waited. It now skips each source
  that is still waiting for approval, leaves its queued PDFs untouched, reads
  the rest, and lists the skipped sources as waiting for approval.
- **Error label fix (#123).** A connection error on a file-source request was
  labelled "Private email lane"; it now reads "Private file-source lane".
- **Dashboard clarity (#124).** Status lines use plain words (signed out,
  Reconnect, paused with a reason, index rather than embed or ingest). Every
  row that needs you carries one fix. Setup shows one banner naming the model
  that blocks source connections and the button that clears it. Progress reads
  as percent done with an estimate only when it is measured. Background keeps
  lane details behind a Details disclosure. Local models are checked when the
  worker starts and when the page opens, so a restart no longer leaves them
  reading Not configured.

## 0.4.0-beta.10 - 2026-10-01

Remote access can be turned on and off from the dashboard, and a local
embedding model served under an unlisted alias now reads ready.

- **Remote access from the dashboard (#105).** Setup's Agents section offers **Turn
  on remote access** (after showing Let's Encrypt's subscriber agreement for
  explicit acceptance) and **Turn off remote access**. The change goes through
  OpenClaw's own config write; Olympus never edits openclaw.json. A public
  address set by `OLYMPUS_PUBLIC_BASE_URL` in worker.env is shown as such, with
  how to remove it, instead of a Turn off that could not work.
- **Upgrade note: `remote.relayHost` now defaults to
  `connect.olympusplugin.ai` (#105).** A config with `remote.enabled: true` and no
  address used to be an error that kept remote access off; after this upgrade
  the relay service starts and connects to the Olympus relay instead. Before
  the owner accepts the CA's subscriber agreement nothing public happens: the
  install registers its key with the relay (no DNS record, no ACME account, no
  certificate order, so no Certificate Transparency entry), and status reads
  "awaiting the agreement". To keep remote access off, set
  `remote.enabled false` or use **Turn off remote access**. Until the relay is
  deployed, status reads "Olympus relay unavailable" and Olympus retries with
  backoff.
- **Local embedding alias (#119).** Setup's local model check refused a model
  ID missing from the server's `/v1/models` list before any inference, so a
  local embedding model served under an unlisted alias showed Needs attention
  and blocked source connections. An embedding-only target may now be unlisted
  if its embeddings probe returns a vector of exactly the expected dimension.
  Chat and analyst targets keep the strict rule: an unlisted ID is refused
  before inference.

## 0.4.0-beta.9 - 2026-09-30

PDFs from connected file sources are now read, scans included, and you can
see and drain the backlog.

- **PDF extraction repair (#114).** When a file provider labelled a download
  with a type the text reader did not recognise, that label replaced the
  file's catalogued type and the file was skipped as unsupported, so on an
  affected install no PDF was read. The catalogued type now wins, and a PDF is
  also recognised by its first bytes. A PDF with no text
  layer is read by the existing `ocrmypdf` command when the host has it; without
  OCR it stays visibly `ocr_required`, and without `pdftotext` the built-in
  decoder reads the text layer. A job whose lease expired on every attempt now
  settles instead of being retried indefinitely.
- **Google Drive PDFs (#114).** Drive PDFs, previously catalogued by name only,
  join the same extraction lane for each Drive store the worker serves.
- **Backlog report and drain (#114).** `olympus source extract-pdfs` shows each
  file source's PDFs still without text and an estimate of what embedding them
  would cost once read (also in `olympus source index status`). With `--run`
  it extracts the backlog now, in bounded passes (`--max-minutes`, default 50;
  rerun to continue); `--requeue` first re-reads PDFs an earlier pass left
  without text. The scheduled pace is unchanged, and extracted text waits for
  the existing embedding pipeline; nothing new starts embedding.
- **Gmail attachment names (#114).** Each message now records its attachments'
  name, type, size and MIME part, searchable with the message. Attachment
  contents are still not downloaded or indexed. Messages pick this up when they
  are next synced.

## 0.4.0-beta.8 - 2026-09-30

A one-time catch-up so existing Gmail mail becomes searchable by meaning.

- **Gmail backlog embedding (#111).** Gmail's embedding sweep now also embeds
  every chunk in the internal mail store that is still missing a vector, not
  only the chunks a sync queued, so mail indexed before hybrid search embeds
  once on the store's approved embedding identity. Each pass is bounded, and
  the source page and `doctor` show the remaining backlog with its estimated
  token count and cost. No model, endpoint or epoch changes and no existing
  vector is re-embedded; the secure mail store, Google Drive and Dropbox stay
  queue-only. The decision is recorded in the embedding ledger
  (`decision-2026-09-30-gmail-catch-up`).
- **README banner (#110).** The README opens with the Olympus banner image.

## 0.4.0-beta.7 - 2026-09-30

A compatibility fix for OpenClaw 2026.9.7's plugin updater, slow answers for
hosted agents, and hardening for the cloud-agent connection preview.

- **OpenClaw 2026.9.7 updates (#107).** OpenClaw 2026.9.7's managed update
  stopped at its state snapshot while inspecting Olympus, because the bundled
  CLI used Bun-only `import.meta.dir` in three package-root lookups. They now
  use Node-standard `import.meta.url`, which also makes those lookups work when
  the CLI runs under Node.
- **Slow answers for connected agents (#106).** Over the remote MCP and
  OpenAPI endpoints, a `source_answer` still running after 200 seconds (below
  Claude's roughly 240-second tool limit; set with
  `OLYMPUS_SOURCE_ANSWER_HANDOFF_MS`) now returns a `working` status and a job
  id instead of being cut off; the local MCP server (`olympus serve`) does the
  same after 45 seconds (below Codex's 60-second default; set with
  `OLYMPUS_SOURCE_ANSWER_STDIO_HANDOFF_MS`). Both are limited to 1 to 230
  seconds. The new `source_answer_result` call returns the same answer or
  error the direct call would have, or `working` again while it is still
  running; a handed-off answer is stopped after 20 minutes. Jobs are bound to
  the connection or local MCP process that started them, kept in memory only,
  and expire 15 minutes after finishing. At most two answers now run at once
  across remote connections and two per local MCP server process
  (`OLYMPUS_SOURCE_ANSWER_MAX_RUNNING`, up to 16),
  and a further `source_answer` is refused with `source_answer_busy` instead
  of queuing behind the analyst. Answers that finish under the threshold
  otherwise return as before; native OpenClaw and the CLI never hand off and
  are not capped.
- **Connect other agents, preview (#104).** When too many sign-in approvals
  are waiting, a new request now replaces an older one, shared fairly across
  callers, instead of refusing new requests for 10 minutes. Tests now prove
  that revoking a connection inside the 45-second refresh-token grace window
  ends the old token and its successor pair, and revoking now also clears the
  cached grace entry. The connect relay, still not live, gains certificate
  renewal timed by the certificate authority (RFC 9773) and relay operator
  `status`, `revoke` and `restore` commands. Remote access stays off by
  default.

## 0.4.0-beta.6 - 2026-09-25

Fixes from the beta.5 first-time install on OpenClaw 2026.9.6, Readwise on
hybrid search, and the hosted-agent connection slices.

- **One-click connect inside OpenClaw (#97).** The native Olympus page now
  offers the same one-click Gmail, Google Drive and Dropbox connect as the
  standalone dashboard; bring-your-own apps stay in a disclosure. On a
  Gateway reached over loopback (on the host or through an SSH port forward)
  native OAuth needs no `gateway.publicOrigin`: Olympus uses the loopback
  origin OpenClaw verified for that browser connection, only when OpenClaw
  reports a local client whose origin matches its Host. HTTPS and remote
  access still need `gateway.publicOrigin`.
- **Setup page (#98, #99).** The Models cards use compact rows on both the
  native and standalone pages (key field, Connect and the key link on one row;
  the local-model buttons side by side), and only one setup sheet is open at a
  time.
- **Install handoff (#96).** An operator chatting in the Control UI is pointed
  at the **Olympus** sidebar entry instead of being asked for their browser's
  address; a link is used only from other channels or for the standalone
  fallback.
- **Readwise (#100, #101).** Readwise answers with hybrid search in its
  Personal and Private tiers, using the embeddings it already has (owner
  decision `decision-2026-09-24-readwise-hybrid` in the embedding ledger);
  Private chunks embed and query only through the private lane. Readwise now
  embeds only outside the sync, and for every source a provider timeout after
  items are saved no longer fails the sync: the items are queued for a
  background sweep, and the delay shows as `embedding_provider_unavailable` on the
  Background page, the source page and in `olympus doctor`. Readwise also
  sweeps any chunk still missing a vector, 32 items per store per pass, so
  earlier failed syncs catch up; X, WhatsApp and Telegram do the same (owner
  decision `decision-2026-09-25-chat-lane-catch-up`), so a chat store with an
  old unembedded backlog embeds it once on its approved model, and the source
  page shows the backlog and estimated cost. The sweep embeds Gmail and Drive items only
  within their current approved scope. Each hybrid store shows its embedding backlog and an
  estimated cost. One embedding runs per store at a time across the sync, the
  sweep and the external drain, so two embedders never work on the same chunks
  at once.
- **Needs you (#100).** A sync task shows **Needs you** after three failures in
  a row (a missing or refused credential after one), the same on Home, the
  page header, the source page and the Background page; below that it reads
  as retrying. Readwise counts its items as items, and `olympus doctor` shows
  items next to chunks per tier.
- **Connect other agents, preview (#87, #90, #92, #94, #95).** Olympus can now
  answer questions from agents beyond OpenClaw, under the same privacy rules.
  Cloud agents see up to Personal. Private items are read only by Venice or a
  local model, and the agent receives only their derived answers, with each
  item's title, path, source and author. Secret values never leave; only where
  a secret is gets reported. Claude Code and
  Codex on the same computer can connect today through the local MCP server;
  the Setup page's new **Agents** section walks through it and lists and
  revokes connections. For cloud agents (Claude on the web and phone, ChatGPT,
  Grok and Muse), this beta adds the building blocks: a remote MCP endpoint and
  an OpenAPI view with revocable connection keys (`olympus connections
  add|list|revoke`), OAuth 2.1 sign-in approved with a one-time pairing code
  (`olympus connections pair`), and an opt-in remote-access setting with its
  own status command (`olympus connections status`). Remote access is off by
  default. The hosted Olympus connect relay isn't live yet, so cloud agents
  currently need your own tunnel via `remote.publicBaseUrl` (advanced).

## 0.4.0-beta.5 - 2026-09-24

Fixes from the beta.4 first-time install on a clean Linux user, plus the first
hosted-agent connection slices.

- **Install guide (#88).** The agent explains the four tiers and walks through
  the posture before offering any pick-list, and the list then shows plain
  descriptions, never preset ids. Bun installs without `unzip` or `sudo`
  through npm into `~/.local` when the official installer cannot run. The
  privacy classifier decision is a required line of the completion receipt,
  read from the new `olympus tier classifier decline` record or an approval,
  so a skipped question shows as `not_asked`. The handoff is delivered as
  written and links the dashboard inside the OpenClaw Control UI; the
  standalone link is the fallback, and its single-use ticket now lasts 15
  minutes instead of 2.
- **Olympus in the Control UI sidebar (#89).** OpenClaw shows an installed
  plugin's pages only when Settings → Labs → Custom plugin UI is on. The
  install asks the operator for it as its own consent step, saying it applies
  to every installed plugin; on OpenClaw 2026.9.5 setting it restarts the
  Gateway. A no keeps the standalone dashboard link.
- **Settings page (#89).** The plugin's Settings page no longer shows
  "Unsupported schema node": the config schema is written out without `$ref`,
  and accepts exactly the same configs.
- **Answers during provider blips (#89).** Embedding requests retry HTTP 429,
  500, 502, 503, 504 and network errors twice within the existing time limit.
  A `Retry-After` that fits the limit replaces the normal wait; one that does
  not ends the retries at once. If the provider is still unavailable, the answer
  continues on keyword search and reports the skipped semantic lane with its
  cause (`embedding_query_unavailable:<status|network|timeout>`). Key and
  permission errors still fail with their own message.
- **Hosted agents, preview (#84, #85, #86).** Every source answer records which
  surface asked (OpenClaw, MCP client, CLI or a remote connection), when the
  caller identifies itself, in its content-free ledger. `olympus connections add|list|revoke` issues revocable
  tokens for a remote MCP endpoint at the worker's `/mcp`, offering
  `source_answer` and `source_index_status` only; `data delete --all` removes
  them too. The worker still listens on loopback by default, so nothing is
  reachable from outside the host unless the owner exposes it.

## 0.4.0-beta.4 - 2026-09-23

Every item from every source is now judged on its own into Public, Personal,
Private or Secrets. This release also carries the fixes from the 2026-09-23
first-time install.

- **Per-item tiers (#77, #78, #80).** Each item gets a names tier (Personal
  unless something raises it) and a content tier (raised to Private or Secrets
  on evidence). Every source stores new items in per-tier indexes, and one
  question searches all of them. A Secret is kept only as its location (source,
  path or title, kind), never as text or vectors. The sensitivity map
  schemaVersion 2 can target all four tiers; lowering categories match only a
  path or a sender, never a keyword, and any raise beats them. Version 1 maps
  still load and stay raise-only. `SourceConnector` is now 2.0.0: connectors
  report facts and a shared classifier decides.
- **Privacy classifier (#79).** For items whose names or text look possibly
  private, a local model or Venice Private (never an ordinary cloud model)
  decides Personal or Private, one item at a time. It sees names, labels and
  sender, and sometimes an excerpt of up to 1,200 characters, never anything
  the secret detector caught. **It does nothing until the owner approves the
  exact model with `olympus tier classifier approve`**; until then flagged items
  stay Private and are found only by keyword. Owner rules live in
  `~/.olympus/tier-rules.json`, with `olympus tier set|explain|rules`.
- **Existing installs (#81, #82).** Items stored before this release stay where
  they are until the owner migrates them. `olympus tier migrate plan` is a dry
  run with counts, cost and time. `approve`, `run`, `rollback` and `purge` are
  separate owner steps; nothing migrates by itself. A run is held to each
  destination store's approved chunks and cost, a Secrets row is never rolled
  back, and doctor excuses a stopped migration's lag for 7 days
  (`OLYMPUS_TIER_MIGRATION_STOPPED_GRACE_DAYS`). Status, doctor and the source
  page show pending-classification, superseded-chunk and Secrets-location
  counts.
- **Gmail scope picker (#76).** Gmail waits for **Choose mail** before reading
  anything: the body of the last 2 years by default (older mail keeps headers
  only), Promotions and Social skipped, and "always Private" and "skip" senders,
  with an estimate before it starts.
- **Answers (#73, #74).** Private sources are searched by default when the
  posture approves a private analyst, which answers from them; only its checked
  answer is released. Answers use a larger evidence budget, prefer readable
  content over bare file names, and report how many items matched per source.
- **Cloud analyst (#71).** The cloud analyst (`openclaw-infer`) uses OpenClaw's
  configured default model unless a profile names one; shipped presets no
  longer pin `openai/gpt-5.5`. Its failures carry a bounded, evidence-free
  reason, and setup puts the `openclaw` directory on the worker PATH.
- **Worker token and Readwise (#70).** The plugin reads the worker token on
  each request, so a token written after the plugin loaded no longer causes
  401s. Readwise connected after boot syncs without a worker restart.
- **Dashboard (#69).** Sources waiting for a folder or mail choice read
  Waiting, ready models shrink to one row, and the Google unverified-app note
  sits inside the Gmail and Drive connect sheets.
- **Install guide.** Model keys go into the dashboard's Models cards, never
  through the agent; the gateway restart is required on every install; the
  classifier approval is its own owner-consent step; the Node range follows
  OpenClaw 2026.9.5 (`>=24.16.0 <25` or `>=26.1.0`).

Limits:

- The held-out answer eval was not run for this release. The classification
  eval passes its gates with a stand-in classifier; the real-model run has not
  been done.
- On `private-cloud-only`, Private search stays keyword-only unless the owner
  approves Venice Private embeddings.
- Upgrade note: an existing `~/.olympus/sovereignty.json` keeps the model it
  was written with, and setup does not overwrite it without `--force`. If its
  `cloud-openclaw-infer` profile says `"model": "openai/gpt-5.5"` and this
  OpenClaw has no OpenAI auth, remove that `model` line (or re-run
  `olympus setup --preset <preset> --force` if the policy was never
  customized), then restart the worker. Olympus does not remove it
  automatically because a pinned `openai/gpt-5.5` is also a valid explicit
  choice. Re-run setup once so the worker PATH gains the `openclaw` directory.

## 0.4.0-beta.3 - 2026-09-23

- Restore beta 1 setup, native dashboard, messaging pairing and folder-scope
  controls alongside the newer native services and X reconnect fixes.
- Preserve beta 1 schema-12 stores and existing content during upgrade.
- Wait for the worker to report ready before a managed upgrade completes.
- Bind file sync cursors to the current approval and enforce content scope
  before embedding dispatch, including revocation between batches.
- Require exclusive native messaging capture ownership and retain sessions
  when Unpair cannot confirm that native capture stopped.
- A refresh token the provider has definitively refused (X "token was
  invalid", `invalid_grant`) now marks the source for reconnection and stops
  retrying, instead of retrying every minute behind a misleading "latched"
  status. Temporary provider errors still retry.
- The connect form shows a saved client secret as a filled, masked field and
  explains that a provider error page usually means the callback URL is not
  registered exactly.

## 0.4.0-beta.2 - 2026-09-21

- Add optional native OpenClaw services for the source worker, Telegram and
  paired WhatsApp capture, the embedding drain, provider-credit monitoring,
  and transcription-temp cleanup. Background startup fits the host deadline;
  shutdown retains child-process ownership until cleanup succeeds.
- Restore X ingestion after OAuth renewal without restarting the worker,
  including automatic sync, manual sync, and content recovery.
- Update WhatsApp pairing compatibility and identify the linked device as
  Olympus Plugin. Include the bridge source and build instructions.
- Keep explicit credentials isolated per consumer; refuse unresolved native
  credentials and keep billing reports free of raw exception secrets.
- Retire duplicate WhatsApp sidecar transcription in favor of the shared
  extraction scheduler. Existing audio and transcripts are preserved.
- Preserve standalone MCP support and document optional-service prerequisites.

This remains an early beta. Archive import alone is a snapshot; ongoing chat
updates require a paired live connection. Source and provider limits still
apply, and indexed text is not a claim that every document page was extracted.

## 0.4.0 - 2026-08-30

- Converge Gmail, Google Drive, Dropbox, Telegram, WhatsApp, X bookmarks, and
  Readwise on the shared source connector, store, retrieval, and Analyst spine.
- Add one seven-stage local dashboard journey with bounded reconnect,
  Disconnect, source-health, coverage, and cited-answer readiness controls.
- Add crash-safe worker lifecycle and fail-closed data deletion custody.
- Ship one positive-allowlist npm package for managed OpenClaw installation and
  byte-identical later ClawHub publication.

## 0.3.0-alpha.1 - 2026-07-02

- Start the friend-v1 shippable source-side artifact arc.
- Add a source-available restrictive license posture for private distribution.
- Add a release artifact script that rebuilds `dist/`, checks committed build
  currency, and writes a versioned OpenClaw-installable tarball.
