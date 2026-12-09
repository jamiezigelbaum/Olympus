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

Tests 1a, 2a, 2b and 8 rewrite their validated JSON (status `partial`) as each arm finishes, so a kill loses only the running arm. On test-omarchy, `m0-remote.sh` (kept here; installed at `/opt/m0/m0-remote.sh`) runs one test as `proving` with no network on a fresh snapshot: `sudo /opt/m0/m0-remote.sh <test> [synthetic-dir] [M0_KEY=value ...]`.

Only schema-validated `<out-dir>/<test>.json` files leave the proving ground. Full diagnostic logs stay in `<out-dir>/logs/<test>.log`.

## Optional Environment Knobs (Scale / Backends)

No pass-mark threshold from the decision guides exists anywhere in test code (Rule 10). The knobs below only configure workload scale or optional local model/DB paths:

- `M0_SEED` — deterministic PRNG seed (default `20261208`)
- `M0_OLYMPUS_CONFIG_DIR` — override directory holding `tier-rules.json` / `privacy.json` (default `<data-dir>/olympus-config`)
- `M0_1B_DURATION_SEC` — per-arm duration for Test 1b (default `7200` = 2 hours)
- `M0_2A_QUERIES` — query count for Test 2a (default `200`)
- `M0_2A_SCALES` (`1x`, `3x` or `1x,3x`, default both) and `M0_2A_ARMS` (`inproc` = engine_* and sqlite_vec, `pg`, or `all`) — which part of Test 2a runs; Postgres arms always run last. Before each arm Test 2a estimates its memory need and records `does_not_fit` with `needed_gb` instead of running it when it exceeds available RAM minus `M0_2A_MEM_MARGIN_GB` (default `1.5`); typed arrays are chunked below 2^31 elements (`M0_2A_CHUNK_ELEMS` only shrinks chunks, for proving)
- `M0_2AR_COUNT`, `M0_2AR_QUERIES`, `M0_2AR_READERS`, `M0_2AR_TRIALS`, `M0_2AR_ARMS` (`all` or a list of `inproc`, `sqlite`, `pg`) — Test `2a-readers` (defaults `1212007` made-up 768-d vectors, `200` queries, `4` reader threads, `10` freshness trials): whether one vector copy serves four Bun reader threads (shared buffer, mmap, sqlite-vec and Postgres connections) against four private copies, and how fast a reader sees an appended vector without reopening
- `M0_PG_URL` — optional Postgres 17 + `pgvector` connection URL for Tests 2a and 2b
- `M0_2B_ITEMS`, `M0_2B_NAMES_ONLY`, `M0_2B_CHUNKS`, `M0_2B_READER_HOLD_SEC` — Test 2b scale (defaults `1530000`, `533000` names-only items with no text or chunks, `1380000`, `60`)
- `M0_RERANKER_GGUF`, `M0_LLAMA_SERVER_BIN`, `M0_7_SYNTHETIC` — Test 7 `Qwen3-Reranker-0.6B` model/server paths & made-up mode for `test-mac`; `M0_7_CTX` (default `8192`), `M0_7_BATCH` (batch and micro-batch, default `4096`, so a whole piece fits one micro-batch) and `M0_7_CALL_TIMEOUT_SEC` (default `3600`; Bun's own 300 s fetch limit is off, since a CPU-only rerank of 100 real pieces takes longer)
- Test `1a-prep` — the same seeded sample as 1a, re-embedded under one-step variants of v1's preparation (device and threads, max input tokens, prompt prefix and metadata lines, image-only, text-only, vision tokens), each compared with the stored vector, plus whether v1's input hash matches the rebuilt text and whether the cached photo's bytes are the ones v1 embedded. `M0_1AP_PLANT=<variant>` on made-up data plants that variant's vectors as the stored ones and checks the test finds it
- Test `11-writers` — `M0_11_ITEMS`, `M0_11_RAISE_COUNT` (defaults `1530000`, `500000`), `M0_11W_WRITERS` (`20`), `M0_11W_BUSY_MS` (`5000`), `M0_11W_STAGGER_MS` (`20`): ordinary writes and one approval-decision write from other threads during the raise transaction, on both SQLite drivers; how long each waited and whether any failed
- Test `2b-kill9` — Test 2b's store (same `M0_2B_*` knobs) and `M0_2BK_ACKS` (`40`): after a kill -9 of a writer, a fresh process times process start, open (WAL replay), first list, first read, first search and vector load separately, on both SQLite drivers
- `M0_11_ITEMS`, `M0_11_RAISE_COUNT`, `M0_11_READERS` — Test 11 scale (defaults `230000`, `50000`, `4`)
