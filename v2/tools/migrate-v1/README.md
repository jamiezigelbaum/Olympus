# `@olympus/migrate-v1`

Strictly read-only v1 archive reader (`src/read/index.ts` exports one factory, `createV1Reader(deps)`).

## Bounded memory (Rule 8: five permitted sizes)

While streaming a v1 archive through `snapshot.pages()` (people pages followed by item batches) or `snapshot.batches()`, the reader holds only these five sizes and nothing else:

1. **One page of one v1 table** (`V1_READ_PAGE_SIZE`, `src/read/v1-sql.ts`): keyset-paged via `ORDER BY rowid ASC LIMIT ?` or `ORDER BY <key> ASC LIMIT ?`.
2. **One batch being built**: closed when item count reaches `batchSize` (capped by `limits.PUSH_BATCH_MAX_ITEMS`) or when accumulated UTF-8 payload bytes exceed `V1_BATCH_MAX_BYTES` (`src/read/v1-sql.ts`), whichever comes first.
3. **One item whole**: its text, chunks, vectors, and media rows. An item larger than `V1_BATCH_MAX_BYTES` is yielded whole in a batch by itself.
4. **Owner configuration, whole (closed list below)**.
5. **Numbers**: counts only in `V1ReadReport` (no item or rule ID lists).

### Closed list of owner configuration held whole

Anything not on this list is paged under `V1_READ_PAGE_SIZE` or queried per-page/per-item as a SQL fact:

1. **Accounts and frozen roots**: resolved v1 root paths, staging directory handle, and per-source account metadata.
2. **Sources**: discovered `V1TierSet` store/sidecar paths for the ten v1 sources (`V1_SOURCE_TABLE`).
3. **The six v1 settings files**: `tier-rules.json`, `privacy.json`, `chat-floors.json`, `mail-source-scopes.json`, `file-source-scopes.json`, `sources/ingestion-exclusions.json` (each copy validated whole against its closed shape before reading any entry).
4. **Owner rules**: rules parsed from the settings files plus per-item manual choices from `tier_overrides`.
5. **Names of X bookmark folders**: `x_reconcile_completed_folders` (also queried directly by SQL winner lookup per folder).

Everything else — items, chunks, embeddings, media judgments, people tables (`people_persons`, `people_identities`, `people_contact_cards`, `people_corrections`), extraction jobs/artifacts, and sidecar verdict/ledger/location rows — is streamed in bounded pages or queried as single-row SQL facts scoped to the current page's keys and account.
