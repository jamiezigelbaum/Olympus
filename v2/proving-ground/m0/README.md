# Olympus 2.0 — Milestone 0 Proving-Ground Harness

Self-contained data tests for Milestone 0 (`1a`, `1b`, `2a`, `2b`, `4`, `7`, `8`, `11`), the v1 layout map (`V1_DATA_LAYOUT.md`), the rsync filter (`copy-filter.rsync`), and the draft 2.0 `AGENTS.md` (`AGENTS.v2.draft.md`).

Runs on **Linux x86-64** and **macOS arm64**. Reads v1 SQLite stores strictly read-only (`PRAGMA query_only = ON`, with `?mode=ro&immutable=1` fallback on read-only snapshots) and never imports or runs v1 store code.

## Setup (Before No-Network Runs)

Install M0 test dependencies once while online (builds `better-sqlite3`, `sqlite-vec`, and `@kreuzberg/node` for the host OS/arch):

```bash
cd v2/proving-ground/m0
npm install --no-audit --no-fund
```

## Single Entry Point

```bash
# Self-test the Rule-2 output validator (verifies rejection of freeform strings, >40-char strings, undeclared keys)
./run.sh validate-self-test

# Generate small made-up v1 data shaped like Sparta's stores (for laptop proving)
./run.sh generate /tmp/m0-synth /tmp/m0-out

# Run a single test (writes and strictly validates <out-dir>/<test>.json)
./run.sh <1a|1b|2a|2b|4|7|8|11> <data-dir> <out-dir>

# Run all data tests
./run.sh all <data-dir> <out-dir>

# Re-validate any result file before copying off the proving ground
./run.sh validate <test-id> <out-dir>/<test-id>.json
```

## Proving-Ground Isolation (Rules 1–3)

Run data tests on Jamie's snapshot as OS user `proving` with no network:

```bash
systemd-run --wait --pipe --uid=proving -p PrivateNetwork=yes \
  /path/to/Olympus/v2/proving-ground/m0/run.sh 4 /home/proving/data/snap /home/proving/results
```

Only schema-validated `<out-dir>/<test>.json` files leave the proving ground. Full diagnostic logs stay in `<out-dir>/logs/<test>.log`.

## Optional Environment Knobs (Scale / Backends)

No pass-mark threshold from the decision guides exists anywhere in test code (Rule 10). The knobs below only configure workload scale or optional local model/DB paths:

- `M0_SEED` — deterministic PRNG seed (default `20261208`)
- `M0_OLYMPUS_CONFIG_DIR` — override directory holding `tier-rules.json` / `privacy.json` (default `<data-dir>/olympus-config`)
- `M0_1B_DURATION_SEC` — per-arm duration for Test 1b (default `7200` = 2 hours)
- `M0_2A_QUERIES` — query count for Test 2a (default `200`)
- `M0_PG_URL` — optional Postgres 17 + `pgvector` connection URL for Tests 2a and 2b
- `M0_2B_ITEMS`, `M0_2B_CHUNKS`, `M0_2B_READER_HOLD_SEC` — Test 2b scale (defaults `230731`, `1380000`, `60`)
- `M0_RERANKER_GGUF`, `M0_LLAMA_SERVER_BIN`, `M0_7_SYNTHETIC` — Test 7 `Qwen3-Reranker-0.6B` model/server paths & made-up mode for `test-mac`
- `M0_11_ITEMS`, `M0_11_RAISE_COUNT`, `M0_11_READERS` — Test 11 scale (defaults `230000`, `50000`, `4`)
