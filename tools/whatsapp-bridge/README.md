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

## Build and Checks

Requires Go >= 1.26 and a C compiler (both `session.db` and `media-waiting.db`
use `mattn/go-sqlite3`, which is CGO).

```sh
cd tools/whatsapp-bridge
CGO_ENABLED=1 go build -o olympus-whatsapp-bridge .
```

Dependencies resolve from the public module proxy (`go.mod`/`go.sum` are
committed; nothing is vendored).

### Static error checking (`errcheck`)

The bridge is checked with `errcheck -blank -ignoretests` at pinned version
`v1.30.0` (run by `tools/whatsapp-bridge/scripts/check.sh`):

```sh
go install github.com/kisielk/errcheck@v1.30.0
cd tools/whatsapp-bridge
errcheck -blank -ignoretests -exclude config/errcheck-exclude.txt ./...
```

The written allowance in `config/errcheck-exclude.txt` contains a single entry:
`(olympus/whatsapp-bridge.readOnlyCloser).release` (called solely by
`closeReadOnly` in `helper_fs.go:88`), the one helper used for closing a
read-only handle (read descriptor, directory handle, read rows, or advisory
lock release). There is no blanket `Close` allowance; every writable file and
database `Close()` is checked.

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
  enforced where each record is made (before media fetch). Registers the live
  event handler with `AddEventHandlerWithSuccessStatus` (answering yes only
  once its batch is ready in the hand-over; no memory queue outlives the
  handler) and sets both manual history switches (`ManualHistorySyncDownload`
  and `DisableManualHistorySyncReceipt`). Never captures without a scope.
- `--pair-only`: pair (or verify an existing link), emit JSON events on stdout
  (`qr`, `linked`, `ready`), set both manual history switches and write
  incoming history-sync notifications as framed files in the tagged inbox
  `spool/.history-pending/` before sending the history receipt, and exit
  without capturing.
- `--list-chats`: list contact and joined-group metadata as JSON on stdout;
  sets both manual history switches and keeps any incoming history-sync
  notifications in `spool/.history-pending/` before sending the history
  receipt; never captures messages.
- `--unlink`: always takes `bridge.lock` when the state folder exists, logs the
  linked device out of WhatsApp (with both manual history switches enabled),
  removes session files and receipts, empties `media-waiting.db`, clears the
  history inbox and `group-names.json`, and prints `{"unlinked":true}` only
  when the provider confirmed sign-out and every local step succeeded. When
  offline, removes local state and prints `{"status":"unlinked_locally",...}`
  noting the phone may still list the device, then exits non-zero. Leaves
  `spool-seq` and published hand-over files untouched.

Every mode that takes `bridge.lock` goes through `acquireBridgeRun`: under the
lock, it settles and removes every earlier tagged leaf (and reaps any
unfinished-make or stranded empty generated leaf) under `spool/.tmp/`, checks
`spool-seq` strictly even on an idle start, checks whether `session.db` holds
a linked device (clearing old link state if not), and creates this run's one
tagged leaf.

## Error Disposition (Rule 5: an error is never an answer)

A failed `stat`, `read`, `decode`, SQL query, row iteration, `sync`, or lookup
error (such as `ENOSPC`) is never interpreted as "absent", "empty", "no",
"not ours", or "done". Only `os.ErrNotExist` from the call itself means absent.

| Call kind | Disposition | Behavior |
|---|---|---|
| File `stat`, `read`, and `decode` (`spool-seq`, framed history inbox `.pb`, directory tags, `session.db`) | **Stop** | Abort the step, leave the target file/directory in place, and report the error in stderr/status (exits non-zero on startup, publish, or unlink roads). |
| Database SQL query, `Exec`, `Scan`, and row iteration (`media-waiting.db`, `session.db`) | **Stop** | Abort the step, preserve all rows in place, and report the error; never treat a failed query or row iteration as empty. |
| Disk mutations and durability sync (`mkdir`, `write`, `sync`, `chmod`, `rename`, `link`, `unlink`, `rmdir`) | **Stop** | Abort the step, preserve the source (ready batch, waiting row, inbox notification, or session state), and report the error. |
| Community lookup and approval scope (`decideCaptureScope`) | **Not known (hold)** | Scope has three answers: `yes`, `no`, `not known`. Only a connected `no` removes a waiting row; `not known` refuses live ack, leaves the history inbox file in place, fetches nothing, removes nothing, and asks again on the next pass. |
| Write-only receipts (`capture-status.json` heartbeat, `pairing-status.json`, `native-service-readiness.json`, `qr.png`) | **Report and continue** | Log the error, count it for the next receipt (`reported_errors`), and continue running (pairing QR write failure still stops pairing with `qr_artifact_failed`). |
| Refetchable provider facts (`group names` snapshot/lookup, `community marks`, provider history `DeleteMedia`) | **Report and continue** | Log a fixed error reason (never provider URLs/media auth tokens), count it in the next receipt, and continue; provider facts are asked again / refetched on the next pass and provider history blobs expire on WhatsApp's servers. |

## Durable State, Path Inventory, and Retirement Owners

Every path the bridge derives or the connector accesses is rooted inside the
required absolute `OLYMPUS_WHATSAPP_STATE_DIR` (or walked upward read-only from
it for `statfs` volume free space):

### State-folder root (closed table: `bridgeRootFiles` in `helper_fs.go`)

Every file the bridge may write, replace, or remove directly in
`OLYMPUS_WHATSAPP_STATE_DIR` is enumerated in one closed table (`0600`, no
symlinks followed; all replacements go through `replaceBridgeOwned`, all
removals through `removeBridgeOwnedAt`):

| Path | Role & Retirement Owner |
|---|---|
| `bridge.lock` | Advisory `flock` lock file; kept permanently (never unlinked/removed) so contenders always lock the same inode. |
| `session.db` | whatsmeow linked-device session store (SQLite, secret material); retired on `--unlink` / logout when the session ends. |
| `session.db-wal`, `session.db-shm`, `session.db-journal` | SQLite WAL/SHM/journal sidecars for `session.db`; retired on `--unlink` / logout when the session ends. |
| `media-waiting.db`, `media-waiting.db-wal`, `media-waiting.db-shm`, `media-waiting.db-journal` | Bridge-owned SQLite backlog (`media_waiting` table, never holds message text or saved chat titles, queried strictly in bounded pages); a failed insert fails the handler; each waiting row is retired by the drain only after its follow-up batch is ready, matching `(seq, chat_jid, msg_id)` so an older revision never removes a newer row, or by a connected `scopeNo` / provider-answered permanent failure (a disconnect retires nothing); emptied and sidecars removed on `--unlink` or start without a linked device. |
| `capture-status.json` | Heartbeat receipt (`connected`, `connected_through`, `media_waiting_for_disk`, `unrecognized_files`, `reported_errors`, `expired_history_notifications`; no identifiers or text); replaced atomically as a write-only receipt and removed on `--unlink`. |
| `pairing-status.json` | Fixed, content-free pairing status receipt; replaced atomically and removed on `--unlink`. |
| `native-service-readiness.json` | Authenticated startup readiness receipt (`pid`, `paired`, `connected`); replaced atomically and removed on `--unlink`. |
| `qr.png` (and `qr.txt` cleanup-only) | Pairing QR picture; replaced atomically during pairing and removed when pairing ends or on `--unlink`. |
| `spool-seq` | Monotonic hand-over high-water counter (the single counter path); preserved across `--unlink` and re-pairing, never reset or removed, outlives any session. If absent, seeded from the highest issued batch number in `spool/`. |
| `group-names.json` | Bridge's latest known group subjects (`@g.us`) name snapshot; one writer (`remember`) updates it and one publisher (`publishChat`) reads it at emit time; retired on `--unlink` or any start when no linked device exists. |

### Hand-over directory (`spool/`)

| Path | Role & Retirement Owner |
|---|---|
| `spool/.olympus-bridge-owned` | Directory ownership tag proving the bridge created `spool/` (unfinished empty/partial-tag makes are finished; other untagged dirs stop the bridge). |
| `spool/<20-digit-seq>.jsonl` | Published hand-over record batches (`records.jsonl` moved in atomically after all batch media are hard-linked); retired/removed only by the connector's `sync` after whole-file emit. |
| `spool/media/.olympus-bridge-owned` | Ownership tag on the hand-over media directory. |
| `spool/media/{audio,images,video}/.olympus-bridge-owned` | Ownership tags on per-kind media directories. |
| `spool/media/{audio,images,video}/<stem>-<token><ext>` | Unique per-batch attachment media file hard-linked into `spool/media/` (one unique path per delivery; never shared across batches); retired/removed only by the connector's `sync` after emitting the naming record file whole. |

### Run temporary leaf (`spool/.tmp/<32-hex-leaf>/`)

Every temporary file of a run lives inside that run's one tagged 32-hex leaf:

| Path | Role & Retirement Owner |
|---|---|
| `spool/.tmp/.olympus-bridge-owned` | Ownership tag on the temporary parent (dot-prefixed so `ctx.local.list('spool')` hides it). |
| `spool/.tmp/<leaf>/.olympus-bridge-owned` | Leaf ownership tag (removed last right before `rmdir`; an empty or partial-tag-only generated leaf is reaped by settle's `rmdir`). |
| `spool/.tmp/<leaf>/atomic/<16-hex>.tmp` | Atomic staging file for root-file replacements (`writeFileAtomicInDir` -> `replaceBridgeOwned`); promoted by rename or discarded on settle. |
| `spool/.tmp/<leaf>/media/{audio,images,video}/<16-hex>.tmp` | In-progress streaming media downloads; discarded on settle if interrupted. |
| `spool/.tmp/<leaf>/media/{audio,images,video}/<stem>-<token><ext>` | Completed downloads awaiting inclusion in a batch directory; moved into `building/` or discarded on settle. |
| `spool/.tmp/<leaf>/building/<20-digit-batch>/{records.jsonl,media/...}` | Unready batch directory under construction; promoted by one atomic rename to `ready/` or discarded whole by settle. |
| `spool/.tmp/<leaf>/ready/<20-digit-batch>/{records.jsonl,media/...}` | Ready batch directory; published by `publishReadyBatch` (live or at settle), which links media, moves `records.jsonl`, and retires/removes the ready directory last. |
| `spool/.tmp/<leaf>/history/<16-hex>.tmp` | In-progress framed history-sync notification renamed atomically into `spool/.history-pending/`; discarded with the run leaf if interrupted before rename (no history receipt was sent). |

### History inbox (`spool/.history-pending/`) and provider copies

| Path | Role & Retirement Owner |
|---|---|
| `spool/.history-pending/.olympus-bridge-owned` | Ownership tag on the single tagged history inbox inside the hand-over (dot-prefixed so `ctx.local.list('spool')` never shows it). |
| `spool/.history-pending/<ts>-<seq>-<safe-id>.pb` | Framed `HistorySyncNotification` file (magic + length + CRC32 + protobuf, remote or inline), written before sending the history receipt; retired only by the history drain after its batches are ready, on provider gone / 7-day expiry (counted), or on `--unlink` / start without a linked device. |
| Provider's history blob/copy (on WhatsApp's servers) | Asked to be deleted (`DeleteMedia`, logging only a fixed error reason on failure) only after the inbox file is removed while connected; if that fails or is killed, the provider's own expiry ends it and nothing is lost. |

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

## Left by Design (Intentional Recovery Boundaries)

The following boundaries are intentional and accepted by design:

- **A kill between the library's own write of its session state and the bridge's write (or live messages in memory before ready):** a live message or notification killed between whatsmeow's session-state write and the bridge's ready batch / inbox write may be treated as delivered by the provider and ignored on resend; closing that window would require keeping message text outside the hand-over, which is forbidden.
- **A kill between two media links of one publish:** startup settle finishes
  publishing the ready batch, accepting an already-present hard link only when
  it is the same inode (`os.SameFile`) and completing the remaining links and
  record move.
- **A repeat / replay of a published record file after connector emit:** if the
  connector crashes after `emit` returns and before removing the record file,
  the next `sync` skips already-known plain messages (preserving newer edits
  and tolerating already-removed attachments) and removes the record file.
- **The provider SDK / library's own writes during pairing:** whatsmeow manages
  its own SQLite transactions into `session.db` while negotiating and storing a
  new linked-device identity during pairing.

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
  into the run leaf under a unique per-delivery filename and kept without quota;
  below the free-space floor, the message is handed over with
  `download_status: "waiting_for_disk"` (only if persisting the waiting row
  succeeded) and download credentials stay exclusively in `media-waiting.db`
  until disk room returns.
