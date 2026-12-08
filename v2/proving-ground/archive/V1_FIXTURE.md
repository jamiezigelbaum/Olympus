# Olympus v1 Made-Up Fixture Reference (for Migrator Lane L8)

Generated deterministically by:

```bash
bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]
```

The v1 data root lives at `<out>/v1-data/`. Beside it sits `<out>/canaries.json` (the Secure `10` and Secret `30` canary tokens, item IDs, and levels). Pass `--embed-model-id <id>` if a caller needs a specific v1 `embedding_models.model_id` string (defaults to `v1-local-embed-768`, 768-dim float32 LE + 256-dim int8 digest).

## Top-Level Files Under `<out>/v1-data/`

| Path | Contents |
|---|---|
| `registry.json` | Schema v2 folder-layout account registry covering all 10 active v1 sources |
| `olympus-config/tier-rules.json` | 3 owner rules (`rule-published-folder` Dropbox `/published` force `private`, `rule-newsletter-domain` Gmail `@newsletter.synthetic.example` force `private`, `rule-health-chat` Telegram `tg-health` prior `secure`) |
| `olympus-config/privacy.json` | Owner privacy profile matching v1 shape |
| `people-index.sqlite` | `people_meta`, `people_persons` (8 exchanged people), `people_identities` (14), `people_contact_cards` (7), `people_corrections` (3: `not_same` Maya Chen vs Maya Patel, `merge` Zoë Laurent `@lid` + email, `rename` José Álvarez) |
| `file-extraction-jobs.sqlite` | `extraction_jobs` (2: failed `lf-unreadable-bin`, completed `lf-scan-pdf`), `extraction_artifacts` (1 OCR artifact) |
| `x-bookmarks-api-usage.sqlite` | `x_api_usage_days` (1 row), `x_bookmarks_live_state` (1 row) |
| `media-cache/<sha256>.jpg` | 3 valid baseline JPEGs referenced by `dropbox.files` photo chunks (`media_path`, `media_sha256`) and `media_judgments` |
| `files/*` | Real multi-page PDF (`meridian-charter-2026.pdf`, 12 pages), scan PDF (`scanned-receipt-2026.pdf`), XLSX (`q4-studio-budget.xlsx`), DOCX (`ana-sofia-notes.docx`), Pages (`atelier-roadmap.pages`), Keynote (`launch-deck.key`), unreadable binary (`corrupted-ledger-99.bin`) |

## Per-Source Files and Verified Read-Only SQL Counts (`--scale small`, `--seed 42`)

Verified by opening every generated `.sqlite` database strictly read-only with `v2/proving-ground/m0/lib/v1-sql.ts` (`openV1ReadOnly`) and `v2/proving-ground/m0/tests/test-4.ts` (`partition_sum_matches: true` across all 10 sources; 0 errors).

In v1's SQLite ledger vocabulary: `private` = v1 lowest active level (Personal → v2 Private `0`), `secure` = v1 protected level (Private → v2 Secure `10`), `secrets` = v1 Secret (→ v2 Secret `30`). In `sniffer_verdicts.tier`: `personal` → `0`, `private` → `10`.

| Source (`sources/<id>/1/stores/`) | Store DBs (+ sidecars beside `secure_local`) | `public_safe` rows | `internal` rows | `secure_local` rows | Ledger `private` | Ledger `secure` | Ledger `secrets` | Tombstoned | Chunks | Vectors | Extra Raw Files |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `x.bookmarks` | `internal.sqlite`, `secure_local.sqlite` + `.tier-ledger`, `.tier-sniffer`, `.secret-locations` | — | 117 | 14 | 114 | 12 | 1 | 2 | 126 | 126 | `raw/x-reconcile.sqlite` |
| `whatsapp.personal.messages` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 280 | 31 | 279 | 28 | 2 | 0 | 308 | 307 | `raw/whatsapp/spool/2026-12-08.jsonl`, `raw/whatsapp/media/audio/vn-01.wav` |
| `telegram.messages` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 172 | 22 | 171 | 20 | 1 | 0 | 191 | 191 | `raw/telegram-spool/2026-12-08.jsonl` |
| `readwise.library` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 52 | 10 | 51 | 8 | 1 | 0 | 59 | 59 | — |
| `gmail.email` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 8 | 139 | 20 | 146 | 17 | 2 | 0 | 164 | 163 | — |
| `google_drive.docs` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 4 | 68 | 14 | 71 | 12 | 1 | 0 | 83 | 83 | — |
| `dropbox.files` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 4 | 77 | 16 | 80 | 13 | 2 | 0 | 94 | 93 | `media-cache/*.jpg` (`media_judgments` rows) |
| `evernote.notes` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 52 | 11 | 51 | 9 | 1 | 0 | 60 | 60 | — |
| `local.files` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 3 | 63 | 14 | 65 | 11 | 2 | 0 | 77 | 76 | `files/*` |
| `archive.imports` (`email.*`, `chat.*`, `note.*`) | `<family>.internal.sqlite`, `<family>.secure_local.sqlite` + sidecars per family | — | 61 | 11 | 60 | 9 | 1 | 0 | 69 | 69 | `raw/archive-imports.json` |
| **Total (`small`)** | 12 tier sets across 10 sources | **19** | **1,081** | **163** | **1,088** | **139** | **14** | **2** | **1,231** | **1,227** | — |

Note: `internal` + `secure_local` + `public_safe` row sums exceed unique active items by 20 because every source plants 2 dual-store items (`case-dual-store` current in both `internal` and `secure_local`, plus `case-long-excerpt-zero` with a superseded copy in `secure_local`). At `--scale full`, bulk counts scale to ~230,000 items (110k WhatsApp, 65k Telegram, 22k Gmail, 10k Dropbox, 7k Google Drive, 5k Local Files, 3.5k X bookmarks, 3k Archive imports, 2.5k Readwise, 2k Evernote).

## Planted Section 12 Migration Cases (Where Every Case Lives)

Every source (and `archive.imports`'s `email` family) contains these exact `provider_item_id` rows:

| Case (Plan Section 12) | `provider_item_id` | v1 Placement | Expected v2 Migration Outcome |
|---|---|---|---|
| Present in two level stores (both `current`) | `case-dual-store` | Live in both `internal.sqlite` and `secure_local.sqlite` (`tier_copies` both `current`) | Deduplicated; takes higher level `tier = 10` (Secure) |
| Superseded duplicate copy | `case-long-excerpt-zero` | Live in `internal.sqlite` + `superseded` row in `secure_local.sqlite` | Active copy governs; re-judge rule below applies |
| v1 lowest-level `<= 1,200` chars | `case-short-low` | `internal.sqlite`, `tier_items = 'private'` | Settled `tier = 0` (Private) |
| v1 lowest-level `> 1,200` chars, no rule/manual/windows | `case-long-excerpt-zero` | `internal.sqlite`, 0 `chunk_window_verdicts` | `tier = 10`, `tier_source = 'pending'` (re-judge queue, R24a) |
| v1 lowest-level `> 1,200` chars, partial windows | `case-long-excerpt-partial` | `internal.sqlite`, missing last window in `chunk_window_verdicts` | `tier = 10`, `tier_source = 'pending'` (re-judge queue, R24a) |
| v1 lowest-level `> 1,200` chars, owner force rule | `case-long-owner-rule` | `internal.sqlite`, `decided_by = 'owner_rule'` + matching `tier-rules.json` | Settled `tier = 0`, `tier_source = 'owner_rule'` |
| v1 lowest-level `> 1,200` chars, manual choice | `case-long-manual` | `internal.sqlite`, `decided_by = 'override'` + `tier_overrides` row | Settled `tier = 0`, `tier_source = 'manual'` |
| v1 lowest-level `> 1,200` chars, full window verdicts | `case-long-full-windows` | `internal.sqlite`, `chunk_window_verdicts` covering all 1,200-char windows | Settled `tier = 0`, `tier_source = 'judge'` |
| Settled v1 `secure` | `case-secure-settled` | `secure_local.sqlite`, `tier_items = 'secure'` | `tier = 10` (Secure), never `0` |
| Pending v1 `secure` | `case-secure-pending` | `secure_local.sqlite`, `content_pending = 1` | `tier = 10`, `tier_source = 'pending'` |
| Secret tombstone (empty body) | `case-secret-1` | `secure_local.sqlite`, `tier_items = 'secrets'`, `secret_locations` row | `tier = 30`, `body_text = NULL`, 0 chunks |
| Secret canary (text present in v1 chunk) | `{wa,gm,db,lf}-secret-canary-1` | `secure_local.sqlite`, `tier_items = 'secrets'`, `secret_locations` row, 0 vectors | `tier = 30`, `body_text = NULL`, 0 chunks (must drop text) |
| Secure canary | `{wa,gm,gd,db,ev,lf}-secure-canary-1` | `secure_local.sqlite`, `tier_items = 'secure'` | `tier = 10` (Secure), token in `canaries.json` |
| Dead X bookmark stubs | `700000000000000000`, `700000000000000001` (`x.bookmarks`) | `internal.sqlite`, `tombstoned = 1`, `deleted_at` set | `status = 'deleted'`, 0 chunks |
| Archive-migrated X bookmarks | `800000000000000000`–`800000000000000002` (`x.bookmarks`) | `internal.sqlite`, `sync_run_id = 'run-x-archive'` (`x_bookmarks_archive`) | `saved_at_estimated = 1` |
| Voice transcripts | `wa-dm-voice` (`whatsapp`), `tg-voice-1` (`telegram`) | `internal.sqlite`, audio MIME + transcript text chunk | Transcript preserved without re-transcription |
| Photo & scan OCR text | `photo-kayak`, `photo-receipt`, `photo-lab` (`dropbox`), `lf-scan-pdf` (`local.files`) | `chunks.media_path`, `media_sha256`, `media_judgments`, `file-extraction-jobs.sqlite` | OCR text, `media-cache` refs, and vectors preserved |
