# olympus-whatsapp-bridge

Read-only personal-WhatsApp capture helper. Connects as a **linked device**
via [whatsmeow](https://github.com/tulir/whatsmeow) and hands captured messages
and media to the TypeScript connector (`v2/connectors/whatsapp/`) through a
local hand-over directory. Nothing else in Olympus talks to WhatsApp.

## Risk note — read this once

This uses an **unofficial client** (whatsmeow) paired as a linked device.
WhatsApp's terms do not allow third-party clients, and accounts have been
banned for using them. The owner reviewed and **explicitly accepted this risk**
(2026-06). Mitigations baked into the bridge: it is strictly receive-only —
no message sends, no read receipts beyond protocol minimums, no presence
broadcasting, and no HTTP or IPC listener. If WhatsApp logs the device out,
the bridge exits and waits to be re-paired; it never retries in a way that
looks like automation.

## Licensing — build from source only

whatsmeow is MPL-2.0 and pulls in `go.mau.fi/libsignal`, which is GPL-3.0.
Olympus ships this bridge as source and builds it on the user's computer,
which keeps the rest of Olympus under MIT. Never publish or host a prebuilt
bridge binary: a binary that links libsignal is a GPL-3.0 work that needs the
GPL text and a source offer.

## Build

Requires Go >= 1.26 and a C compiler (both `session.db` and `media-waiting.db`
use `mattn/go-sqlite3`, which is CGO).

```sh
cd tools/whatsapp-bridge
CGO_ENABLED=1 go build -o olympus-whatsapp-bridge .
```

Dependencies resolve from the public module proxy (`go.mod`/`go.sum` are
committed; nothing is vendored).

## Environment and Command-Line Modes

Only the two environment names in WhatsApp's row of the engine's helper table
are read:

- `OLYMPUS_WHATSAPP_STATE_DIR` (required, **must be an absolute path**): the
  account's helper folder (`0700`). A missing, relative, or symlinked folder is
  refused before touching disk or any provider. There is no default or fallback
  path and no implicit working-directory resolution.
- `OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS` (required for `--capture-approved`):
  comma-separated approved chat JIDs, chat kind tokens (`kind:dm`,
  `kind:group`, `kind:community`), or `*`.

Exactly one mode flag is required:

- `--capture-approved`: capture only chats matching the approved scope,
  enforced where each record is made (before media fetch). Never captures
  without a scope.
- `--pair-only`: pair (or verify an existing link), emit JSON events on stdout
  (`qr`, `linked`, `ready`), keep incoming history-sync notifications under
  `history-pending/` for capture, and exit without capturing.
- `--list-chats`: list contact and joined-group metadata as JSON on stdout;
  never captures messages.
- `--unlink`: log the linked device out of WhatsApp, empty `media-waiting.db`,
  and remove helper-owned root state files and `history-pending/` leaves while
  leaving published hand-over files untouched.

Every mode that takes `bridge.lock` goes through the single `acquireBridgeRun`
entry point: under the lock, it settles and removes every earlier tagged leaf
under `spool/.tmp/` and creates this run's one tagged leaf. A mode that exits
before taking the lock touches no leaf.

## Path Inventory

Every path the bridge derives or the connector accesses is rooted inside the
required absolute `OLYMPUS_WHATSAPP_STATE_DIR` (or walked upward from it for
volume free space):

### State-folder root (closed table: `bridgeRootFiles` in `helper_fs.go`)

Every file the bridge may write, replace, or remove directly in
`OLYMPUS_WHATSAPP_STATE_DIR` is enumerated in one closed table (`0600`, no
symlinks followed; all replacements go through `replaceBridgeOwned`, all
removals through `removeBridgeOwnedAt`):

| Path | Role |
|---|---|
| `bridge.lock` | Advisory `flock` lock file (kept after release so contenders lock the same inode) |
| `session.db`, `session.db-wal`, `session.db-shm`, `session.db-journal` | whatsmeow linked-device session store (SQLite, secret material) |
| `media-waiting.db`, `media-waiting.db-wal`, `media-waiting.db-shm`, `media-waiting.db-journal` | Bridge-owned SQLite backlog (`media_waiting` table) for media deferred below the disk floor; never holds message text; queried strictly in bounded pages |
| `capture-status.json` | Heartbeat receipt (`connected`, `connected_through`, `dropped_messages`, `media_waiting_for_disk`, `unrecognized_files`; no identifiers or text) |
| `pairing-status.json` | Fixed, content-free pairing diagnostic state |
| `native-service-readiness.json` | Authenticated startup receipt (`pid`, `paired`, `connected`) |
| `qr.png` (and `qr.txt` cleanup-only) | Pairing QR image; removed via the closed table when pairing finishes or fails |
| `spool-seq` | Monotonic batch counter (the single counter path; no alternate path under `spool/`) |
| `group-names.json` | Bridge's latest known group subjects (`@g.us`); replayed as standalone `chat_name` records for approved chats on every capturing start |

### Hand-over directory (`spool/`)

| Path | Role |
|---|---|
| `spool/.olympus-bridge-owned` | Ownership tag proving the bridge created `spool/` (untagged pre-existing directories stop the bridge) |
| `spool/<20-digit-seq>.jsonl` | Published record batches, named monotonically from `spool-seq` and moved in atomically after all batch media are linked; removed only by the connector after full emission |
| `spool/media/.olympus-bridge-owned` | Ownership tag on the hand-over media directory |
| `spool/media/{audio,images,video}/.olympus-bridge-owned` | Ownership tags on per-kind media directories |
| `spool/media/{audio,images,video}/<stem><ext>` | Hard-linked media files named by `media_path` in published records; removed only by the connector after the naming record file is emitted whole |

### Run temporary leaf (`spool/.tmp/<32-hex-leaf>/`)

Every temporary file of a run lives inside that run's one tagged 32-hex leaf:

| Path | Role |
|---|---|
| `spool/.tmp/.olympus-bridge-owned` | Ownership tag on the temporary parent (dot-prefixed so `ctx.local.list('spool')` hides it) |
| `spool/.tmp/<leaf>/.olympus-bridge-owned` | Ownership tag on the run leaf (removed last during leaf teardown) |
| `spool/.tmp/<leaf>/atomic/<16-hex>.tmp` | Staged bytes for atomic root-file replacements (`writeFileAtomicInDir` -> `replaceBridgeOwned`) |
| `spool/.tmp/<leaf>/media/{audio,images,video}/<16-hex>.tmp` | In-progress streaming media downloads |
| `spool/.tmp/<leaf>/media/{audio,images,video}/<stem><ext>` | Completed downloads awaiting inclusion in a batch directory |
| `spool/.tmp/<leaf>/building/<20-digit-batch>/records.jsonl` | Batch record file under construction (discarded if killed before ready rename) |
| `spool/.tmp/<leaf>/building/<20-digit-batch>/media/{audio,images,video}/<stem><ext>` | Media files moved into the batch directory before ready rename |
| `spool/.tmp/<leaf>/ready/<20-digit-batch>/{records.jsonl,media/...}` | Ready batch directory created by one rename from `building/`; published by `publishReadyBatch` on both live writes and startup settlement |
| `spool/.tmp/<leaf>/history/<safe-id>.pb.<16-hex>.tmp` | Staged history-sync notification before move into `history-pending/` |

### Kept history (`history-pending/`)

| Path | Role |
|---|---|
| `history-pending/.olympus-bridge-owned` | Ownership tag on the kept-history parent |
| `history-pending/<32-hex-leaf>/.olympus-bridge-owned` | Ownership tag on the one kept-history leaf |
| `history-pending/<32-hex-leaf>/<safe-id>.pb` | Undownloaded `HistorySyncNotification` protobuf kept during `--pair-only` or `--list-chats`, drained one at a time by capture and removed whole when empty or older than 7 days |

### Volume free-space ancestor lookup

- `existingAncestor(filepath.Join(stateDir, "spool", "media"))` walks upward
  via `filepath.Dir` strictly to find the nearest existing directory for
  read-only `statfs` volume space checks (`diskFloor`: max of 5 GB and 5% of
  the volume). It never creates, writes, or removes anything outside `stateDir`.

### Connector-relative paths (`v2/connectors/whatsapp/`, via `ctx.local`)

The TypeScript connector never sees `OLYMPUS_WHATSAPP_STATE_DIR` and accesses
only relative paths validated by `checkLocalRelPath` / `localRelInside`:

- Receipts and QR (read-only): `capture-status.json`,
  `native-service-readiness.json`, `pairing-status.json`, `qr.png`
- Hand-over listing and record files: `spool` (list) and `spool/<name>.jsonl`
  (non-dot regular files directly under `spool/`; read and removed only after
  whole-file validation and emission)
- Hand-over media references: `spool/media/...` (validated via
  `localRelInside(path, 'spool/media')`; any other path rejects the record file
  whole with `item_bad` naming only the filename; removed only after emitting
  the naming record file whole)

## Record Format and Media Handling

Each line in `spool/<20-digit-seq>.jsonl` is a JSON object (`record_version: 2`,
no media decryption keys, hashes, direct paths, or `secret_redacted` flags):

- Message records carry `id`, `chat_jid`, optional `chat_alt_jid`/`chat_alt_source`,
  `chat_name`, `sender_jid`, optional `sender_alt_jid`/`sender_alt_source`,
  `sender_name`, `sender_contact_name`, `from_me`, `timestamp`, `saved_at`,
  `text`, and optional quote/forward/edit/reaction/link-preview/media fields.
- Standalone group-name records carry `record_kind: "chat_name"`, `chat_jid`,
  `chat_name`, `timestamp`, `saved_at`, and `message_kind: "system"`.
- Every piece of media (voice notes, images, videos, video notes) is streamed
  into the run leaf and kept without quota; below the free-space floor, the
  message is still handed over with `download_status: "waiting_for_disk"` and
  download credentials stay exclusively in `media-waiting.db` until disk room
  returns.
