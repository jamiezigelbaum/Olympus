# Seventh-step source inspection

Reader code from `56b0e270f`, as merged into `lane/l8`. These checks are
separate from the tests that call `createV1Reader`. Locations are in `src/read/`.

## Settings fields

The two-table rule fails. The shapes in `v1-settings.ts` declare entry fields,
but two functions read them by name before or during application.

| Location | Original entry fields read outside a shape |
| --- | --- |
| `v1-settings.ts:394–413`, entry extraction | `source_id`, `selections`, `mail_scope`, `always_private_senders` |
| `v1-settings.ts:474–502`, folder and exclusion application | `key`, `state`, `sources`, `path_prefixes`, `folder_ids`, nested `id`, `mode` |
| `v1-settings.ts:507–540`, tier, privacy, and chat application | `match`, `id`, `source`, `strength`, `tier`, `source_id`, `kind`, `key`, `value`, `chat` and the synthetic mail `sender` |

This inventory concerns fields read from settings documents. Names such as
`id`, `source` and `kind` also occur on SQL records and reader output.

## Collections that outlive one item

| Location | Collections | Sixth-step size |
| --- | --- | --- |
| `v1-sql.ts:251–309`, `v1-sources.ts:143–278`, `v1-reader.ts:579–648` | Resolved, skipped, pinned and config roots, legacy WhatsApp paths, source directories and tier sets, source filter, file kinds, store/sidecar paths | 4, configuration |
| `v1-settings.ts:556–665`, `v1-aux.ts:94` | Discovered copies, bytes, validated settings documents, materialized owner and manual rules, scopes and exclusions | 4, configuration |
| `v1-sql.ts:418`, `v1-reader.ts:582–587`, `v1-settings.ts:595–596` | Removed-stage paths, staged-store paths and bytes, dedupe set, settings paths and copy/entry counts | Named stage receipts and configuration receipts, with size 5 counters |
| `v1-sidecars.ts:196,352–401,635–640`, `v1-aux.ts:318–405` | Open handle lists for each store family and sidecar, model metadata by model ID, scan source list, reusable lookup handles | 4, source and schema configuration |
| `v1-aux.ts:201–246`, `v1-sql.ts:549–578`, `v1-sidecars.ts:648–658` | People and keyset SQL pages, fresh keys and within-page dedupe | 1, SQL page. The fresh keys are additional item-key collections. |
| `v1-reader.ts:190–236,257–262` | Partial batch items, settlements, conversations and folders | 2, one batch |
| `v1-sidecars.ts:249–323,541–581` | Page-wide raw chunks, chunks by item, embeddings by chunk, media hashes and verdicts, store rows and copies by item, run ID and connector lookup | **Outside the five sizes.** Only one item's chunks, embeddings, media and copies qualify for size 3. |
| `v1-sidecars.ts:426–539,583–632` | Accounts and their item IDs, ledger and copy history, current domains, overrides, intents, Secret locations, subject keys, sniffer and window verdicts | **Outside the five sizes.** Page-keyed sidecar collections are materialized before the item loop. |
| `v1-reader.ts:285–356,469–480`, `v1-records.ts:246–332` | One item's verdict and level arrays, expanded Secret intents and moved level records | Size 3 for the item context. **Outside the five sizes** for accumulated history and for any history carried into the batch. |

Static tables (source, place, yield, file state, settings shapes, forbidden path
names and modes) are fixed schema. Schema column and configuration directory
reads are configuration. The report's per-place and per-state tallies are counts.
