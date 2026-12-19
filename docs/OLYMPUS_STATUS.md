# Olympus Live Status

*Last updated: 2026-12-19*

## Live Now

- **Engine host (Sparta):** `olympus-v2.service` running commit `7409a7de8` on `127.0.0.1:18760` (`18 GB` SQLite WAL DB, `1,507,363` live items, `1,497,851` chunks, schema v13).
- **Concurrency:** 2-worker read-only SQLite WAL pool active (`readWorkerPoolSize: 2`); heavy 1.5M-item counts (`~7.2s` in worker) keep `/v1/health` at `~1ms` median.
- **Watchdog & Telemetry (Sparta):**
  - `olympus-v2-watchdog.timer` (every 30s, `TimeoutStopSec=15s`): probes `/v1/health`, dumps forensics to `/home/zig/.local/share/olympus-v2/logs/watchdog.log` and restarts after 3 consecutive 10s failures.
  - `olympus-v2-probe.timer` (hourly): appends content-free metrics to `/home/zig/.local/share/olympus-v2/logs/health-history.jsonl`.
- **Sources (11 active, all healthy):** Roam, Reflect, Dropbox (`420k`), Gmail (`232k`), Google Drive (`2.3k`), Local Files (`384`), Telegram (`733k`), WhatsApp (`8.2k`), X (`3.3k`), Readwise (`4.4k`), Apple Messages (`101k`).
- **Tunnels & Mac:** `olympus-delphi-tunnel.service` + `olympus-delphi-embed-tunnel.service` active (loopback `server` calls use `Connection: close` to avoid stale keep-alive resets); Xanthos `ai.olympusplugin.messages-sync` active; Antigravity MCP connects over SSH (`olympus mcp`) with `2.5s` `/v1/limits` fallback to local `limits.yaml`.

## Recently Landed (2026-12-19)

- `f0e69e9d9` — Fixed `rearmWakeTimer(false)` infinite microtask livelock, added macrotask yields in queue loops, and short-circuited empty embed source scans.
- `919ccabed` — Resilient MCP `tools/list` fallback (`2.5s` budget), `rule_rec_rows` index + zero-rule short-circuits, `folder_sync_dirty` migration (`0013`) eliminating 10–17s startup scans, small-queue `work_owed` embed lookup, and 25k-rowid descending windows for `read_vec_filt_page`.
- `7409a7de8` — 2-worker WAL read-only SQLite pool offloading 12 heavy read ops + `Connection: close` on `server` provider loopback calls.

## Open Watch Items & Next Opportunities

- **Apple Messages sync staleness (Xanthos):** First hourly probe (`2026-12-19 12:51Z`) showed `apple-messages` `last_ok_age_min = 5580` (~3.9 days since last push from Xanthos `ai.olympusplugin.messages-sync`); worth checking on the first check-in.
- **Judge backlog:** ~664k historical items queued in `work_owed(stage='judge')` (track drain rate across hourly probes).
- **Mac local CLI shim (`/Users/zig/.local/bin/olympus`):** Currently targets localhost where no engine runs, which can confuse agents that fall back from MCP; consider documenting or removing/pointing cleanly if desired.
- **Slow-SQL tail:** Monitor `read_list_items`, `read_count`, and `read_fts` in `health-history.jsonl` now that they run off-thread; optimize any query that stays >5s for user-facing latency.
- **Reviewer demo freeze:** `olympus-demo` remains frozen during ChatGPT directory review (do not touch without owner approval).
