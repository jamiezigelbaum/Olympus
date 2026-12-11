# Local Files Provider Notes (`v2/connectors/local-files/`)

Source ID: `local-files` (display name `Local Files`, part `files`). Reads owner-chosen
local directories (including Reflect export/sync folders) strictly read-only through a
helper process and `ctx.local` hand-over (`spool/`).

## 1. Read-Only Guarantee and Helper Architecture

- **Never modifies user files:** The `local-files-scanner` helper (`olympus-local-files-scanner`)
  opens owner-chosen roots strictly read-only. Neither the helper nor this connector ever
  moves, renames, edits, or deletes any file in any owner directory.
- **Zero ambient host access in connector code:** Under Olympus 2.0's connector boundary,
  `v2/connectors/local-files/src/` never imports `node:fs` or `node:child_process`, never
  reads `process.env`, and never calls `fetch` or `ctx.http`. All disk access is mediated
  by the engine's `ctx.local` handle (`run('scan')`, `list('spool')`, `read(...)`,
  `remove(...)`) confined to the account's helper directory (`OLYMPUS_LOCAL_FILES_STATE_DIR`).
- **Configured roots via engine config:** `createLocalFilesHelperTable(binDir)` maps the
  `scan` action (`--scan`, `wait: true`) with `envFromConfig: { roots_json: 'OLYMPUS_LOCAL_FILES_ROOTS_JSON' }`.
  When no roots are configured yet (`run('scan')` returns `item_bad` or reports `no_roots`
  and `spool/` has no pending batches), `sync` returns `{ outcome: 'ok', items_emitted: 0 }`
  idle instead of failing the account.

## 2. Symlink and Path-Traversal Safety

- The scanner rejects symlinks that escape a configured root and ignores hidden/dot-prefixed
  in-progress spool temp files.
- Every binary attachment `local_path` in a spool record is validated with `localRelInside(rel, 'spool')`
  (rejecting leading `/`, `..`, `.`, backslashes, NUL bytes, and paths outside `spool/`).
  Any record carrying an out-of-bounds `local_path` omits `attachment_ref` and never passes
  that path to `ctx.local.remove`.
- Normalized folder paths collapse repeated slashes, normalize separators to `/`, and
  synthesize every missing ancestor `NormalizedFolder` (`path` + `parent_external_id`) in
  parent-first order so folder-level privacy rules always resolve cleanly.

## 3. Reflect Folders and File Content Handling

- **Reflect folders:** Markdown notes and daily journals synced or exported into a local
  Reflect folder are scanned as ordinary folder trees under their normalized path (e.g.,
  `/Reflect/daily/2026-12-10.md`), preserving folder hierarchy for per-folder rules.
- **Inline text vs. binary hand-over:**
  - Plain-text files emitted with `body_text` in the JSONL record are ingested inline.
  - Binary files (PDF, Office docs, images, audio, video) are copied read-only by the
    scanner into `spool/` and referenced via `attachment_ref.local_path` when their size
    is within `ctx.limits.EXTRACT_MAX_FILE_BYTES`. Oversized binaries emit metadata only
    with `attachment_skipped_reason: 'exceeds_max_file_bytes'`.
- **Deleted files:** Removed files arrive as `{ kind: 'deleted', external_id, ... }` records
  and emit `status: 'deleted'` tombstones (`body_text: null`).

## 4. Spool Hand-Over and Post-Commit Cleanup

- The scanner writes each completed batch atomically into `spool/<batch>.jsonl` (skipping
  dot-prefixed temp files).
- `sync(ctx)` lists `spool` in deterministic byte order, normalizes each `.jsonl` file,
  chunks `folders` and `items` to `ctx.limits.PUSH_BATCH_MAX_ITEMS`, emits with updated
  cursor `{ last_scan_ms, last_batch }`, and only after `ctx.emit` commits removes any
  validated spooled binary copies followed by the consumed `.jsonl` batch file. A crash
  before removal replays the batch idempotently on the next run.
