# Olympus 2.0: Installation Guide for AI Agents

You are an AI agent installing or setting up **Olympus 2.0** for your operator.
Follow these steps in order, ask your operator before connecting any account or
changing privacy defaults, and never print or log secrets, tokens, or raw
private item content.

> **Upgrading an existing Olympus 1.x install?** Stop and follow
> [docs/UPGRADE_V1_TO_V2.md](docs/UPGRADE_V1_TO_V2.md) instead of fresh setup.
> Olympus 2.0 never modifies 1.x data files; `olympus migrate-v1` reads them
> strictly read-only after creating a full backup.

---

## Step 1: Check prerequisites

Verify the host platform and required tools:

- **Supported platforms:** macOS 13+ or Linux (`Ubuntu 24.04 LTS`, `Omarchy` / Arch Linux).
- **Bun runtime:** `1.4.5+` (`bun --version`).
- **OpenClaw (if installing as an OpenClaw plugin):** `>=2026.12.5`.
- **Linux extraction & sandbox tools** (required for Olympus 2.0's no-network Wall 1 extraction sandbox):
  - Ubuntu 24.04 LTS:
    ```bash
    sudo apt-get update && sudo apt-get install -y bubblewrap poppler-utils ffmpeg espeak-ng
    ```
  - Arch / Omarchy:
    ```bash
    sudo pacman -S --needed bubblewrap poppler ffmpeg espeak-ng
    ```

Ask your operator before running any `sudo` package install command.

---

## Step 2: Install Olympus 2.0.4

### Option A: One-line platform installer (recommended for macOS Apple silicon & Linux x86_64)

```bash
# macOS (Apple silicon, macOS 13+):
curl -fsSL https://olympusplugin.ai/install.sh | sh

# Linux (Omarchy / Ubuntu 24.04 LTS, x86_64):
curl -fsSL https://olympusplugin.ai/install-linux.sh | sh
```

The installer verifies checksums, bundles pinned Bun `1.4.5`, installs `~/.local/bin/olympus`, migrates Olympus 1.x automatically if found (leaving 1.x data untouched), and starts the background service.

### Option B: From a release tarball (`olympus-2.0.4.tgz`) or source checkout

1. Clone or unpack the `v2.0.4` release:
   ```bash
   git clone --branch v2.0.4 https://github.com/jamiezigelbaum/Olympus.git
   cd Olympus
   bun install --frozen-lockfile
   (cd v2 && bun install --frozen-lockfile)
   bun run build:plugin
   ```
2. Verify the CLI works:
   ```bash
   ./bin/olympus --version
   # Expected: olympus 2.0.4
   ```
   Optionally symlink `./bin/olympus` to `~/.local/bin/olympus`.

---

## Step 3: Initialize the engine and CLI access

Choose the right mode for your operator's host:

- **Desktop / managed service (default):**
  ```bash
  ./bin/olympus setup
  ```
  This renders the per-user LaunchAgent (macOS) or systemd user unit (Linux),
  creates the owner-only `0700` data directory (`~/Library/Application Support/Olympus2`
  on macOS, `~/.local/share/olympus2` on Linux), provisions the `0600` CLI bearer
  token (`tokens/cli.token`), starts the engine on `127.0.0.1:41900`, and verifies
  authenticated health.

- **Headless / always-on macOS (`LaunchDaemon`, nobody logged in):**
  ```bash
  ./bin/olympus credentials rekey --backend key-file
  ./bin/olympus setup --system [--dashboard-url https://<studio>.<tailnet>.ts.net]
  ```
  *(Note: Apple Messages TCC/Full Disk Access behaves differently outside a logged-in GUI session; run `olympus doctor` after starting.)*

- **Container / manual foreground daemon:**
  ```bash
  ./bin/olympus init --no-start
  ./bin/olympus engine
  ```
  *(On headless macOS without an unlocked Keychain, set `OLYMPUS_KEY_BACKEND=key-file`.)*

---

## Step 4: Verify health before connecting anything

Run:

```bash
./bin/olympus status
./bin/olympus doctor --ingestion
```

Confirm:
- `engine` is `[ok]` on `127.0.0.1:41900` (or configured `OLYMPUS_PORT`)
- `store` is `[ok]`
- `ingestion.extractors` is `[ok]` (sandbox check passed)
- Note any `[warn] os_shell_isolation` warning for your operator if agent harnesses share the same OS user account.
- `[warn] passkeys: No passkeys registered (unclaimed)` is expected until the operator opens the dashboard in Step 5.

---

## Step 5: Hand off to the operator for dashboard passkey & privacy choices

Tell your operator:

1. **Open the local dashboard** at `http://localhost:41900` (on a remote server,
   use `./bin/olympus tunnel <ssh-host>` to print the SSH tunnel command, or
   serve over Tailscale HTTPS with `OLYMPUS_DASHBOARD_BASE_URL`).
2. **Register a WebAuthn passkey** (or optional fallback passphrase) to claim
   and lock the dashboard.
3. **Review privacy defaults** under **Privacy**:
   - Every item is judged individually on its own content as **Internal**,
     **Confidential**, or **Secret** (automatic labels can be wrong).
   - Disclosure gate for **Confidential** items defaults to **Send it**
     (direct owner turns receive marked Confidential items up to 10 per turn;
     the operator can switch to **Ask me first** to approve each disclosure).
   - Once recognized as **Secret**, an item's content is removed and never
     indexed, sent, or answered from (recognition can miss patterns).
4. **Connect sources** under **Sources** (or via `./bin/olympus sign-in <source>`):
   Gmail, Google Drive, Dropbox, Local files, Archive imports, X bookmarks,
   Telegram, WhatsApp (note: unofficial linked-device client, built from Go
   source; ask the operator before enabling), Readwise, Evernote, or Apple
   Messages (macOS).

---

## Step 6: Connect your AI surface

- **OpenClaw (`>=2026.12.5`):**
  Install this package (`openclaw.plugin.json`, `dist/index.js`, `skills/olympus/SKILL.md`),
  register an OpenClaw surface token in Olympus, and configure `bearerToken`
  (and optionally `secureBearerToken` only for verified local/enclave-attested
  agents) using an OpenClaw `SecretRef`. The plugin exposes `olympus_list`,
  `olympus_read`, `olympus_search`, `olympus_answer`, `olympus_manage`, and
  `olympus_export`.
- **Claude Code / Codex / Hermes / local stdio MCP:**
  Register `./bin/olympus mcp` (alias: `./bin/olympus serve`) as a stdio MCP
  server:
  ```bash
  claude mcp add olympus -- /absolute/path/to/olympus mcp
  # or: codex mcp add olympus -- /absolute/path/to/olympus mcp
  ```
  For an agent running under a **separate OS user account** on the same machine,
  mint a revocable per-agent token as the engine owner (`olympus token create --label "ai-claude" --surface mcp --out /path/for/ai/olympus.token`)
  and launch MCP with `--token-file /path/for/ai/olympus.token` (or `OLYMPUS_TOKEN_FILE`).
- **Remote MCP apps (ChatGPT, Claude, Grok, Cursor):**
  Start the optional outbound relay bridge (`./bin/olympus relay`), which dials
  `https://mcp.olympusplugin.ai` over WebSocket without opening inbound ports.

---

## Rules for agents using Olympus 2.0

- Never read Olympus's SQLite database or `credentials.enc` directly; always go
  through the `/v1` tools or `olympus` CLI.
- Never attempt to approve a Confidential disclosure on the operator's behalf
  or claim plain chat text counts as approval.
- Report coverage gaps, withheld Confidential notices, and engine-down errors
  verbatim to the operator.
