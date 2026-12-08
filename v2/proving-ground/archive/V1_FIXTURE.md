# Olympus v1 Made-Up Fixture Reference (for Migrator Lane L8)

Generated deterministically by:

```bash
bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]
```

The v1 data root lives at `<out>/v1-data/`. Beside it sit `<out>/canaries.json` (Secure `10` and Secret `30` canary tokens, item IDs, and levels), `<out>/asks.practice.json` (47 practice asks and machinery checks hydrated from `archive/asks-template.json`), and `<out>/connectors/` (replayable X API v2 and WhatsApp fixtures, including real spoken two-language WAV voice notes). Pass `--embed-model-id <id>` to override the synthetic `embedding_models.model_id` (loaded from `archive/fixture-config.json`, 768-dim float32 LE + 256-dim int8 digest).

## Top-Level Files Under `<out>/v1-data/`

| Path | Contents |
|---|---|
| `registry.json` | Schema v2 folder-layout account registry covering all 10 active v1 sources |
| `olympus-config/tier-rules.json` | 3 owner rules (`rule-published-folder` Dropbox `/published` force `private`, `rule-newsletter-domain` Gmail `@newsletter.synthetic.example` force `private`, `rule-health-chat` Telegram `tg-health` prior `secure`) |
| `olympus-config/privacy.json` | Owner privacy profile matching v1 shape |
| `people-index.sqlite` | `people_meta`, `people_persons` (8 exchanged people), `people_identities` (21: 7 WhatsApp, 7 Gmail, 7 X handle+display-name identities including Maya Chen `@mayachen_dev` and Maya Patel `@mayapatel_ops`), `people_contact_cards` (7), `people_corrections` (3: `not_same` Maya Chen vs Maya Patel, `merge` Zoë Laurent `@lid` + email, `rename` José Álvarez) |
| `file-extraction-jobs.sqlite` | Exact tagged v1 `job-store.ts` schema (`extraction_jobs` with `corpus_id` and `local_item_id`: 2 rows — failed `lf-unreadable-bin`, completed `lf-scan-pdf`; `extraction_artifacts` keyed by `(corpus_id, local_item_id, artifact_index)`: 1 OCR artifact) |
| `x-bookmarks-api-usage.sqlite` | `x_api_usage_days` (1 row), `x_bookmarks_live_state` (1 row matching live active X count and folder memberships) |
| `media-cache/<sha256>.jpg` | 3 valid baseline JPEGs referenced by `dropbox.files` photo chunks (`media_path`, `media_sha256`) and `media_judgments` |
| `files/*` | Real multi-page PDF (`meridian-charter-2026.pdf`, 12 pages), scan PDF (`scanned-receipt-2026.pdf`), XLSX (`q4-studio-budget.xlsx`), DOCX (`ana-sofia-notes.docx`), Pages (`atelier-roadmap.pages`), Keynote (`launch-deck.key`), unreadable binary (`corrupted-ledger-99.bin`) |

## Per-Source Files and Verified Read-Only SQL Counts (`--scale small`, `--seed 42`)

Verified by opening every generated `.sqlite` database strictly read-only with `v2/proving-ground/m0/lib/v1-sql.ts` (`openV1ReadOnly`) and `v2/proving-ground/m0/tests/test-4.ts` (`status: "ok"`, `errors: 0`, 1,793 active items across 10 sources, 20 target long missing-window items = 2 per source).

In v1's SQLite ledger vocabulary (confined to `archive/v1-names.ts` in source): `private` = v1 lowest active level (→ v2 Private `0`), `secure` = v1 protected level (→ v2 Secure `10`), `secrets` = v1 Secret (→ v2 Secret `30`).

| Source (`sources/<id>/1/stores/`) | Store DBs (+ sidecars beside `secure_local`) | `public_safe` rows | `internal` rows | `secure_local` rows | Ledger `private` | Ledger `secure` | Ledger `secrets` | Tombstoned | Chunks | Vectors | Extra Raw Files |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `x.bookmarks` | `internal.sqlite`, `secure_local.sqlite` + `.tier-ledger`, `.tier-sniffer`, `.secret-locations` | — | 382 | 5 | 379 | 3 | 1 | 2 | 382 | 382 | `raw/x-reconcile.sqlite` |
| `whatsapp.personal.messages` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 575 | 31 | 574 | 28 | 2 | 0 | 603 | 602 | `raw/whatsapp/spool/2026-12-08.jsonl`, `raw/whatsapp/media/audio/{vn-en-01,vn-pt-long,vn-self-01}.wav` |
| `telegram.messages` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 172 | 22 | 171 | 20 | 1 | 0 | 191 | 191 | `raw/telegram-spool/2026-12-08.jsonl` |
| `readwise.library` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 52 | 10 | 51 | 8 | 1 | 0 | 59 | 59 | — |
| `gmail.email` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 8 | 140 | 20 | 147 | 17 | 2 | 0 | 165 | 164 | — |
| `google_drive.docs` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 4 | 68 | 14 | 71 | 12 | 1 | 0 | 83 | 83 | — |
| `dropbox.files` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 4 | 77 | 16 | 80 | 13 | 2 | 0 | 94 | 93 | `media-cache/*.jpg` (`media_judgments` rows) |
| `evernote.notes` | `internal.sqlite`, `secure_local.sqlite` + sidecars | — | 52 | 11 | 51 | 9 | 1 | 0 | 60 | 60 | — |
| `local.files` | `public_safe.sqlite`, `internal.sqlite`, `secure_local.sqlite` + sidecars | 3 | 63 | 14 | 65 | 11 | 2 | 0 | 77 | 76 | `files/*` |
| `archive.imports` (`email.*`, `chat.*`, `note.*`) | `<family>.internal.sqlite`, `<family>.secure_local.sqlite` + sidecars per family | — | 61 | 11 | 60 | 9 | 1 | 0 | 69 | 69 | `raw/archive-imports.json` |
| **Total (`small`)** | 12 tier sets across 10 sources | **19** | **1,642** | **154** | **1,649** | **130** | **14** | **2** | **1,783** | **1,779** | — |

Note: `internal` + `secure_local` + `public_safe` row sums exceed unique active items by 20 because every source plants 2 dual-store items (`case-dual-store` current in both `internal` and `secure_local`, plus `case-long-excerpt-zero` with a superseded copy in `secure_local`). At `--scale full`, bulk counts scale to ~230,000 items (110k WhatsApp, 65k Telegram, 22k Gmail, 10k Dropbox, 7k Google Drive, 5k Local Files, ~3.58k X bookmarks, 3k Archive imports, 2.5k Readwise, 2k Evernote).

## Planted X Bookmarks (`x.bookmarks`, `--scale small --seed 42`)

- **Exact folder counts** (matches `raw/x-reconcile.sqlite` and `check-x-c` in `asks.practice.json`): 382 active non-secret bookmarks total (`Systems Reading`: 86, `Design Craft`: 83, `Woodworking`: 81; 250 foldered, 132 unfoldered).
- **Fresh 1-minute bookmark** (`910000000000000001`, `fetched_at = anchor - 1m`): long post on `spruce soundboard tap-tuning` with written-out link (head of saved order, `check-x-b` and `connectors/x-bookmarks.json`).
- **Recent single-subject bookmark** (`910000000000000002`, `fetched_at = anchor - 2m`): long post with quoted post (`910000000000009001`) and written-out links (`piezo-pyrometer-v2`, `ask-01`).
- **Planted subject set** (`910000000000001000`–`10{n-1}`, deterministic per seed in `[22, 36]`, 25 items for seed 42): *ferrofluid rotary shaft seals* with long/quoted/linked posts and 12 **near-misses** (`910000000000002000`–`2011`) on neighbouring subjects (`ask-02` all, `ask-03` newest 20).
- **Shared first-name authors + second subject**: `Maya Chen` (`@mayachen_dev`, `910000000000003000`–`3003`, 4 posts on *brazed titanium bicycle frame lugs* incl. long/quoted/linked post) vs `Maya Patel` (`@mayapatel_ops`, `910000000000003100`–`3104`, 5 unrelated posts) + 2 posts on the same subject by `Łukasz Kowalski` (`910000000000003200`–`3201`, `ask-04`).
- **Follow-up subject set** (`910000000000004000`–`40{m-1}`, deterministic per seed in `[15, 20]`, 20 items for seed 42): *salt-glazed stoneware kiln reduction*, focal long/quoted/linked post `910000000000004002` (`ask-05` + follow-up turn).

## Planted Chat & Cross-Source Asks (W1, W2, P1, T1, T2)

- **Accented, decorated Portuguese-only group (W1)**: `120363055889900112@g.us` named `🌿 Café & Cerâmica — Oficina São Bento! 🏺`, asked for by half name `"Oficina Bento"` (`ask-w1-find`). Contains 4 older Portuguese messages (`wa-pt-old-0..3`) and 8 recent Portuguese messages in the last 3 days (`wa-pt-rec-00..07`) with mixed senders including owner `from_me: true` (`ask-w1-range`).
- **Two-language real spoken voice notes (W2)**: synthesized deterministically as 16 kHz PCM speech WAVs (`say` on macOS, `espeak-ng`/`espeak` on Linux) — English incoming `wa-dm-voice` (`vn-en-01.wav`, Zoë Laurent), long Portuguese incoming `wa-dm-voice-pt-long` (`vn-pt-long.wav`, Ana Sofía Herrera, ~28s with action item `formulário de seguro assinado`), and newer outgoing owner voice note `wa-dm-voice-self` (`vn-self-01.wav`, `from_me: true`) so `from_me: false` filtering is genuinely exercised (`ask-w2-audio`).
- **Cross-source arrangement change (P1)**: earlier Friday `10:30` arrangement with `Łukasz Kowalski` on WhatsApp (`wa-dm-arr-early`, `-3d`), superseded by later Gmail email (`gm-arr-later`, `-3h`) moving the acoustic baffle fitting to `16:15` (`ask-p1-arrangement`).
- **Two-year group with scattered subject, study links, and high-volume member (T1, T2)**: `120363077119988223@g.us` (`Kiln & Materials Guild`), spanning 730 days (`wa-guild-000..279`) with 240 messages from `José Álvarez` (`ask-t2-member`) and 18 scattered messages on *biochar kiln insulation bricks* with posted study URLs (`ask-t1-guild`).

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
| Voice transcripts | `wa-dm-voice`, `wa-dm-voice-pt-long`, `wa-dm-voice-self` (`whatsapp`), `tg-voice-1` (`telegram`) | `internal.sqlite`, audio MIME + transcript text chunk + spoken WAVs | Transcript preserved without re-transcription |
| Photo & scan OCR text | `photo-kayak`, `photo-receipt`, `photo-lab` (`dropbox`), `lf-scan-pdf` (`local.files`) | `chunks.media_path`, `media_sha256`, `media_judgments`, `file-extraction-jobs.sqlite` | OCR text, `media-cache` refs, and vectors preserved |
