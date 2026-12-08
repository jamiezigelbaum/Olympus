# Olympus 2.0 Agent Instructions

Olympus 2.0 is a local personal-memory engine (`v2/packages/`) with thin surfaces (OpenClaw, MCP, CLI, dashboard) and carried tools (`connect-relay/`, `tools/whatsapp-bridge/`, `scripts/telegram-telethon-reader.py`).

## Roles and Done

- **Three roles, never combined:** **Builder** writes code. **Grader** (proving-ground script + Codex diff audit) runs checks, grades asks, and writes milestone records. **Keeper** (Fable at milestones; Jamie for rulings) decides plan changes.
- **Done = a grader record**, never a builder summary or a pass on the synthetic archive alone.
- **Public repo:** never commit `.plan/`, `docs/V2_*`, or any real user data here. Plans, reviews, lessons, and milestone records live in `olympus-ops/docs/v2/`. Before every push, confirm no `.plan` or `docs/V2_*` path is staged.

## Names and Privacy

- **Privacy levels are integers:** `Private` (`0`), `Secure` (`10`), reserved (`20`), `Secret` (`30`).
- **Models:** **secure model** (local, owner server, Venice, Tinfoil, Phala) vs **private model** (ChatGPT, Claude, Grok, or any unidentified model). Olympus itself calls secure models only.
- **No old v1 names** under `v2/` outside `v2/tools/migrate-v1/`'s explicit numeric mapping table.
- **Per-item privacy:** only explicit owner rules decide a group; `ReadScope` is enforced in `memory-core/src/store/` SQL and constructed above level `0` only in `olympus/src/gate/`.

## Must-Hold vs Targets

- **Must-hold promises** are correctness invariants; any failure blocks a gate. Every new must-hold check is seen failing once on a deliberate 1-line break.
- **Targets** are soft measurements reported alongside stage timings in milestone records — never asserted in tests and never used as cut-offs that cancel or truncate progressing work. Fix misses by removing work from the shared path, never with per-question/per-source branches.

## Stop Rule (Four Exits)

Stop iterating and report a one-sentence pattern to Fable when:
1. Two fixes of the same kind fail to hold.
2. Any previously passing must-hold check or kept ask regresses.
3. *(Record flag)* A held-out ask fails where practice asks of the same kind pass.
4. A fix needs a new named limit (> 75 cap), a per-source/per-model/per-ask branch, a package ceiling breach, or a Tier 1 protected-file change.

## Protected Files and Change Routes

- **Tier 1** (ask files, grading prompt, privacy/`ReadScope`/canary must-hold tests): changed only by Fable or Jamie.
- **Tier 2** (`v2/scripts/check-boundaries.ts`, size rules, limits cap): builder may change with a decision note; line 1 of the milestone record flags it for Codex review.
- **Change routes:** *Design* (builder updates plan + <=5-line note in `olympus-ops/docs/v2/DECISIONS.md`); *Targets* (Fable at a milestone on measured data); *Rulings* (must-holds, privacy rule, scope/cuts, names: Jamie only).

## ChatGPT Directory Review (Until OpenAI's Result)

- **Relay deploys:** use `connect-relay/deploy/deploy.sh` from an exact `main` commit. Never set `RELAY_REVIEWER_CHECK=off` to bypass a failure; report the failing step.
- **Pinned listing:** never touch `connect-relay/server/directory/approved.ts` or `/openai/mcp`; new 2.0 work goes to `/mcp` and a separate 2.0 submission.
- **Reviewer demo engine (`olympus-demo` on `olympus-test`) stays frozen:** no updates, config/data edits, or restarts without Jamie's explicit approval.

## Git and Pre-Push Checks

- Commit straight to `main` (no PRs, never force-push). Stage only your own files — never `git add .` or `-A`.
- **Commits are authored by people only** (Jamie or human contributor): never commit as an AI and never add an AI `Co-authored-by` trailer.
- Before pushing to `main`, run and pass:
  1. `bun run typecheck:connect-relay && bun run test:connect-relay`
  2. `cd tools/whatsapp-bridge && go test -count=1 ./... && go build .`
  3. `bun v2/scripts/check-boundaries.ts` (once present)
  4. `bun scripts/credential-pattern-check.ts --base origin/main --head HEAD`
