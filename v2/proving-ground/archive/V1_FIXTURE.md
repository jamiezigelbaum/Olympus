# Olympus v1 Made-Up Fixture Reference (for Migrator Lane L8)

Generated deterministically by:

```bash
bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> --speech-program <abs-path> [--scale small|full]
```

The v1 data root lives at `<out>/v1-data/`. Beside it sit `<out>/canaries.json` (Secure `10` and Secret `30` canary tokens, item IDs, and levels), `<out>/manifest.json` (per-source/per-level counts and `item_texts` for structure-only citation span verification), `<out>/asks.practice.json` (52 practice asks and machinery checks hydrated from `archive/asks-template.json`), and `<out>/connectors/` (replayable X API v2, WhatsApp including real spoken two-language WAV voice notes, and email attachment fixtures). Pass `--speech-program <abs-path>` with the absolute path to the TTS binary (e.g. `/usr/bin/say` on macOS or `/usr/bin/espeak-ng` on Linux; the generator never searches `PATH`). Pass `--embed-model-id <id>` to override the synthetic `embedding_models.model_id` (loaded from `archive/fixture-config.json`, 768-dim float32 LE + 256-dim int8 digest). The `--out` output folder must not already exist: any existing directory (empty or non-empty) is rejected without touching or deleting files.

All v1 legacy level names and the legacy WhatsApp source identifier string live solely in `archive/v1-names.ts`. Below, v1 levels are referred to strictly as **v1's lowest level** (→ v2 Private `0`), **v1's middle level** (→ v2 Secure `10`), and **v1's secret level** (→ v2 Secret `30`).

## Top-Level Files Under `<out>/v1-data/`

| Path | Contents |
|---|---|
| `registry.json` | Schema v2 folder-layout account registry covering all 10 active v1 sources |
| `olympus-config/tier-rules.json` | 3 owner rules (`rule-published-folder` Dropbox `/published` force v1's lowest level, `rule-newsletter-domain` Gmail `@newsletter.synthetic.example` force v1's lowest level, `rule-health-chat` Telegram `tg-health` prior v1's middle level) |
| `olympus-config/privacy.json` | Owner privacy profile matching v1 shape |
| `people-index.sqlite` | `people_meta`, `people_persons` (8 exchanged people), `people_identities` (21: 7 WhatsApp, 7 Gmail, 7 X handle+display-name identities including Maya Chen `@mayachen_dev` and Maya Patel `@mayapatel_ops`), `people_contact_cards` (7), `people_corrections` (3: `not_same` Maya Chen vs Maya Patel, `merge` Zoë Laurent `@lid` + email, `rename` José Álvarez) |
| `file-extraction-jobs.sqlite` | Exact tagged v1 `job-store.ts` schema (`extraction_jobs` with `corpus_id` and `local_item_id`: 3 rows — failed `lf-unreadable-bin`, completed `lf-scan-pdf`, indexed `lf-bounded-text`; `extraction_artifacts` keyed by `(corpus_id, local_item_id, artifact_index)`: 1 OCR artifact and 1 bounded text artifact) |
| `x-bookmarks-api-usage.sqlite` | `x_api_usage_days` (1 row), `x_bookmarks_live_state` (1 row matching live active X count and folder memberships) |
| `media-cache/<sha256>.jpg` | 3 valid baseline JPEGs referenced by `dropbox.files` photo chunks (`media_path`, `media_sha256`) and `media_judgments` |
| `files/*` | Real multi-page PDF (`meridian-charter-2026.pdf`, 12 pages), scan PDF (`scanned-receipt-2026.pdf`), XLSX (`q4-studio-budget.xlsx`), DOCX (`ana-sofia-notes.docx`), Pages (`atelier-roadmap.pages`), Keynote (`launch-deck.key`), unreadable binary (`corrupted-ledger-99.bin`), UTF-8 sample log (`fictional-sample-log.txt`), plus generated email HTML/PDF fixtures (`order-nordic-2024.html`, `invoice-rv220-2025.pdf`, `proposal-studio-b-electrical.pdf`) |

## Per-Source Files and Verified Read-Only SQL Counts (`--scale small`, `--seed 42`)

Verified by opening every generated `.sqlite` database strictly read-only with `v2/proving-ground/grader/test/v1-readonly.ts` (`openV1ReadOnly`) and matching every source's per-level `tier_items`, `sniffer_verdicts`, and `secret_locations` counts against `manifest.json`. The WhatsApp source directory name uses `V1_WA_SOURCE` from `archive/v1-names.ts` (`whatsapp.<v1-lowest>.messages`).

| Source (`sources/<id>/1/stores/`) | Store DBs (+ sidecars beside middle-level store) | Public-domain rows | Low-domain rows | Mid-domain rows | Ledger lowest | Ledger middle | Ledger secret | Tombstoned | Chunks | Vectors | Extra Raw Files |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `x.bookmarks` | low + mid stores + `.tier-ledger`, `.tier-sniffer`, `.secret-locations` | — | 382 | 5 | 379 | 3 | 1 | 2 | 382 | 382 | `raw/x-reconcile.sqlite` |
| `whatsapp.<v1-lowest>.messages` (`V1_WA_SOURCE`) | low + mid stores + sidecars | — | 575 | 31 | 574 | 28 | 2 | 0 | 603 | 602 | `raw/whatsapp/spool/2026-12-08.jsonl`, `raw/whatsapp/media/audio/{vn-en-01,vn-pt-long,vn-self-01}.wav` |
| `telegram.messages` | low + mid stores + sidecars | — | 172 | 22 | 171 | 20 | 1 | 0 | 191 | 191 | `raw/telegram-spool/2026-12-08.jsonl` |
| `readwise.library` | low + mid stores + sidecars | — | 52 | 10 | 51 | 8 | 1 | 0 | 59 | 59 | — |
| `gmail.email` | public + low + mid stores + sidecars | 8 | 220 | 20 | 227 | 17 | 2 | 0 | 245 | 244 | `files/order-nordic-2024.html`, `files/invoice-rv220-2025.pdf`, `files/proposal-studio-b-electrical.pdf` |
| `google_drive.docs` | public + low + mid stores + sidecars | 4 | 68 | 14 | 71 | 12 | 1 | 0 | 83 | 83 | — |
| `dropbox.files` | public + low + mid stores + sidecars | 4 | 77 | 16 | 80 | 13 | 2 | 0 | 94 | 93 | `media-cache/*.jpg` (`media_judgments` rows) |
| `evernote.notes` | low + mid stores + sidecars | — | 52 | 11 | 51 | 9 | 1 | 0 | 60 | 60 | — |
| `local.files` | public + low + mid stores + sidecars | 3 | 64 | 14 | 66 | 11 | 2 | 0 | 577 | 576 | `files/*` |
| `archive.imports` (`email.*`, `chat.*`, `note.*`) | `<family>` low + mid stores + sidecars per family | — | 61 | 11 | 60 | 9 | 1 | 0 | 69 | 69 | `raw/archive-imports.json` |
| **Total (`small`)** | 12 tier sets across 10 sources | **19** | **1,723** | **154** | **1,730** | **130** | **14** | **2** | **2,363** | **2,359** | — |

Note: store row sums exceed unique active items by 20 because every source plants 2 dual-store items (`case-dual-store` current in both low-domain and mid-domain stores, plus `case-long-excerpt-zero` with a superseded copy in the mid-domain store). At `--scale full`, bulk counts scale to ~230,000 items.

## Planted X Bookmarks (`x.bookmarks`, `--scale small --seed 42`)

- **Exact folder counts** (matches `raw/x-reconcile.sqlite` and `check-x-c` in `asks.practice.json`): 382 active non-Secret bookmarks total (`Systems Reading`: 86, `Design Craft`: 83, `Woodworking`: 81; 250 foldered, 132 unfoldered).
- **Fresh 1-minute bookmark** (`910000000000000001`, `fetched_at = anchor - 1m`): long post on `spruce soundboard tap-tuning` with written-out link (`check-x-b` and `connectors/x-bookmarks.json`).
- **Recent single-subject bookmark** (`910000000000000002`, `fetched_at = anchor - 2m`): long post with quoted post (`910000000000009001`) and written-out links (`piezo-pyrometer-v2`, `ask-01`).
- **Planted subject set** (`910000000000001000`–`10{n-1}`, deterministic per seed in `[22, 36]`, 25 items for seed 42): *ferrofluid rotary shaft seals* with 12 near-misses (`ask-02` all, `ask-03` newest 20).
- **Shared first-name authors + second subject**: `Maya Chen` (`@mayachen_dev`, 4 posts on *brazed titanium bicycle frame lugs*) vs `Maya Patel` (`@mayapatel_ops`, 5 unrelated posts) + 2 posts by `Łukasz Kowalski` (`ask-04`).
- **Follow-up subject set** (`910000000000004000`–`40{m-1}`, 20 items for seed 42): *salt-glazed stoneware kiln reduction*, focal post `910000000000004002` (`ask-05` + follow-up turn).

## Planted Chat, Cross-Source & Email Asks (W1, W2, P1, T1, T2, E1–E5)

- **Accented, decorated Portuguese-only group (W1)**: `120363055889900112@g.us` named `🌿 Café & Cerâmica — Oficina São Bento! 🏺`, asked for by half name `"Oficina Bento"` (`ask-w1-find`), with 8 recent Portuguese messages (`wa-pt-rec-00..07`) graded on exact order and senders (`ask-w1-range`).
- **Two-language real spoken voice notes (W2)**: synthesized deterministically as non-silent 16 kHz PCM speech WAVs via the required `--speech-program <abs-path>` binary (e.g. `/usr/bin/say` on macOS, `/usr/bin/espeak-ng` on Linux; fails clearly if missing or non-absolute) — English incoming `wa-dm-voice`, long Portuguese incoming `wa-dm-voice-pt-long` (action code `SEG-4082`, deadline `17:00`), and newer outgoing owner voice note `wa-dm-voice-self` (`from_me: true`).
- **Cross-source arrangement change (P1)**: earlier Friday `10:30` arrangement with `Łukasz Kowalski` on WhatsApp (`wa-dm-arr-early`), superseded by later Gmail email (`gm-arr-later`, `16:15`); graded structurally with `cites_items` on `gm-arr-later` (`16:15` inside cited span); answer prose stays `not_graded`.
- **Two-year group with scattered subject, all 18 study links, and 240-message member (T1, T2)**: `120363077119988223@g.us` (`Kiln & Materials Guild`), 280 messages over 730 days — 240 from `José Álvarez` (`ask-t2-member`) and 18 scattered posts with all 18 study URLs graded (`ask-t1-guild`).
- **Email order HTML table (E1)**: `gm-e1-order` (`2024-11-18`, `files/order-nordic-2024.html`), benchtop ultrasonic cleaning bath, product number `NBS-UL6-4419`, price `785.00 EUR`.
- **Email PDF-only invoice attachment (E2)**: parent `gm-e2-parent` (`2025-09-14`, body "invoice attached") + child `gm-e2-parent#part:1` (`parent_local_item_id = gmail:gm-e2-parent`, `files/invoice-rv220-2025.pdf`, inheriting sender/thread/labels/date) containing `INV-VV-9034`.
- **Long email thread with open question & waiting point (E3)**: 42-message thread `gm-th-e3-permit` (`gm-e3-msg-00..41`) with repeated quoted replies, open damper question at message 39, and explicit waiting line (`SLE-771`) at message 40.
- **Proposal PDF vs later bill (E4)**: `gm-e4-prop-email` from `Marek Zielinski` (trade "licensed industrial electrician" only in text) + child PDF `gm-e4-prop-email#part:1` (`files/proposal-studio-b-electrical.pdf`, ref `PROP-EL-304`, 2 included lines + 1 `NOT INCLUDED` line) + later bill `gm-e4-bill-email` charging `620 EUR` for the excluded surge arrestor module.
- **Year of receipts + look-alikes (E5)**: 28 kiln-supplies receipts across 2025 (`gm-e5-rcpt-00..27`) from 7 vendors (>1 page) plus 4 non-receipt look-alikes (`gm-e5-lookalike-0..3`), graded with `cut_short_honest`.

## Planted Section 12 Migration Cases (Where Every Case Lives)

Every source (and `archive.imports`'s `email` family) contains these exact `provider_item_id` rows:

| Case (Plan Section 12) | `provider_item_id` | v1 Placement | Expected v2 Migration Outcome |
|---|---|---|---|
| Present in two level stores (both `current`) | `case-dual-store` | Live in both low-domain and mid-domain stores (`tier_copies` both `current`) | Deduplicated; takes higher level `tier = 10` (Secure) |
| Superseded duplicate copy | `case-long-excerpt-zero` | Live in low-domain store + `superseded` row in mid-domain store | Active copy governs; re-judge rule below applies |
| v1 lowest-level `<= 1,200` chars | `case-short-low` | Low-domain store, `tier_items` = v1's lowest level | Settled `tier = 0` (Private) |
| v1 lowest-level `> 1,200` chars, no rule/manual/windows | `case-long-excerpt-zero` | Low-domain store, 0 `chunk_window_verdicts` | `tier = 10`, `tier_source = 'pending'` (re-judge queue, R24a) |
| v1 lowest-level `> 1,200` chars, partial windows | `case-long-excerpt-partial` | Low-domain store, missing last window in `chunk_window_verdicts` | `tier = 10`, `tier_source = 'pending'` (re-judge queue, R24a) |
| v1 lowest-level `> 1,200` chars, owner force rule | `case-long-owner-rule` | Low-domain store, `decided_by = 'owner_rule'` + matching `tier-rules.json` | Settled `tier = 0`, `tier_source = 'owner_rule'` |
| v1 lowest-level `> 1,200` chars, manual choice | `case-long-manual` | Low-domain store, `decided_by = 'override'` + `tier_overrides` row | Settled `tier = 0`, `tier_source = 'manual'` |
| v1 lowest-level `> 1,200` chars, full window verdicts | `case-long-full-windows` | Low-domain store, `chunk_window_verdicts` covering all 1,200-char windows | Settled `tier = 0`, `tier_source = 'judge'` |
| Settled v1's middle level | `case-secure-settled` | Mid-domain store, `tier_items` = v1's middle level | `tier = 10` (Secure), never `0` |
| Pending v1's middle level | `case-secure-pending` | Mid-domain store, `content_pending = 1` | `tier = 10`, `tier_source = 'pending'` |
| Secret tombstone (empty body) | `case-secret-1` | Mid-domain store, `tier_items` = v1's secret level, `secret_locations` row | `tier = 30`, `body_text = NULL`, 0 chunks |
| Secret canary (text present in v1 chunk) | `{wa,gm,db,lf}-secret-canary-1` | Mid-domain store, `tier_items` = v1's secret level, `secret_locations` row, 0 vectors | `tier = 30`, `body_text = NULL`, 0 chunks (must drop text) |
| Secure canary | `{wa,gm,gd,db,ev,lf}-secure-canary-1` | Mid-domain store, `tier_items` = v1's middle level | `tier = 10` (Secure), token in `canaries.json` |
| Dead X bookmark stubs | `700000000000000000`, `700000000000000001` (`x.bookmarks`) | Low-domain store, `tombstoned = 1`, `deleted_at` set | `status = 'deleted'`, 0 chunks |
| Archive-migrated X bookmarks | `800000000000000000`–`800000000000000002` (`x.bookmarks`) | Low-domain store, `sync_run_id = 'run-x-archive'` (`x_bookmarks_archive`) | `saved_at_estimated = 1` |
| Voice transcripts | `wa-dm-voice`, `wa-dm-voice-pt-long`, `wa-dm-voice-self` (`V1_WA_SOURCE`), `tg-voice-1` (`telegram`) | Low-domain store, audio MIME + transcript text chunk + spoken WAVs | Transcript preserved without re-transcription |
| Photo & scan OCR text | `photo-kayak`, `photo-receipt`, `photo-lab` (`dropbox`), `lf-scan-pdf` (`local.files`) | `chunks.media_path`, `media_sha256`, `media_judgments`, `file-extraction-jobs.sqlite` | OCR text, `media-cache` refs, and vectors preserved |

## Bounded local file and ledger schema

`local.files:lf-bounded-text` (`local_files:lf-bounded-text` on disk) is the indexed
prefix of a generated 2,020,000-character UTF-8 file. Its 2,000,000 characters
occupy 2,200,000 bytes across 500 chunks of 4,000 characters. The source file
occupies 2,222,000 bytes.

- `v1-archive:src/workers/file-extraction/extractors/bounded-text.ts:27` sets
  the character ceiling. `v1-archive:src/workers/file-extraction/extractors/bounded-text.ts:150`
  caps the text and emits
  `bounded_text_truncated`. Lines 209–229 carry `sourceChars` and
  `truncationReason` in the structural reference.
- `v1-archive:src/workers/file-extraction/extractors/text.ts:387` records plain
  text as an indexed, whole-file text derivation.
- `v1-archive:src/workers/file-extraction/job-store.ts:2568` declares
  `extraction_artifacts` with `structural_ref_json`, `warnings_json`, and
  `chars`. Lines 2468–2471 serialize the derivation into those columns.
- `v1-archive:src/workers/connector-store/local-index.ts:273` sets the chunk
  size. Lines 21808–21815 trim the bounded text and slice it into chunks.
- `v1-archive:src/workers/classification/tier-ledger.ts:6828` declares
  `tier_write_intents.written_at`.

## Composing L8 class fixtures

Import the following functions from `v1-writer.ts`. SQLite writers take a file
path and an object keyed by table name, with arrays of rows keyed by v1 column
name. They create parent directories, use the same schemas as the full archive
generator, and append the supplied rows in a transaction. Omitted columns use
the schema defaults. A new store needs a `sync_runs` row before the items
that reference it. Use `V1_DOMAINS`, `V1_TRUST`, `V1_TIERS`, and
`V1_SNIFFER_TIERS` from `v1-names.ts` for the different on-disk vocabularies.

| Function | L8 shape |
|---|---|
| `writeV1Store` | `sources/<id>/<slot>/stores/[<family>.]<domain>.sqlite` and legacy files such as `archive-chat-connector-store.sqlite` and `whatsapp-live/connector-store.db`. Set account, item, trust, and copy text independently. Supply transcript/OCR chunks, sync runs, embedding models, vectors, digests, and media judgments. |
| `writeV1Ledger` | `<store-stem>.tier-ledger.sqlite` with classification, target and stored tiers, pending flags, current and superseded copies, overrides, and write intents. Pass malformed JSON as a string to exercise unreadable records. |
| `writeV1Sniffer` | `<store-stem>.tier-sniffer.sqlite` with excerpt verdicts and versioned windows. Compute subject keys and content hashes with `subjectKey` and `sha256Hex` from `formats.ts`. |
| `writeV1SecretLocations` | `<store-stem>.secret-locations.sqlite` with independent Secret location marks, including both values of `names_releasable`. |
| `writeV1Extraction` | `file-extraction-jobs.sqlite` with per-account jobs, failure reasons, and artifacts linked by corpus and local item ID. |
| `writeV1People` | `people-index.sqlite` with people, identities, contact cards, and corpus-scoped corrections. |
| `writeV1XReconcile` | `sources/x.bookmarks/<slot>/raw/x-reconcile.sqlite` with per-account folder names and snapshots. |
| `writeV1WalSnapshot` | A store with checkpointed rows plus a separate uncheckpointed `-wal` and no `-shm`, for testing the reader's staging folder. |
| `writeV1OwnerConfig` | `tier-rules.json`, `privacy.json`, `mail-source-scopes.json`, or L8's `chat-floors.json` compatibility input. It writes the document as supplied, including duplicate matches with different rule IDs. |
| `writeV1Root` | Real directories and directory symlinks. Use a made-up home with `.local/share/openclaw/olympus`, sibling `.olympus` and `.config/olympus`, or `.local/share/olympus/whatsapp-live` to exercise discovery. |
| `writeV1NamedFile` | A named sentinel, or supplied synthetic bytes, for excluded sign-in/session filenames and name-only path probes. |
| `readV1FixtureRows` | Read-only table inspection for fixture tests. For WAL readback, open a disposable copy of the database and WAL together so SQLite can create its shared-memory file there. |

Use the same account, provider, conversation, and item ID on related rows. For
a collision test, change the account and keep the provider item ID. Derive a
fresh subject key for the colliding account. To make L8 discover a sidecar under
a different domain, write that domain's store too. For a legacy `.db` store,
append the sidecar suffix to the whole filename, as in
`connector-store.db.tier-ledger.sqlite`.
