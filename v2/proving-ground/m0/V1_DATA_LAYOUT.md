# Olympus v1 Data Layout Map (`v1-archive` / `20afa0e38`)

Derived directly from v1's layout registry (`src/core/olympus-layout.ts`), secret store (`src/core/secret-store.ts`), Linux layout resolver (`src/core/linux-engine-layout.ts`), tier sidecars (`src/workers/classification/tier-ledger-path.ts`), and connector/engine modules at tag `v1-archive`.

**Taxonomy:** every path below is marked as one of: `store`, `original file`, `vector`, `media`, `sign-in or session`, `lock`, `log`, `cache`, or `config/settings`.

---

## 1. Data Root Resolution

| Mode | Data Root (`<DATA_ROOT>`) | Source Citation |
|---|---|---|
| macOS & OpenClaw-hosted Linux (Sparta) | `${XDG_DATA_HOME:-$HOME/.local/share}/openclaw/olympus` | `src/core/olympus-layout.ts:28-42` |
| Standalone receipted Linux (`~/.config/olympus/install-receipt.json`) | `receipt.layout.dataDir` (defaults to `~/.local/share/olympus`, or keeps `~/.local/share/openclaw/olympus` if data existed) | `src/core/linux-engine-layout.ts:70-81,304-313` |

---

## 2. Every Path Under `<DATA_ROOT>`

### 2.1 Shared Top-Level Files and Folders

| Path (relative to `<DATA_ROOT>`) | Class | Contents | Copy to Proving Ground? | Citation |
|---|---|---|---|---|
| `registry.json` | `config/settings` | Account registry (`source_id`, `slot`, `layout`, `corpus_ids`) | **Include** | `olympus-layout.ts:60` |
| `registry.json.lock.db*` | `lock` | File lease lock for `registry.json` | **Exclude** | `source-registry.ts:169-171` |
| `data-owner.lock` | `lock` | Exclusive `flock` held by running worker/engine | **Exclude** | `olympus-layout.ts:63` |
| `engine-process.lock` | `lock` | Shared `flock` held by every engine process | **Exclude** | `olympus-layout.ts:66` |
| `credential-broker-state.json` (+ `.lock.db*`) | `sign-in or session` | OAuth2 state per connected handle (tokens/scopes/IDs) | **Exclude** | `olympus-layout.ts:81` |
| `remote-connections.sqlite` (`-wal`/`-shm`, `.pre-v2.bak`) | `sign-in or session` | Remote AI agent bearer token digests, OAuth grants/clients, pairing codes | **Exclude** | `olympus-layout.ts:67`, `remote-connections.ts:129-198` |
| `connect-relay/install-key.pem` | `sign-in or session` | Ed25519 private key for `mcp.olympusplugin.ai` | **Exclude** | `remote-access.ts:50,128` |
| `connect-relay/relay-secret` | `sign-in or session` | Per-boot shared secret between relay client and local worker | **Exclude** | `remote-access.ts:347-354` |
| `connect-relay/status.json` | `log` | Live relay session state, PID, `install_id` | **Exclude** | `remote-access.ts:67,247` |
| `connect-relay/demo-install` | `config/settings` | Demo-install marker | **Exclude** | `remote-access.ts:325-331` |
| `engine/{status.json,children.json,descendants-*.json}` | `log` | Standalone engine host PID and child PGID tables | **Exclude** | `engine-service.ts:164-170`, `engine-children.ts:93` |
| `engine-run/{background.sock,store-reclaim-*}` | `lock` | Split-engine command socket & store-reclaim leases | **Exclude** | `olympus-layout.ts:89`, `engine-split.ts:56-64` |
| `people-index.sqlite` (`-wal`/`-shm`) | `store` | Cross-source people identity resolution & owner corrections | **Include** | `olympus-layout.ts:97` |
| `file-extraction-jobs.sqlite` (`-wal`/`-shm`) | `store` | File extraction job queue, outcomes, unreadable reasons | **Include** | `olympus-layout.ts:72` |
| `x-bookmarks-api-usage.sqlite` (`-wal`/`-shm`) | `store` | X API quota ledger and sync checkpoints | **Include** | `olympus-layout.ts:77,484` |
| `source-dashboard.sqlite` (`-wal`/`-shm`) | `store` | Dashboard history polls and source ledger counts | **Exclude** | `olympus-layout.ts:68` |
| `source-scheduler.sqlite` (`-wal`/`-shm`) | `store` | Scheduler run state, checkpoints, backoff timers | **Exclude** | `olympus-layout.ts:69` |
| `source-watches.sqlite` (`-wal`/`-shm`) | `store` | Saved watches and matches (cut in 2.0) | **Exclude** | `olympus-layout.ts:71` |
| `waiting-private-questions.sqlite` (`-journal`) | `store` | Private answers inbox (cut in 2.0) | **Exclude** | `olympus-layout.ts:83` |
| `app-release-log.sqlite` (`-journal`) | `log` | Audit log of AI app releases | **Exclude** | `olympus-layout.ts:85` |
| `connection-requests.json` (+ `.tmp`) | `log` | Ring buffer of recent remote MCP request metadata | **Exclude** | `connection-requests.ts:15` |
| `limits.json`, `judge-spending.json`, `local-files/folder-access.json` | `config/settings` | Limit/spending/TCC settings | **Exclude** | `olympus-layout.ts:70`, `judge-spending.ts:93` |
| `tier-migration/{state.json,reports/*.json}` | `log` | Tier migration batch state and reports | **Exclude** | `olympus-layout.ts:86` |
| `*.jsonl` (`embedding-ledger`, `classification-ledger`, `source-answer-latency`, `schema-backups`) | `log` | Append-only operational ledgers | **Exclude** | `olympus-layout.ts:74-76,105` |
| `boot-progress.json`, `front-progress.json`, `engine-heartbeat.json*`, `upgrade-in-flight.json` | `log` | Startup/heartbeat/upgrade receipts | **Exclude** | `olympus-layout.ts:100-107` |
| `engine-background-status.json`, `source-status-snapshot.json`, `source-ingestion-doctor-state.json` | `cache` | Cached UI/worker status snapshots | **Exclude** | `olympus-layout.ts:73,90,92` |
| `*-daily-request-budget.json*`, `judge-observed.json`, `judge-second-round.*`, `deep-read-pace.json`, `tier-sniffer-budget.json`, `tinfoil-*` | `cache` | API budgets, judge caches, provider status caches | **Exclude** | `olympus-layout.ts:61-62,78-80` |
| `media-cache/<sha256>.jpg` | `media` | Prepared `<=1024px` photo JPEGs for multimodal embedding | **Include** | `olympus-layout.ts:1009-1019`, `media-cache.ts:100-181` |
| `media-cache/<sha256>.jpg.refs/` | `lock` / `cache` | Holder ref markers for prepared photos | **Exclude** | `media-cache.ts:166-181` |
| `models/built-in-embedding/` (`embeddinggemma-2-litert-24d962e/`, `litert-lm-*/`, `reranker/`, `onnxruntime-*/`, `*.json`) | `cache` | EmbeddingGemma 2 `.litertlm` weights, `liblitert-lm.so/.dylib`, compiled cache | **Include** (excl. `install.lock`) | `olympus-layout.ts:109`, `built-in-embedding/assets.ts:129-148` |
| `models/built-in-reasoning/` | `cache` | Local GGUF reasoning models & `llama-server` binary | **Exclude** (fetch on proving ground if needed) | `olympus-layout.ts:110` |
| `models/built-in-transcription/` | `cache` | Local ASR weights | **Exclude** | `olympus-layout.ts:111` |
| `models/**/install.lock` | `lock` | Model download/install lock | **Exclude** | `built-in-embedding/assets.ts:279` |
| `extraction-spool/`, `backup-staging/`, `.trash/` | `cache` | Ephemeral scratch/staging/deleted-account trash | **Exclude** | `olympus-layout.ts:95,248,1030` |
| `sources/<source_id>/<slot>/...` | *(see §2.2)* | Per-account stores, raw spools/media, and sessions | **Filtered** (§2.2) | `olympus-layout.ts:219,233-245` |

### 2.2 Per-Account Subpaths (`<DATA_ROOT>/sources/<source_id>/<slot>/`)

| Subpath | Class | Contents | Copy? | Citation |
|---|---|---|---|---|
| `stores/<name>.sqlite` (`-wal`, `-shm`, `-journal`) | `store` + `vector` | Connector store DB (`items`, `chunks`, `connector_store_fts`, `chunk_embeddings`, `chunk_vector_digest`, `embedding_models`, `media_judgments`, `sync_runs`) | **Include** (stop worker first so WAL is clean; keep `-wal`/`-shm` if present) | `olympus-layout.ts:407-412`, `local-index.ts:12644-12708` |
| `stores/<name>.tier-ledger.sqlite` (`-wal`/`-shm`) | `store` | Classification verdicts (`tier_items`), active copies (`tier_copies`), manual choices (`tier_overrides`) | **Include** | `tier-ledger-path.ts:13-21` |
| `stores/<name>.tier-sniffer.sqlite` (`-wal`/`-shm`) | `store` | Excerpt verdicts (`sniffer_verdicts`) & per-window verdicts (`chunk_window_verdicts`) | **Include** | `tier-ledger-path.ts:43-57`, `sniffer-store.ts:670-775` |
| `stores/<name>.secret-locations.sqlite` (`-wal`/`-shm`) | `store` | Secret item locations/finding kinds beside `secure_local` | **Include** | `tier-ledger-path.ts:29-36` |
| `stores/*.embedding-sweep-idle.json`, `stores/*.pre-schema-*.bak*`, `stores/*.embedding-prefilter*` | `cache` | Rebuildable sweep counters, upgrade backups, retired prefilter | **Exclude** | `embedding-sweep-idle.ts:15`, `boot-progress.ts:298` |
| `session/telegram.session`, `session/telegram.session-journal` | `sign-in or session` | Telethon MTProto SQLite login session | **Exclude (CRITICAL)** | `olympus-layout.ts:792-799,983` |
| `session/telegram.pairing*.session*` | `sign-in or session` | Staged Telegram pairing login files | **Exclude (CRITICAL)** | `olympus-layout.ts:941-946` |
| `session/telegram.pairing.lock.db*` | `lock` | Telegram pairing lock | **Exclude** | `olympus-layout.ts:984` |
| `raw/telegram-spool/YYYY-MM-DD.jsonl` | `original file` | Captured Telegram message JSONL spool | **Include** | `olympus-layout.ts:759` |
| `raw/telegram-spool/media/**` | `media` / `original file` | Downloaded Telegram photos/files/attachments | **Include** | `telegram-messages/media-child.ts:86-100` |
| `raw/telegram-spool/.capture-heartbeat.json`, `.capture-media-waiting.jsonl` | `log` / `cache` | Capture heartbeat & retry queue | **Exclude** | `telegram-telethon-reader.py:953-961` |
| `raw/telegram-gateway/gateway.lock` | `lock` | Telethon reader process lock | **Exclude** | `olympus-layout.ts:654` |
| `raw/telegram-gateway/{state.json,native-service-readiness.json,backfill-requests.jsonl}` | `cache` / `log` | Telegram reader cursors & logs | **Exclude** | `olympus-layout.ts:759` |
| `raw/telegram-spool-drain/` | `cache` | Retired drain cursor | **Exclude** | `olympus-layout.ts:988` |
| `raw/whatsapp/session.db` (`-wal`/`-shm`/`-journal`) | `sign-in or session` | whatsmeow linked-device session keys | **Exclude (CRITICAL)** | `olympus-layout.ts:176,638,760` |
| `raw/whatsapp/qr.txt`, `raw/whatsapp/qr.png` | `sign-in or session` | WhatsApp pairing QR payloads | **Exclude (CRITICAL)** | `pairing-session-paths.ts:131` |
| `raw/whatsapp/bridge.lock` | `lock` | WhatsApp bridge process lock | **Exclude** | `olympus-layout.ts:652` |
| `raw/whatsapp/spool/*.jsonl` | `original file` | Captured WhatsApp message JSONL spool | **Include** | `olympus-layout.ts:761` |
| `raw/whatsapp/spool/capture-status.json` | `log` | WhatsApp bridge capture status receipt | **Exclude** | `tools/whatsapp-bridge/main.go:88` |
| `raw/whatsapp/media/**` (`audio`, `images`, `video`, `olympus`) | `media` / `original file` | Downloaded WhatsApp voice notes, images, videos | **Include** | `olympus-layout.ts:762-763` |
| `raw/whatsapp/history-pending/` | `original file` | Buffered pairing history sync payloads | **Include** | `account-files.ts:271` |
| `raw/x-reconcile.sqlite` (`-wal`/`-shm`) | `store` | X bookmarks reconcile state | **Include** | `olympus-layout.ts:454,507-523` |
| `raw/archive-imports.json`, `raw/archive-media-bindings.sqlite*` | `store` | Imported archive manifest & media path bindings | **Include** | `olympus-layout.ts:455,457` |
| `raw/archive-staging/**` | `original file` | Staged copies of uploaded archives | **Include** | `olympus-layout.ts:458` |
| `raw/archive-import-requests.json`, `raw/evernote-pass.json`, `raw/watch/`, `raw/extraction-spool/` | `cache` | Pending requests, diff snapshots, watcher cache, extraction scratch | **Exclude** | `olympus-layout.ts:453,456,459,1043` |

### 2.3 Legacy & Mounted Stores Directly Under `<DATA_ROOT>` (if present on upgraded installs)

| Path | Class | Copy? | Citation |
|---|---|---|---|
| `{gmail,google-drive,dropbox-files,local-files,readwise,x-bookmarks,archive-<family>}*connector-store.sqlite*` (+ tier sidecars) | `store` + `vector` | **Include** | `olympus-layout.ts:288-343,381-392` |
| `reflect-notes.sqlite*`, `roam-notes.sqlite*` (+ tier sidecars) | `store` + `vector` | **Include** | `olympus-layout.ts:547-562` |
| `{email,dropbox-files,google-drive-docs,telegram-messages,readwise}-index.sqlite*` | `store` (retired pre-Slice-2) | **Exclude** | `olympus-layout.ts:571-583` |

---

## 3. Paths Outside `<DATA_ROOT>` (`~/.olympus`, `~/.config/olympus`, State, Cache, Legacy)

### 3.1 `~/.olympus/` (or `~/.config/olympus/` on receipted standalone Linux)

| Path | Class | Contents | Copy? | Citation |
|---|---|---|---|---|
| `privacy.json` | `config/settings` | Owner privacy profile (compiles `privacy-*` rules) | **Include** | `privacy-profile.ts:116` |
| `tier-rules.json` | `config/settings` | Owner-defined tier classification rules | **Include** | `tier-rules.ts:69` |
| `config.json`, `engine.json`, `sovereignty.json`, `consult.json` | `config/settings` | General / model / consult settings | **Exclude** (not needed by data tests; `config.json` may hold host paths) | `config.ts:391-444`, `consult-settings.ts:324` |
| `sources/ingestion-exclusions.json`, `sources/dropbox.personal.ingestion.json`, `judge-check.json`, `backup.json`, `computer-use.json` | `config/settings` | Ingestion exclusions & misc prefs | **Exclude** | `source-ingestion-exclusions.ts:1264` |
| `consult/vocabulary/**` | `cache` | Consult language dictionaries | **Exclude** | `consult-gate.ts:1293` |
| `backup-key.json` | `sign-in or session` | Scrypt backup encryption key (`0600`) | **Exclude (CRITICAL)** | `backup-service.ts:109` |
| `zkapi-consult-state.json*` | `sign-in or session` + `lock` | zkAPI session/payment state & locks | **Exclude (CRITICAL)** | `consult-transport-zkapi.ts:903` |
| `pending-oauth/**` | `sign-in or session` | Detached OAuth requests (`clientId`/`clientSecret`) | **Exclude (CRITICAL)** | `connect.ts:292-296,2512` |
| `logs/**` | `log` | Detached OAuth child logs | **Exclude** | `connect.ts:294` |
| `*.lock.db*` | `lock` | File leases beside JSON files | **Exclude** | `file-lease.ts:158` |

### 3.2 `~/.config/olympus/` (Secret Store & Handle Registry — NEVER copy wholesale!)

| Path | Class | Contents | Copy? | Citation |
|---|---|---|---|---|
| `secrets.enc` (+ `.lock.db*`) | `sign-in or session` | AES-256-GCM encrypted OAuth refresh tokens, client secrets, API keys | **Exclude (CRITICAL)** | `secret-store.ts:45-47,224` |
| `secrets.key` | `sign-in or session` | 32-byte random wrapping key for `secrets.enc` | **Exclude (CRITICAL)** | `secret-store.ts:49-51,261` |
| `worker.env` | `sign-in or session` | `OLYMPUS_WORKER_AUTH_TOKEN`, API keys, worker env | **Exclude (CRITICAL)** | `worker-auth.ts:182-194` |
| `dashboard-session.secret` | `sign-in or session` | 32-byte cookie signing key | **Exclude (CRITICAL)** | `dashboard-session-secret.ts:25` |
| `handles.json` (+ `.grant-epoch.json`, `.unpaired`, `.lock.db*`) | `sign-in or session` | Connected credential handles & secret refs | **Exclude (CRITICAL)** | `connected-handles.ts:90-98` |
| `messaging-capture.{telegram,whatsapp}.json` | `sign-in or session` | Messaging capture grant files | **Exclude (CRITICAL)** | `messaging-capture-grant-file.ts:24` |
| `secret-backend.json`, `install-receipt.json`, `source-account-bindings.json`, `file-source-scopes.json`, `mail-source-scopes.json`, `this-computer.json` | `config/settings` | Host-specific install & scope config | **Exclude** | `linux-secret-backend.ts:43`, `linux-engine-layout.ts:27` |

### 3.3 State, Cache, Runtime, and Legacy Capture Roots (ALL Excluded from Copy)

- **`~/.local/state/olympus/`**: `log` (`engine/engine.{log,err}`, `worker/worker.{log,err}`, `credential-health/current.json`, `lifecycle/transaction-v1.json`), `lock` (`lifecycle/mutation-v1.lock`, legacy `telegram-capture-gateway/gateway.lock`), `cache` (legacy `telegram-capture-gateway/`, `telegram-spool-drain/`).
- **`~/.cache/olympus/`**: `cache` (`engine/`, `telegram-python/`, `bin/whatsapp-bridge*`, `venice-*catalog*.json`).
- **`$XDG_RUNTIME_DIR/olympus/`**: `lock` (`worker.sock`, `front.sock`, `background.sock`, `lifecycle.lock`, `owner-host-*.sock`), `sign-in or session` (`owner-ticket-*.html`).
- **`~/.local/share/olympus/`** (legacy capture root when separate from `<DATA_ROOT>`): holds legacy `whatsapp-live/` (`session.db*`, `qr.*`, `bridge.lock`, `spool/`, `media/`, legacy `connector-store*.db`), legacy `telegram/` (`telegram.personal.session*`), legacy `telegram-capture/spool/`, `tools/`, `versions/`. Exclude sessions/locks/binaries; Sparta's active sources already live under `<DATA_ROOT>/sources/`.

---

## 4. Where Each Source's Extracted Text, Vectors, and Originals Live

In v1, **every source** uses the shared `LocalConnectorStore` SQLite spine (`src/workers/connector-store/local-index.ts`):
- **Extracted text:** inline in each store DB in `chunks.bounded_text` (contiguous non-overlapping `<=4000`-char slices ordered by `chunk_index ASC`) plus `connector_store_fts` (FTS5).
- **Vectors:** inline in the **same** store DB in `chunk_embeddings.embedding` (raw little-endian IEEE-754 `float32`, 768 dims = 3,072 bytes for `embeddinggemma-2-litert-24d962e`, 0 header bytes) and `chunk_vector_digest.digest` (4-byte LE `float32` scale + 256 signed `int8`).
- **Prepared photos (multimodal):** `<DATA_ROOT>/media-cache/<sha256>.jpg`, referenced on `chunk_index = 0` by `chunks.media_path` and `chunks.media_sha256`.
- **Tier verdicts & window verdicts:** co-located beside `secure_local.sqlite` in `secure_local.tier-ledger.sqlite` (`tier_items`, `tier_copies`, `tier_overrides`) and `secure_local.tier-sniffer.sqlite` (`sniffer_verdicts`, `chunk_window_verdicts`), plus `secure_local.secret-locations.sqlite`.

| Source ID | Store Files (`sources/<id>/1/stores/`) | Text & Vectors | Original Files / Media |
|---|---|---|---|
| `telegram.messages` | `secure_local.sqlite`, `internal.sqlite` (+ sidecars) | Inline in store DBs | `raw/telegram-spool/{YYYY-MM-DD.jsonl,media/**}` + `media-cache/` (**exclude** `session/telegram*.session*`) |
| `dropbox.files` | `secure_local.sqlite`, `internal.sqlite`, `public_safe.sqlite` (+ sidecars) | Inline in store DBs | Not mirrored in data root (`items.locator_uri` = Dropbox path; fetched on demand or local Dropbox mount); prepared photos in `media-cache/` |
| `gmail.email` | `secure_local.sqlite`, `internal.sqlite`, `public_safe.sqlite` (+ sidecars) | Inline in store DBs | Not mirrored in data root (`deferred_locator` = `gmail-part1:...` or `mbox-part1:...`); prepared photos in `media-cache/` |
| `whatsapp.personal.messages` | `secure_local.sqlite`, `internal.sqlite` (+ sidecars) | Inline in store DBs | `raw/whatsapp/{spool/*.jsonl,media/**,history-pending/}` + `media-cache/` (**exclude** `raw/whatsapp/{session.db*,qr.*,bridge.lock}`) |
| `archive.imports` | `<family>.{secure_local,internal,public_safe}.sqlite` (`family` in `email\|chat\|note`) (+ sidecars) | Inline in store DBs | In-place paths in `raw/archive-imports.json` & `raw/archive-media-bindings.sqlite`; dropped uploads in `raw/archive-staging/**`; prepared photos in `media-cache/` |
| `x.bookmarks` | `secure_local.sqlite`, `internal.sqlite` (+ sidecars) | Inline in store DBs | Reconcile state in `raw/x-reconcile.sqlite`; prepared photos in `media-cache/` |
| `google_drive.docs` | `secure_local.sqlite`, `internal.sqlite`, `public_safe.sqlite` (+ sidecars) | Inline in store DBs | Not mirrored in data root (`provider_file_id` fetched on demand); prepared photos in `media-cache/` |
| `local.files` | `secure_local.sqlite`, `internal.sqlite`, `public_safe.sqlite` (+ sidecars) | Inline in store DBs | Remain in place on host filesystem (`items.locator_uri` = POSIX path); prepared photos in `media-cache/` |
| `readwise.library` | `secure_local.sqlite`, `internal.sqlite` (+ sidecars) | Inline in store DBs | Stored inline in SQLite |
| `evernote.notes` | `secure_local.sqlite`, `internal.sqlite` (+ sidecars) | Inline in store DBs | Fetched on demand (`raw/evernote-pass.json` is cache); prepared photos in `media-cache/` |
| `reflect.notes` | `<DATA_ROOT>/reflect-notes.sqlite` (legacy mount) | Inline in store DB | External / archive export |
| `roam.notes` | `<DATA_ROOT>/roam-notes.sqlite` (legacy mount) | Inline in store DB | External / archive export |

---

## 5. Copy Include and Exclude Lists (Sparta -> Proving Ground)

Machine-usable filter file: [copy-filter.rsync](copy-filter.rsync).

### 5.1 Preconditions
1. Stop `olympus-worker.service` on Sparta before copying so SQLite checkpoints cleanly and no session/DB is modified mid-copy.
2. Check whether Sparta is receipted standalone Linux (`~/.config/olympus/install-receipt.json`); if so, `privacy.json` and `tier-rules.json` live in `~/.config/olympus/` instead of `~/.olympus/`. **Never** copy `~/.config/olympus/` wholesale.
3. Place `privacy.json` and `tier-rules.json` inside `<m0-copy>/olympus-config/` (the M0 harness reads them from `<data-dir>/olympus-config/`).

### 5.2 Include List (Data Root)
- `sources/*/*/stores/*.sqlite` (and `-wal`, `-shm`, `-journal` if any remain after stop)
- `sources/*/*/stores/*.tier-ledger.sqlite*`
- `sources/*/*/stores/*.tier-sniffer.sqlite*`
- `sources/*/*/stores/*.secret-locations.sqlite*`
- `sources/telegram.messages/*/raw/telegram-spool/*.jsonl` and `raw/telegram-spool/media/**`
- `sources/whatsapp.personal.messages/*/raw/whatsapp/spool/*.jsonl`, `raw/whatsapp/media/**`, `raw/whatsapp/history-pending/**`
- `sources/archive.imports/*/raw/{archive-imports.json,archive-media-bindings.sqlite*,archive-staging/**}`
- `sources/x.bookmarks/*/raw/x-reconcile.sqlite*`
- `media-cache/*.jpg`
- `models/built-in-embedding/**` (excluding `**/install.lock`)
- Top-level `registry.json`, `people-index.sqlite*`, `file-extraction-jobs.sqlite*`, `x-bookmarks-api-usage.sqlite*`, plus any legacy `*connector-store.sqlite*` / `reflect-notes.sqlite*` / `roam-notes.sqlite*` and their tier sidecars if present
- Separate allowlisted config copy into `<m0-copy>/olympus-config/`: ONLY `privacy.json` and `tier-rules.json`

### 5.3 Exclude List (Hard Excludes — Never Copied)
- **All sign-ins, sessions, pairings, keys:**
  - `sources/*/*/session/` (`telegram.session*`, `telegram.pairing*.session*`)
  - `sources/whatsapp.personal.messages/*/raw/whatsapp/session.db*`
  - `sources/whatsapp.personal.messages/*/raw/whatsapp/qr.*`
  - `connect-relay/` (`install-key.pem`, `relay-secret`, `status.json`)
  - `credential-broker-state.json*`
  - `remote-connections.sqlite*`
  - `~/.config/olympus/{secrets.enc,secrets.key,worker.env,dashboard-session.secret,handles.json*,messaging-capture.*.json}`
  - `~/.olympus/{backup-key.json,zkapi-consult-state.json*,pending-oauth/}`
- **All locks & runtime sockets:**
  - `data-owner.lock`, `engine-process.lock`, `*.lock`, `*.lock.db*`, `*.sock`
  - `engine/`, `engine-run/`
  - `raw/whatsapp/bridge.lock`, `raw/telegram-gateway/gateway.lock`
- **All logs, scratch, retired stores, and other models:**
  - `*.jsonl` at data root, `boot-progress.json`, `front-progress.json`, `engine-heartbeat.json*`, `upgrade-in-flight.json`
  - `connection-requests.json*`, `app-release-log.sqlite*`, `waiting-private-questions.sqlite*`
  - `source-dashboard.sqlite*`, `source-scheduler.sqlite*`, `source-watches.sqlite*`, `tier-migration/`
  - `extraction-spool/`, `sources/*/*/raw/extraction-spool/`, `backup-staging/`, `.trash/`
  - `media-cache/*.refs/`, `raw/telegram-gateway/`, `raw/telegram-spool/.capture-*`, `raw/whatsapp/spool/capture-status.json`
  - `stores/*.embedding-sweep-idle.json`, `stores/*.pre-schema-*.bak*`, `stores/*.embedding-prefilter*`
  - `models/built-in-reasoning/`, `models/built-in-transcription/`
  - `*-index.sqlite*` (retired pre-Slice-2 per-family indexes)
  - `~/.local/state/olympus/`, `~/.cache/olympus/`, `$XDG_RUNTIME_DIR/olympus/`
