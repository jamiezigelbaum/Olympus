# Olympus Live Status

*Last updated: 2026-12-24*

## Live Now

- **Engine host (Sparta):** `olympus-v2.service` on `127.0.0.1:18760` (`Olympus 2.0.3`, deployed `ae42912d6`, `1,509,870` live non-Secret items, schema v14, reconciler v6).
- **Concurrency & Health:** 2-worker read-only SQLite WAL pool active (`readWorkerPoolSize: 2`); `/v1/health` holds at `0ms` p95 (`16ms` probe), `/v1/limits` `15ms` p50, `/v1/verbs/read` `15ms` p50, `0` HTTP `5xx` in the last 24h, `0` watchdog restarts, graceful `systemctl restart` completes in `~1.2s` (well under `TimeoutStopSec=15s`).
- **Watchdog & Telemetry (Sparta):**
  - `olympus-v2-watchdog.timer` (every 30s, `TimeoutStopSec=15s`): probes `/v1/health`, dumps forensics to `/home/zig/.local/share/olympus-v2/logs/watchdog.log` and restarts after 3 consecutive 10s failures.
  - `olympus-v2-probe.timer` (hourly): appends content-free metrics to `/home/zig/.local/share/olympus-v2/logs/health-history.jsonl`.
- **Sources (11 active, all healthy):** Roam (`1,234`), Reflect (`1,436`), Dropbox (`420k`), Gmail (`233k`), Google Drive (`2.3k`), Local Files (`384`), Telegram (`734k`), WhatsApp (`8.8k`), X (`3.3k`), Readwise (`4.4k`, daily sync), Apple Messages (`101k`). `olympus doctor --ingestion` reports `balanced=true`, `0` silent skips, `0` unexplained skipped items with originals, and `5` permanent `original_missing` parks.
- **Tunnels & Mac:** `olympus-delphi-tunnel.service` + `olympus-delphi-embed-tunnel.service` active (`qwen4-35b-a3b-text` for `sort`/`answer`/`see`, `local-qwen3-reranker-0-6b` for `rerank`, `local-whisper-large-v3-turbo` for `transcribe`); Xanthos `ai.olympusplugin.messages-sync` active (`exit 0`, `last_ok_age_min < 3m`); Antigravity MCP connects over SSH (`olympus mcp`) cleanly.

## Recently Landed & Deployed (2026-12-24)

- **Deployed `v2.0.3` + Tinfoil SDK v2.1.0 + stop-race fixes (`497bc6d7` → `ae42912d6`)** to Sparta (`1.2s` graceful stop, `0` SIGKILLs).
- **Eliminated 1.5M-row SQL scans (`c54e55549`):**
  - `write_delete_descendants`: `CROSS JOIN` from `item_sub` eliminates `1.0–50.2s` writer-lock `idx_items_source` scans (`<0.2ms`).
  - `top_level_only` (`+i.parent_item_id IS NULL`): prevents `idx_items_parent_fk` + temp B-tree hijacking `newest_authored` lists (`2,182ms → <50ms`).
  - `readCoverageStats` (`read_cov_pe`/`pj`/`un`/`pt`): bound to dedicated partial indexes (`9.16s → 12.8ms`, removing ~9s of overhead from `/v1/verbs/answer`).
  - `searchFts` (`read_fts_top`): exact two-stage BM25 pre-ranking with strict tie/filter fallback to full scan (`13.9s → 358ms` on common terms like `"email"`).
- **Judge & ingestion audit hardening (`c54e55549`, `ae42912d6`):**
  - `readJudgeReply` evaluates effective Secure level (`ownRecord && secureKind !== 'none'`) before category normalization while preserving P19a fail-closed for Private verdicts; `prompt.ts` adds explicit enum guidance.
  - `getIngestionAudit` recognizes `encrypted_pdf` and `migrated_unextracted` as explained skip reasons (`skipped_with_original` `372 → 0`); reconciler v6 unparked all `42` `judge/model_bad_output` + `4` `embed/stalled` items (`parked` `51 → 5`).

## Open Watch Items & Next Opportunities

- **Judge backlog:** `~18.8k` historical items remaining in `work_owed(stage='judge')`, draining steadily at `~32/min` (~10h remaining); watch whether any re-queued Gmail items re-park after the `prompt.ts` + `readJudgeReply` hardening.
- **Search latency tail (`cnt_srch_all` + `delphi/rerank`):** With `read_fts_top` now at `~358ms` on common terms, the remaining search latency comes from `cnt_srch_all` facet aggregation on high-frequency terms (`15.3s` on `"email"` matching `80k+` items) and `delphi/rerank` (`~3.3s` for 50 docs).
- **Reviewer demo freeze:** `olympus-demo` remains frozen during ChatGPT directory review (do not touch without owner approval).
