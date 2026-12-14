# Upgrading from Olympus 1.x to Olympus 2.0

Olympus 2.0 uses a new unified SQLite store, a new default data directory (`~/Library/Application Support/Olympus2` on macOS, `~/.local/share/olympus2` on Linux), and a new default loopback port (`41900`).

Your Olympus 1.x data directory is **never modified** by Olympus 2.0. `olympus migrate-v1` opens all 1.x SQLite databases and settings files strictly read-only, creates a full pre-migration backup first, streams items with bounded memory, and verifies row-by-row parity.

## Before you start

1. **Stop Olympus 1.x** so no writer is mutating the 1.x SQLite files while migrating.
2. **Confirm prerequisites:**
   - Bun `1.4.5` (see `.bun-version`)
   - On Linux: `bubblewrap`, `poppler-utils`, `ffmpeg`, `espeak-ng`
   - Enough free disk space for both `--backup-dir` (a copy of your 1.x data root) and the new 2.0 data directory.
3. **Prepare `0700` (owner-only) working directories:**
   `migrate-v1` refuses to run unless `--work-dir` is a real directory with `0700` permissions, and refuses overlapping paths between `--root`, `--data-dir`, `--work-dir`, and `--backup-dir`.

```bash
mkdir -m 700 -p "$HOME/.local/share/olympus2" "$HOME/.cache/olympus-migrate-work" "$HOME/.local/share/olympus-v1-backup"
```

## 1. Run the migration

```bash
olympus migrate-v1 \
  --root /path/to/olympus-v1-data \
  --data-dir "$HOME/.local/share/olympus2" \
  --work-dir "$HOME/.cache/olympus-migrate-work" \
  --backup-dir "$HOME/.local/share/olympus-v1-backup" \
  --owner-config-dir /path/to/olympus-v1-config
```

What `migrate-v1` carries over:
- All 10 v1 sources (`gmail.email`, `google_drive.docs`, `dropbox.files`, `local.files`, `archive.imports`, `x.bookmarks`, `telegram.messages`, `whatsapp.personal.messages`, `readwise.library`, `evernote.notes`).
- Compatible stored vectors (matching the active embedding model epoch) so you do not have to re-embed everything from scratch.
- People records, linked identities, owner rules, and per-item manual privacy choices.
- **Level-floor guarantee:** migration never lowers an item's privacy tier below its 1.x tier, and 1.x Secret items stay permanently tombstoned (`body_text = NULL`, zero chunks/FTS/vectors).

## 2. Verify migration parity

Re-run with `--verify-only` (opens the 2.0 store read-only and checks every migrated row against the 1.x source):

```bash
olympus migrate-v1 \
  --root /path/to/olympus-v1-data \
  --data-dir "$HOME/.local/share/olympus2" \
  --work-dir "$HOME/.cache/olympus-migrate-work" \
  --backup-dir "$HOME/.local/share/olympus-v1-backup" \
  --verify-only
```

Expect `exitCode: 0` and `codes: []` on the final JSON summary line.

## 3. Optional: copy OAuth sign-ins on the same machine

If you are migrating on the same computer and want to copy stored OAuth sign-ins into Olympus 2.0's encrypted `credentials.enc` (never printed or logged):

```bash
olympus migrate-v1 \
  --copy-sign-ins \
  --data-dir "$HOME/.local/share/olympus2" \
  --owner-config-dir /path/to/olympus-v1-config
```

Any token that cannot be reused or has expired will surface under **Home → Needs you → Reconnect** once the engine starts.

## 4. Initialize CLI access, start Olympus 2.0, and verify ingestion health

```bash
# Install OS service and provision CLI bearer token (or use --no-start for manual startup)
olympus setup --data-dir "$HOME/.local/share/olympus2"

# Check engine, store, tokens, limits, and full ingestion completeness audit
olympus doctor --ingestion
olympus status
```

Confirm `ingestion.accounting` reports `balanced=true`, `0 silent skips`, and `work_owed(extract) matches live pending items`. Then open the dashboard at `http://localhost:41900` to register a WebAuthn passkey and reconnect any sources that need sign-in.

## Key differences from 1.x

| Area | Olympus 1.x | Olympus 2.0 |
|---|---|---|
| Privacy tier labels | Personal / Private / Secret | **Internal / Confidential / Secret** |
| Default data folder | `~/Library/Application Support/Olympus` / `~/.local/share/olympus` | `~/Library/Application Support/Olympus2` / `~/.local/share/olympus2` |
| Default loopback port | Worker port | `127.0.0.1:41900` |
| OpenClaw plugin host | `>=2026.7.1` | `>=2026.12.5` (thin `/v1` client, 5 verbs + `olympus_export`) |
| Extraction isolation | In-process / helper workers | No-network OS sandbox (`sandbox-exec` / `bubblewrap`) |
| Dashboard protection | Per-browser unlock cookie | WebAuthn passkeys (`@simplewebauthn/server`) + optional passphrase |
| Removed features | zkAPI, watches, ChatGPT private-answer panel, presets | Intentionally cut in 2.0 |
