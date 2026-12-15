# Olympus Agent Instructions

Olympus 2.0 is a local-first memory engine and OpenClaw / MCP plugin. The v1.x
source tree is archived at tag
[`v1-archive`](https://github.com/jamiezigelbaum/Olympus/tree/v1-archive) and
branch `release/1.5.x`.

## Velocity ruling (owner, 2026-07-30) — no calendar scheduling for ready work

A ceremony, deploy, or cutover runs the MOMENT its preconditions are
receipt-verified. "Next quiet window", "tomorrow morning", and post-soak
slots are abolished as defaults. A wait is legitimate only when a named
precondition is genuinely unmet (an artifact unbuilt, a proof missing, a
human-gated step where the human's availability is ASKED, never assumed).
In-flight reviews do not gate ready work unless the owner says so —
findings become follow-ups, and the rollback path being warm is what
makes that safe. When you catch yourself scheduling instead of executing,
that is the tell: name the actual unmet precondition or go.

## Project Identity

- Build a world-class local-first memory engine and OpenClaw / MCP plugin.
- Use TypeScript and Bun (`1.4.5`, pinned in `.bun-version` and `v2/.bun-version`).
- Keep deterministic mechanics in `v2/packages/` and `v2/connectors/`; keep
  agent guidance and examples in `skills/olympus/SKILL.md` and `docs/`.
- Treat host deployments and OpenClaw gateway maintenance as integration
  dependencies. This repo owns the engine, connectors, surfaces, relay, and
  plugin experience.

## Start Here

| Task surface | Read |
|---|---|
| Product orientation & CLI | [README.md](README.md) and [docs/QUICKSTART.md](docs/QUICKSTART.md) |
| Agent-guided installation | [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md) |
| Upgrading from Olympus 1.x | [docs/UPGRADE_V1_TO_V2.md](docs/UPGRADE_V1_TO_V2.md) |
| Writing a user connector | [v2/docs/USER_CONNECTOR_KIT.md](v2/docs/USER_CONNECTOR_KIT.md) |
| Live OpenClaw/Castor/Argus changes | `~/Code/openclaw-ops/docs/OPENCLAW_CHANGE_PROTOCOL.md` (private ops repo wins on host specifics) before any live change |

## Privacy is judged per item (owner ruling, standing)

Every message, email, file, and note is judged on its own content as
**Internal** (`LEVEL_PRIVATE = 0`), **Confidential** (`LEVEL_SECURE = 10`), or
**Secret** (`LEVEL_SECRET = 30`). Only an explicit rule the user sets on
purpose (item, folder, chat, person, account, or source) decides a group of
items, resolved by specificity in the shared store write path. No connector,
deployment setting, work order, or agent ever makes that call for the user.

## Architecture & Mechanical Boundaries (`v2/`)

The Olympus 2.0 workspace lives under `v2/` and is governed by 11 mechanical
rules enforced by `v2/scripts/check-boundaries.ts`:

- **Single SQLite spine (`v2/packages/memory-core`):** One transactional write
  path (`store.upsertItem`), one FTS5 + packed binary / float32 vector index,
  and one derived work queue (`extract` → `screen` → `judge` → `embed`).
- **Strict package DAG:** `memory-core` imports no other workspace package;
  `olympus` imports side packages (`models`, `extract`, `lifecycle`,
  `dashboard`, `relay-bridge`) only via TypeScript interfaces except at the
  composition root (`v2/packages/olympus/src/engine/main.ts`).
- **Surfaces are `/v1` loopback HTTP clients only:** OpenClaw
  (`v2/packages/olympus/src/surfaces/openclaw/`), stdio MCP, CLI, dashboard,
  and relay-bridge never open SQLite or import `store`.
- **No-network local extraction (`v2/packages/extract`):** Document, PDF, and
  media extraction runs inside OS-enforced sandboxes (`sandbox-exec` on macOS,
  `bubblewrap` on Linux).
- **Thin connectors (`v2/connectors/`):** Connectors only authenticate,
  list/fetch, and yield normalized batches using `ctx.http` (never global
  `fetch()`). No source-specific logic downstream of connectors.
- **Named limits & declarative models:** All runtime limits live in
  `v2/packages/memory-core/src/limits.ts`; model definitions and routing live
  in `v2/packages/models/models.yaml`.
- **Keep `cd v2 && bun run check:boundaries` at 0 breaches.** Never weaken a
  boundary check or guard to make a change pass.

## Verification & CI

GitHub Actions runs five required jobs in parallel on every push to `main`
(`.github/workflows/ci.yml`):

1. `static checks` — human-only commit authorship, credential-pattern check,
   root/relay/exchange `typecheck`, `bun run build:plugin` (OpenClaw bundle +
   manifest/skill parity), and `bun run boundaries:check`.
2. `v2 format, typecheck, boundaries, and Bun tests` — Biome `format:check`,
   all 21 `tsconfig.json` typechecks, `check:boundaries`, and full `test:bun`
   suite on `ubuntu-24.04` with `bubblewrap`, `espeak-ng`, `poppler-utils`, and
   `ffmpeg`.
3. `relay tests` — `bun run test:connect-relay` (including
   `connect-relay/test/reviewer-path.test.ts`).
4. `exchange tests` — `bun run test:exchange`.
5. `Go bridge tests` — `go test -count=1 ./...` and `go build` in
   `tools/whatsapp-bridge`.

Run locally before pushing:

```bash
bun run typecheck
bun run build:plugin
bun run test:connect-relay
bun run test:exchange
(cd v2 && bun run format:check && bun run typecheck && bun run check:boundaries && bun run test:bun)
```

## ChatGPT directory review (until OpenAI's result)

- **The relay ships as normal.** Deploy it with
  `connect-relay/deploy/deploy.sh` from an exact `main` commit. The script
  checks the reviewer path on `mcp.olympusplugin.ai` before and after each
  deploy (`connect-relay/deploy/reviewer-check.ts`) and rolls the relay back
  on its own if the path changes. Never set `RELAY_REVIEWER_CHECK=off` for
  this host to get past a failure; report the failing step instead.
- **The relay can't change what reviewers see.** `/openai/mcp` serves the
  listing pinned in `connect-relay/server/directory/approved.ts`, and
  `connect-relay/test/reviewer-path.test.ts` fails CI on any drift. New tools
  and pages go to `/mcp`. Changing the pinned listing is a new submission
  that the owner decides on.
- **The reviewer demo engine stays frozen** (`olympus-demo` on the
  olympus-test host): no updates, config or data edits, or restarts. Releases
  skip it. Ask the owner before touching it.

## Git

- Commit straight to `main` after running checks (no force-push).
- Stage only your own files, never `git add .` or `-A`: a Mac checkout may
  hold another session's uncommitted edits.
- Commits are authored by people only (owner rule, standing). Commit as Jamie
  (or the human contributor); never as Claude, Codex, or Gemini and never with
  an AI `Co-authored-by` trailer. `static checks` rejects any pushed commit
  that breaks this.
