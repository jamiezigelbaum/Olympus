# Olympus Check-In — Standing Doctrine

This file is the standing doctrine for recurring Olympus health and product check-ins.
The scheduled prompt only points here; durable rules live in repo files, not chat history.

---

## Read first, in this order

1. `docs/OLYMPUS_STATUS.md` — current live state on one screen (deployed commit, active risks, open items).
2. Product goals & standing rules: `README.md`, `AGENTS.md`, and `docs/V2_PLAN.md` (privacy judged per item, mechanical boundaries, latency/readiness promises).
3. Lessons learned: `docs/V2_LESSONS.md` — known failure classes from v1 and v2 so repeat regressions are spotted immediately.

---

## Live checks to run (read-only, bounded, content-free)

Always verify live state on the actual machines; never rely on memory or prose alone.
Never print or log private user content in check-in reports.

### 1. Sparta (engine host, `127.0.0.1:18760`)
- Service & timers: `systemctl --user is-active olympus-v2.service olympus-v2-watchdog.timer olympus-v2-probe.timer`
- Deployed commit vs `origin/main`: `git -C /home/zig/olympus-v2/Olympus log -n 1 --oneline`
- Recent hourly telemetry trend: last 24–72 entries of `/home/zig/.local/share/olympus-v2/logs/health-history.jsonl`
- Watchdog trips: `/home/zig/.local/share/olympus-v2/logs/watchdog.log` (if present)
- Engine errors & slow SQL (`>= 1000ms`): `/home/zig/.local/share/olympus-v2/logs/engine.err`
- Request latency & `5xx` errors since last check-in: `/home/zig/.local/share/olympus-v2/data/diagnostics.jsonl`
- Source health & ingestion completeness:
  - `OLYMPUS_PORT=18760 OLYMPUS_DATA_DIR=/home/zig/.local/share/olympus-v2/data /home/zig/olympus-v2/Olympus/bin/olympus status`
  - `OLYMPUS_PORT=18760 OLYMPUS_DATA_DIR=/home/zig/.local/share/olympus-v2/data /home/zig/olympus-v2/Olympus/bin/olympus doctor --ingestion` (or read-only SQL summary of `work_owed` / `work_failures` / `accounts`)

### 2. Delphi tunnels (via Sparta)
- `systemctl --user is-active olympus-delphi-tunnel.service olympus-delphi-embed-tunnel.service`
- Confirm zero `headers: connection reset` or `502` model errors in recent `engine.err` / `diagnostics.jsonl`.

### 3. Xanthos (this Mac)
- Apple Messages sync LaunchAgent: `launchctl list | grep ai.olympusplugin.messages-sync` and check Apple Messages `last_success_at` on Sparta.
- End-to-end MCP probe over SSH: verify `olympus mcp` `initialize`, `tools/list`, a fast `olympus_list` (`limit: 3`), and a real `olympus_search` all succeed cleanly within budget.

---

## Check-in report shape (plain language, one screen)

Default mode is **read-only audit + ranked recommendations**. Do **not** edit code, restart services, or push commits during a scheduled check-in unless Jamie replies with `"go"` (or explicitly authorizes fixes).

1. **Scorecard (Green / Yellow / Red):**
   - **Ingestion & Freshness** — are all active sources advancing, or did any source quietly stall? Is `extract` / `judge` / `embed` draining?
   - **Search & Latency** — MCP `tools/list`, `list`, `search`, `answer` p50/p95, and `/v1/health` under load.
   - **Reliability & Watchdog** — CPU, RSS, `Recv-Q`, watchdog trips, `5xx` / model errors, slow-SQL spikes (`>= 1s`).
   - **Cross-Machine Links** — Sparta ↔ Delphi tunnels and Xanthos Apple Messages sync.
2. **Repeat-pattern check against `docs/V2_LESSONS.md`:**
   - Call out explicitly if any issue resembles a known failure class (e.g., main-thread blocking, silent account stall, unindexed scan at 1.5M items, silent fallback).
3. **Top 1–3 recommended fixes or product improvements:**
   - Ranked by real impact on product goals and daily reliability.
   - Phrase each as a crisp yes/no or ready-to-execute action Jamie can approve with `"go"`.

---

## Closing the loop (when Jamie approves fixes)

- **Every incident becomes a gate, a test, or a probe:** land a CI regression test *and* (where relevant) extend the hourly Sparta probe or `olympus doctor` so the same failure class cannot silently return.
- **Keep `docs/OLYMPUS_STATUS.md` current in place:** rewrite the live snapshot rather than appending dated walls of text.
- **Promote durable lessons only:** add an entry to `docs/V2_LESSONS.md` only when a root cause reveals a reusable architectural rule.
- **Git hygiene:** commit straight to `main` after full local CI passes (`typecheck`, `build:plugin`, `test:connect-relay`, `test:exchange`, `v2` `format:check` / `typecheck` / `check:boundaries` / `test:bun`), stage only your own files, human author only (no AI `Co-authored-by`).
