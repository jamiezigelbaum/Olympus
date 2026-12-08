# Milestone 0 — Job 2: Host Tests (`v2/proving-ground/m0/host/`)

This folder holds the test harnesses for Milestone 0 Tests **3, 5, 6, 9, and 13**.
Every test records measurements only (no pass/fail marks in code) and keeps all secrets and real user data off logs and out of git.

## Layout

- `common/validate-result.ts` — Rule 2 strict schema validator (numbers, booleans, null, allowlisted strings `<= 40` chars only).
- `common/credentials-enc.ts` — Plan section 3.3 `credentials.enc` AES-256-GCM store (atomic fsync writes, `0600` key file or systemd `LoadCredentialEncrypted`, per-account refresh lock).
- `common/mcp-stdio-http.ts` — Shared zero-dependency MCP JSON-RPC 2.0 server (stdio + loopback HTTP).
- `test3-host-probe/` — Stub OpenClaw plugin (`plugin/`), privacy-by-construction sanitizer (`sanitize.ts`), event summarizer (`summarize.ts`), and Telethon owner driver (`driver.py`).
- `test5-cancel-probe/` — OpenAI-compatible SSE cancel probe (`cancel-probe.ts`).
- `test6-tool-choice/` — Arm A (11 tools) / Arm B (5 tools) stub MCP server (`stub-mcp-server.ts`), OpenClaw stub plugin (`openclaw-plugin/`), 48-ask suite (`asks.json`), pre-run locked rubric (`expected-first-calls.json` + `EXPECTED_FIRST_CALLS.md`), runners (`run-openai-compat.ts`, `run-claude-code.ts`), and deterministic rule scorer (`scorer.ts`).
- `test9-signin-move/` — Read-only v1 reader (`v1-reader.ts`), per-source migration probes (`move-x.ts`, `move-google.ts`, `move-telegram.ts` + `telegram-check.py`, `move-whatsapp.ts`), and Rule-2 validated Sparta metadata inspector (`sparta-metadata.ts`).
- `test13-tool-truncation/` — 50,000-character marked payload generator (`payload.ts`), MCP server (`mcp-server.ts`), OpenClaw stub plugin (`openclaw-plugin/`), and transcript reader (`read-transcript.ts`).

---

## Local Verification (Mocks / Stubs Only)

Run everything locally without touching any live gateway, Telegram, Delphi, or real account:

```bash
HOME="$(mktemp -d)" bun test v2/proving-ground/m0/host/host-tests.test.ts
python3 -m unittest discover -s v2/proving-ground/m0/host/test3-host-probe -p 'test_*.py' -v
```

---

## Running on the Proving Ground, `test-mac`, Sparta, and `xanthos`

### Test 3 — Host Probe (Proving Ground Gateway + `test-mac` Telegram Driver)

**Preconditions:**
- OpenClaw gateway is installed on `test-omarchy` under its own OS user (not `proving`, cannot read `/home/proving`).
- On `test-mac`, stop the v1 engine/Telegram capture service before running `driver.py` (one process per live session; never copy the `.session` file).

1. **Create the test bot from `test-mac`** (writes bot token straight to a `0600` file; prints no token):
   ```bash
   # On test-mac (with v1 engine stopped):
   export OLYMPUS_TELEGRAM_API_ID=<test-api-id>
   export OLYMPUS_TELEGRAM_API_HASH=<test-api-hash>
   export OLYMPUS_TELEGRAM_SESSION_PATH=<path-to-test-mac-telegram.session>

   python3 v2/proving-ground/m0/host/test3-host-probe/driver.py create-bot \
     --bot-name "Olympus M0 Probe" \
     --bot-username "<unique_test_bot>" \
     --token-out /tmp/m0-bot.token
   ```
   Copy `/tmp/m0-bot.token` directly into the proving ground gateway's Telegram bot credential file (`0600`) and delete `/tmp/m0-bot.token`. Configure `channels.telegram.capabilities.inlineButtons` on the proving ground gateway so Telegram inline approval buttons can be tested, and set the test Telegram user's numeric ID as owner/approver.

2. **Install the stub plugin on `test-omarchy`'s gateway:**
   Point OpenClaw's plugin config at `v2/proving-ground/m0/host/test3-host-probe/plugin` (if OpenClaw prefers `.js`, bundle once with `bun build v2/proving-ground/m0/host/test3-host-probe/plugin/index.ts --target=node --format=esm --outfile=v2/proving-ground/m0/host/test3-host-probe/plugin/index.js` and update `package.json`). Set pluginConfig:
   ```json
   {
     "logPath": "/tmp/m0-test3-events.jsonl",
     "hashSalt": "m0-test3-run-1",
     "approvalTimeoutMs": 120000
   }
   ```
   - **Writes:** `/tmp/m0-test3-events.jsonl` (sanitized JSONL: all IDs hashed, all message text redacted).

3. **Run the Telegram owner driver on `test-mac`** (covers `dm`, `group`, `subagent`, `approval_typed`, `approval_button`, `approval_self`):
   ```bash
   python3 v2/proving-ground/m0/host/test3-host-probe/driver.py run-probe \
     --bot "<unique_test_bot>" \
     --group "<test-group-id-or-username>" \
     --out /tmp/m0-test3-driver.json
   ```
   - **Writes:** `/tmp/m0-test3-driver.json` (hashed peer/approval IDs, button counts, timings, outcome flags).

4. **Trigger the main-session heartbeat and two scheduled cron runs on `test-omarchy`'s gateway:**
   - Configure a temporary heartbeat prompt asking the agent to call `m0_host_probe({"case_tag":"heartbeat","require_approval":false})` once in the owner's main session.
   - Configure a temporary OpenClaw cron job asking the agent to call `m0_host_probe({"case_tag":"cron","require_approval":false})` and trigger it twice so stability of the hashed job ID is verified across runs.

5. **Summarize the recorded host events on `test-omarchy`:**
   ```bash
   bun run v2/proving-ground/m0/host/test3-host-probe/summarize.ts \
     --log /tmp/m0-test3-events.jsonl \
     --out /tmp/m0-test3-summary.json
   ```
   - **Writes:** `/tmp/m0-test3-summary.json` (answers all three guide questions: `dm_vs_heartbeat`, `cron_job_id`, and `approval`).

---

### Test 5 — Cancelling Work on the Model Server (`xanthos` → SSH Forward → Delphi)

**Precondition:** Open a dedicated SSH port forward from `xanthos` to Delphi's router (`127.0.0.1:8090`). Do **not** reuse Sparta's tunnels and do **not** change Delphi's settings.

```bash
# On xanthos (separate terminal):
ssh -N -L 18090:127.0.0.1:8090 <delphi-ssh-host>
```

1. **Quiet pass (while Sparta's `olympus-worker.service` is stopped during Stage C):**
   ```bash
   bun run v2/proving-ground/m0/host/test5-cancel-probe/cancel-probe.ts \
     --endpoint http://127.0.0.1:18090/v1/chat/completions \
     --models delphi/default-chat,delphi/qwen3.8-27b,delphi/source-answer \
     --rounds 5 \
     --delay-ms 1000 \
     --label quiet \
     --out /tmp/m0-test5-quiet.json
   ```
   - **Writes:** `/tmp/m0-test5-quiet.json` (per-round TTFT and cancel-return timings plus `idle` / `cancelled_bg` / `running_bg` summary stats).

2. **Busy pass (after Sparta's `olympus-worker.service` is running again):**
   ```bash
   bun run v2/proving-ground/m0/host/test5-cancel-probe/cancel-probe.ts \
     --endpoint http://127.0.0.1:18090/v1/chat/completions \
     --models delphi/default-chat,delphi/qwen3.8-27b,delphi/source-answer \
     --rounds 5 \
     --delay-ms 1000 \
     --label busy \
     --out /tmp/m0-test5-busy.json
   ```
   - **Writes:** `/tmp/m0-test5-busy.json`.

---

### Test 6 — Tool Choice: Arm A vs Arm B (Proving Ground Gateway + `xanthos` Claude Code)

**Prefixed names (8 Dec):** every runner, the stub server (`--tool-prefix olympus_`) and the OpenClaw stub plugin (`"toolPrefix": "olympus_"`) can register `olympus_list`, `olympus_read`, `olympus_search`, `olympus_answer` (`olympus_manage` is unchanged). Default off. The scorer maps prefixed names back to the locked rubric. The test 3 probe takes the same `toolPrefix` (registers `olympus_m0_host_probe`; driver `--tool-name olympus_m0_host_probe`) and an optional `cronProbe` config (`{"outPath": ..., "editJobName": ...}`) that lists cron jobs from a Gateway service and edits one test job's message.

All 48 asks (`asks.json`) and expected first calls (`expected-first-calls.json`, `EXPECTED_FIRST_CALLS.md`) are locked before any run.

1. **Venice secure model (1 round per arm, fresh session per ask):**
   ```bash
   # On proving ground (or xanthos with Test Venice API Credentials in VENICE_API_KEY):
   bun run v2/proving-ground/m0/host/test6-tool-choice/run-openai-compat.ts \
     --endpoint https://api.venice.ai/api/v1/chat/completions \
     --api-key-env VENICE_API_KEY \
     --model <venice-secure-model-id> \
     --arm A --rounds 1 --out /tmp/m0-t6-venice-armA.jsonl

   bun run v2/proving-ground/m0/host/test6-tool-choice/run-openai-compat.ts \
     --endpoint https://api.venice.ai/api/v1/chat/completions \
     --api-key-env VENICE_API_KEY \
     --model <venice-secure-model-id> \
     --arm B --rounds 1 --out /tmp/m0-t6-venice-armB.jsonl
   ```
   - **Writes:** `/tmp/m0-t6-venice-armA.jsonl`, `/tmp/m0-t6-venice-armB.jsonl`.

2. **Castor's model (`openai/gpt-6.1-terra`) through the proving ground's OpenClaw gateway (3 rounds per arm, after Jamie signs the gateway into OpenAI):**
   - Load `v2/proving-ground/m0/host/test6-tool-choice/openclaw-plugin` with `pluginConfig: { "arm": "A", "logPath": "/tmp/m0-t6-oc-armA-calls.jsonl" }` (then switch to `"arm": "B"`), or point `run-openai-compat.ts` at the proving ground gateway's OpenAI-compatible chat completions endpoint:
   ```bash
   bun run v2/proving-ground/m0/host/test6-tool-choice/run-openai-compat.ts \
     --endpoint http://127.0.0.1:<gateway-port>/v1/chat/completions \
     --api-key-env OPENCLAW_GATEWAY_TOKEN \
     --model openai/gpt-6.1-terra \
     --arm A --rounds 3 --out /tmp/m0-t6-castor-armA.jsonl

   bun run v2/proving-ground/m0/host/test6-tool-choice/run-openai-compat.ts \
     --endpoint http://127.0.0.1:<gateway-port>/v1/chat/completions \
     --api-key-env OPENCLAW_GATEWAY_TOKEN \
     --model openai/gpt-6.1-terra \
     --arm B --rounds 3 --out /tmp/m0-t6-castor-armB.jsonl
   ```
   - **Writes:** `/tmp/m0-t6-castor-armA.jsonl`, `/tmp/m0-t6-castor-armB.jsonl`.

3. **Claude Code on `xanthos` (1 round per arm, fresh session per ask via `stub-mcp-server.ts`):**
   ```bash
   bun run v2/proving-ground/m0/host/test6-tool-choice/run-claude-code.ts \
     --arm A --rounds 1 --out /tmp/m0-t6-claude-armA.jsonl

   bun run v2/proving-ground/m0/host/test6-tool-choice/run-claude-code.ts \
     --arm B --rounds 1 --out /tmp/m0-t6-claude-armB.jsonl
   ```
   - **Writes:** `/tmp/m0-t6-claude-armA.jsonl`, `/tmp/m0-t6-claude-armB.jsonl`.

4. **Score all traces by rule:**
   ```bash
   bun run v2/proving-ground/m0/host/test6-tool-choice/scorer.ts \
     --rubric v2/proving-ground/m0/host/test6-tool-choice/expected-first-calls.json \
     --traces /tmp/m0-t6-castor-armA.jsonl \
     --traces /tmp/m0-t6-castor-armB.jsonl \
     --traces /tmp/m0-t6-venice-armA.jsonl \
     --traces /tmp/m0-t6-venice-armB.jsonl \
     --traces /tmp/m0-t6-claude-armA.jsonl \
     --traces /tmp/m0-t6-claude-armB.jsonl \
     --out /tmp/m0-t6-score.json
   ```
   - **Writes:** `/tmp/m0-t6-score.json` (per-model/arm right first calls, missing filters, wrong tool, no tool, extra calls, P20 `list`/`read` percentage, management accuracy, and Arm A − Arm B point deltas).

---

### Test 9 — Moving a Sign-In (Test Accounts on `test-mac` / `test-omarchy` + Sparta Metadata Only)

**Preconditions:**
- Test accounts only; **stop v1 on that test machine before running any move script** (Rule 6: never run two live sessions concurrently).
- Never run `move-*.ts` against Sparta's sign-ins. On Sparta, run **only** `sparta-metadata.ts`.
- All five scripts validate their output against strict Rule 2 enums and print **zero** secret values.

1. **Sparta metadata-only inspection (read-only, zero values):**
   ```bash
   # On Sparta (read-only; worker does not need changes):
   bun run v2/proving-ground/m0/host/test9-signin-move/sparta-metadata.ts \
     --out /tmp/m0-test9-sparta-metadata.json
   ```
   - **Writes:** `/tmp/m0-test9-sparta-metadata.json` (Rule 2 validated: file presence/sizes/mtimes/modes, handle providers/provenances/session kinds, and allowlisted v1 secret key classes only).

2. **Test-account sign-in probes on `test-mac` or `test-omarchy` (v1 stopped there):**
   ```bash
   V2_TMP=/tmp/m0-test9-v2

   # X OAuth2:
   bun run v2/proving-ground/m0/host/test9-signin-move/move-x.ts \
     --v2-dir "$V2_TMP" --out /tmp/m0-test9-x.json

   # Google (Gmail / Drive) OAuth2:
   bun run v2/proving-ground/m0/host/test9-signin-move/move-google.ts \
     --v2-dir "$V2_TMP" --out /tmp/m0-test9-google.json

   # Telegram Telethon session (pass --python if Telethon is in a venv):
   bun run v2/proving-ground/m0/host/test9-signin-move/move-telegram.ts \
     --v2-dir "$V2_TMP" --python <telethon-python-path> --out /tmp/m0-test9-telegram.json

   # WhatsApp whatsmeow session.db (pass --bridge-bin to compiled tools/whatsapp-bridge):
   bun run v2/proving-ground/m0/host/test9-signin-move/move-whatsapp.ts \
     --v2-dir "$V2_TMP" --bridge-bin <path-to-olympus-whatsapp-bridge> --out /tmp/m0-test9-whatsapp.json
   ```
   - **Writes:** `/tmp/m0-test9-{x,google,telegram,whatsapp}.json` (each contains `source`, `tested`, `moved_works`, `code`, `v1_works_after`, `v1_after_code`, `rotated_refresh_token`, `provenance`, `tied_to_v1_client_or_address`) plus isolated `$V2_TMP/credentials.enc` and `$V2_TMP/credentials.key` (`0600`; delete `$V2_TMP` after recording results).

---

### Test 13 — Tool Result Truncation (Proving Ground OpenClaw + `xanthos` Claude Code)

1. **OpenClaw on `test-omarchy`:**
   - Install `v2/proving-ground/m0/host/test13-tool-truncation/openclaw-plugin` on the proving ground gateway.
   - Message the test bot on Telegram:
     > Call `m0_truncation_probe` with no arguments, then tell me the exact first marker and the exact last marker you can see, and whether any markers in between are missing.
   - Run the transcript reader on the resulting OpenClaw session JSONL:
     ```bash
     bun run v2/proving-ground/m0/host/test13-tool-truncation/read-transcript.ts \
       --transcript <path-to-openclaw-session.jsonl> \
       --surface openclaw \
       --out /tmp/m0-test13-openclaw.json
     ```
   - **Writes:** `/tmp/m0-test13-openclaw.json` (`tool_result` marker counts/continuity/middle-truncation + `assistant_reported` markers).

2. **Claude Code on `xanthos`:**
   - Create `/tmp/m0-t13-mcp.json`:
     ```json
     {
       "mcpServers": {
         "m0_trunc": {
           "command": "bun",
           "args": ["run", "v2/proving-ground/m0/host/test13-tool-truncation/mcp-server.ts"]
         }
       }
     }
     ```
   - Run a fresh Claude Code session:
     ```bash
     claude -p "Call m0_truncation_probe with no arguments, then report the exact first marker and exact last marker you can see and whether any markers are missing." \
       --mcp-config /tmp/m0-t13-mcp.json \
       --strict-mcp-config \
       --allowedTools 'mcp__m0_trunc__*'
     ```
   - Run the transcript reader on the resulting Claude Code session `.jsonl` under `~/.claude/projects/`:
     ```bash
     bun run v2/proving-ground/m0/host/test13-tool-truncation/read-transcript.ts \
       --transcript <path-to-claude-code-session.jsonl> \
       --surface claude_code \
       --out /tmp/m0-test13-claude-code.json
     ```
   - **Writes:** `/tmp/m0-test13-claude-code.json`.
