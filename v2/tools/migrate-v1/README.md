# `@olympus/migrate-v1`

Strictly read-only v1 archive reader (`src/read/index.ts` exports one factory, `createV1Reader(deps)`).

## Bounded memory (Rule 8: one item at a time, five permitted sizes)

The reader is a loop over items. While streaming a v1 archive through `snapshot.pages()` (people pages followed by item batches) or `snapshot.batches()`, the reader holds only these five sizes and nothing else:

1. **One page of one v1 table** (`V1_READ_PAGE_SIZE`, `src/read/v1-sql.ts`): the item cursor buffer holds the item's own columns only, keyset-paged via `ORDER BY rowid ASC LIMIT ?` or `ORDER BY <key> ASC LIMIT ?`.
2. **One batch being built**: closed when item count reaches `batchSize` (capped by `limits.PUSH_BATCH_MAX_ITEMS`) or when accumulated payload bytes exceed `V1_BATCH_MAX_BYTES` (`src/read/v1-sql.ts`), measured by walking the entire yielded item, settlement, and newly added conversation and folder values (every UTF-8 string and `Uint8Array`, whatever its field name).
3. **One item whole**: its chunks, current stored vector facts (model, provider, backend, dimension, epoch, explicit currentness, stored float count, and vector via strict `embedding_input_hash = content_hash` join with no caller compatibility list), media rows, SQL-reduced level answers, and file state are asked at that item's turn and let go once the item enters the batch. No map, set, or list keyed by an item exists outside the batch being built. An item larger than `V1_BATCH_MAX_BYTES` is yielded whole in a batch by itself.
4. **Owner configuration, whole (closed list below)**.
5. **Numbers**: counts only in `V1ReadReport` (no item or rule ID lists).

### Closed list of owner configuration held whole

Anything not on this list is streamed in bounded pages or queried per item as a single-row SQL fact:

1. **Accounts and frozen roots**: resolved v1 root paths, staging directory handle, and per-source account metadata.
2. **Sources**: discovered `V1TierSet` store/sidecar paths for the ten v1 sources (`V1_SOURCE_TABLE`).
3. **The seven v1 settings files**: `tier-rules.json`, `privacy.json`, `chat-floors.json`, `mail-source-scopes.json`, `file-source-scopes.json`, `sources/ingestion-exclusions.json`, `messaging-capture.whatsapp.json`. Every shape field carries an explicit role (`identity`, `selector`, `effect`, or `note`); every copy is checked whole before reading entries, and one function applies any entry through `SELECTOR_TABLE` and `EFFECT_TABLE` (verified at shape load).
4. **Owner rules**: rules resolved from the settings files plus per-item manual choices from `tier_overrides`.
5. **Names of X bookmark folders**: `x_reconcile_completed_folders` (queried directly by SQL winner lookup per folder).

Everything else — items, chunks, embeddings, media judgments, people tables (`people_persons`, `people_identities`, `people_contact_cards`, `people_corrections`), extraction jobs/artifacts, and sidecar verdict/ledger/location rows (`tier_items`, `tier_copies`, `tier_overrides`, `sniffer_verdicts`, `chunk_window_verdicts`, `tier_write_intents`, `secret_locations`) — is streamed per item or queried as one answer row per place from SQL (history aggregated in SQL, never expanded).
