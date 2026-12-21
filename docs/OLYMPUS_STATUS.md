# Olympus Live Status

*Last updated: 2026-12-21*

## Live Now

- **Engine host (Sparta):** `olympus-v2.service` on `127.0.0.1:18760` (`18 GB` SQLite WAL DB, `1,508,176` live items, `1,498,993` chunks, schema v14).
- **Concurrency:** 2-worker read-only SQLite WAL pool active (`readWorkerPoolSize: 2`); `/v1/health` holds at `0–1ms` (`16.6ms` probe), `read` at `17ms` p50 / `21ms` p95, `0` HTTP `5xx`, `0` watchdog trips, `~251 MB` engine RSS.
- **Watchdog & Telemetry (Sparta):**
  - `olympus-v2-watchdog.timer` (every 30s, `TimeoutStopSec=15s`): probes `/v1/health`, dumps forensics to `/home/zig/.local/share/olympus-v2/logs/watchdog.log` and restarts after 3 consecutive 10s failures.
  - `olympus-v2-probe.timer` (hourly): appends content-free metrics to `/home/zig/.local/share/olympus-v2/logs/health-history.jsonl`.
- **Sources (11 active, all healthy):** Roam, Reflect, Dropbox (`420k`), Gmail (`232k`), Google Drive (`2.3k`), Local Files (`384`), Telegram (`733k`), WhatsApp (`8.3k`), X (`3.3k`), Readwise (`4.4k`, daily sync), Apple Messages (`101k`).
- **Tunnels & Mac:** `olympus-delphi-tunnel.service` + `olympus-delphi-embed-tunnel.service` active (`qwen4-35b-a3b-text` for `sort` and `answer`; `Connection: close` eliminates loopback keep-alive resets); Xanthos `ai.olympusplugin.messages-sync` active (120s poll + 10-minute idle heartbeat to `/v1/ingest`); Antigravity MCP connects over SSH (`olympus mcp`) with `2.5s` `/v1/limits` fallback and live `registered_sources` tool schemas.

## Recently Landed (2026-12-21)

- **List & Search SQL latency (migration `0014`):** Added `idx_items_live_authored_dated` and `idx_items_media_authored_dated` partial indexes (eliminating `1.3–1.8s` full-table scans + temp B-tree sorts on `newest_authored` and `media_kind` queries), skipped redundant `read_list_cnt` scans when page 1 fits within `limit`, enforced `last_item_id IS NOT NULL` on multi-member chunks in `writeChunksForItem`, and deferred `chunk_effective_levels` hydration in `searchFts` (`read_fts`) to the top `limit + 1` winners while short-circuiting single-member `chunk_members` probes across FTS, `countSearchMatches`, and `vectors` (`10–16x` faster FTS on common terms).
- **MCP & OpenClaw registered source schemas:** Included `registered_sources` from the engine's live connector registry in `/v1/limits` and wired it into `createMcpServer`, `createToolTable`, and the OpenClaw plugin so MCP `tools/list` advertises real source IDs instead of `"no sources registered."`.
- **Apple Messages idle heartbeat:** Added a 10-minute empty-batch heartbeat (`last_heartbeat_at`) in `OlympusMessagesSync` so quiet overnight periods refresh `last_success_at` on Sparta while genuine LaunchAgent/FDA failures still age out honestly.

## Open Watch Items & Next Opportunities

- **Judge backlog:** `~364k` historical items remaining in `work_owed(stage='judge')`, draining steadily at `~7,459/hr` (~49h remaining).
- **Search tail latency follow-up:** Verify post-migration `0014` `/v1/verbs/list` and `/v1/verbs/search` p50/p95 in `diagnostics.jsonl` and `health-history.jsonl`; if `read_vec_blk_page` or `delphi-rerank` remains the main search tail, profile next.
- **Graceful stop timing:** The Dec 20 13:03 `systemctl stop` hit `TimeoutStopSec=15s` before `SIGKILL`; watch next clean restart to see if graceful shutdown completes within `15s`.
- **Reviewer demo freeze:** `olympus-demo` remains frozen during ChatGPT directory review (do not touch without owner approval).
