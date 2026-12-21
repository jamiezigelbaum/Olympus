# Olympus 2.0 Quickstart

This guide covers installing, running, and connecting **Olympus 2.0** from source or a release package on macOS (13+) or Linux (Ubuntu 24.04 LTS / Omarchy).

> **Upgrading from Olympus 1.x?** Read [docs/UPGRADE_V1_TO_V2.md](UPGRADE_V1_TO_V2.md) first. Your 1.x data directory is never modified by 2.0.

## 1. Prerequisites

- **Bun `1.4.5+`** (pinned in `.bun-version` / `v2/.bun-version`).
- **Linux extraction & sandbox tools** (required for Wall 1 no-network document/media extraction):
  - Ubuntu 24.04 LTS:
    ```bash
    sudo apt-get update
    sudo apt-get install -y bubblewrap poppler-utils ffmpeg espeak-ng
    ```
  - Arch / Omarchy:
    ```bash
    sudo pacman -S --needed bubblewrap poppler ffmpeg espeak-ng
    ```
- **Optional:** Go `1.26+` and a C compiler if you plan to build and pair the local WhatsApp bridge (`tools/whatsapp-bridge/`).

## 2. Install dependencies and build the OpenClaw plugin bundle

```bash
bun install --frozen-lockfile
(cd v2 && bun install --frozen-lockfile)
bun run build:plugin
```

Add `./bin` to your `PATH` (or invoke `./bin/olympus` directly).

## 3. Initialize and start the engine

### Option A: Managed OS service (`olympus setup`)

Installs a per-user LaunchAgent (macOS) or systemd user unit (Linux), provisions an owner-only CLI bearer token (`tokens/cli.token`, mode `0600`), starts the engine, and verifies authenticated health:

```bash
./bin/olympus setup
```

(`olympus init` is an alias for `olympus setup`. Pass `--dashboard-url https://<host>.<tailnet>.ts.net` to persist a Tailscale Serve HTTPS origin for phone/laptop WebAuthn passkeys and mobile approvals.)

### Option B: Headless / nobody-logged-in service (`--system`)

On macOS (e.g., an always-on Mac Studio with nobody logged in), switch `credentials.enc` to a `0600` key file while the engine is stopped and generate a `LaunchDaemon`:

```bash
./bin/olympus credentials rekey --backend key-file
./bin/olympus setup --system [--dashboard-url https://<studio>.<tailnet>.ts.net]
```

> Note: macOS TCC / Full Disk Access (such as Apple Messages `chat.db`) can behave differently outside a logged-in GUI session; run `olympus doctor` after starting.

### Option C: Manual / foreground start (containers, headless hosts, or dry runs)

Initialize the `0700` data directory and CLI bearer token without installing a LaunchAgent/systemd unit:

```bash
./bin/olympus init --no-start
./bin/olympus engine
```

> On headless macOS environments without an unlocked Keychain, pass `OLYMPUS_KEY_BACKEND=key-file` to use an owner-only `0600` key file inside the data directory.

Default paths and ports (overridable via `OLYMPUS_DATA_DIR` and `OLYMPUS_PORT`):
- **macOS data dir:** `~/Library/Application Support/Olympus2`
- **Linux data dir:** `~/.local/share/olympus2`
- **Loopback API & dashboard:** `http://127.0.0.1:41900` (open in browser via `http://localhost:41900` for WebAuthn passkeys)

## 4. Verify health

```bash
./bin/olympus status
./bin/olympus doctor
./bin/olympus doctor --ingestion
```

## 5. Protect your dashboard and connect sources

1. Open `http://localhost:41900` in your browser and register a **WebAuthn passkey** (or optional fallback passphrase).
2. Open **Sources** to connect Gmail, Google Drive, Dropbox, Local files, Archive imports, X bookmarks, Telegram, WhatsApp, Readwise, Evernote, or Apple Messages (macOS).
   - You can also start OAuth sign-in from the CLI: `./bin/olympus sign-in <source>`.
   - Folder-based sources (such as Dropbox, Google Drive, Gmail labels, and Local files) support per-folder sync modes (`full`, `names_only`, `skip`) in both the dashboard and `./bin/olympus folder-mode`.
3. Open **Privacy** to review automatic labels (**Internal**, **Confidential**, **Secret** — automatic labels can be wrong), choose your Confidential gate (**Send it** by default, or **Ask me first**), or add explicit owner rules.

## 6. Connect AI apps

### OpenClaw (`>=2026.12.5`)

Olympus ships a root [openclaw.plugin.json](../openclaw.plugin.json), bundled ESM entrypoint (`dist/index.js`), and skill ([skills/olympus/SKILL.md](../skills/olympus/SKILL.md)) exposing six tools: `olympus_list`, `olympus_read`, `olympus_search`, `olympus_answer`, `olympus_manage`, and `olympus_export`.

Register an OpenClaw surface token in Olympus, configure `bearerToken` (and optionally `secureBearerToken` for verified local/enclave-attested agents) in your OpenClaw plugin config, and point OpenClaw at this package or the release tarball built via `bun run release:artifact`.

### Stdio MCP (Claude Code, Codex, Hermes, or any local MCP client)

Run the local stdio MCP server:

```bash
./bin/olympus mcp
```

The engine creates the server's owner-only token (`tokens/mcp.token` in the data folder) the first time it starts, so the MCP client config needs only the command.

To connect an agent running under a **separate OS user account** on the same machine (with zero access to your home folder or database), mint a dedicated revocable token and pass it via `--token-file` (or `OLYMPUS_TOKEN_FILE` / `OLYMPUS_TOKEN`):

```bash
# As the engine owner:
./bin/olympus token create --label "ai-claude" --surface mcp --out /path/for/ai/olympus.token

# As the agent user (connects over 127.0.0.1:41900 without reading the owner's data folder):
./bin/olympus mcp --token-file /path/for/ai/olympus.token
```

You can also list, create, and revoke per-agent tokens in **Settings → Connected agents & tokens** or via `olympus token list` / `olympus token revoke <id>`. To use an engine on another machine, run it over SSH, for example `ssh <host> 'OLYMPUS_PORT=<port> OLYMPUS_DATA_DIR=<dir> /path/to/olympus/bin/olympus mcp'`.

### Remote MCP apps (ChatGPT, Claude, Grok, Cursor)

Run the optional relay bridge so your local engine dials `https://mcp.olympusplugin.ai` over an outbound WebSocket (no inbound ports required):

```bash
./bin/olympus relay
```

The relay is built not to store or log questions, answers, or tokens; like any HTTPS service, it handles them in transit.

## 7. Useful CLI commands

```bash
olympus status                             # Source health & Needs-you summary
olympus doctor [--ingestion] [--fix]       # Engine, store, sandbox & ingestion audit
olympus list [--source <id>] [--limit <n>] # Browse items, conversations, folders, or counts
olympus read <item_id...>                  # Read exact verbatim text without a model
olympus search <query> [--sort newest]     # Keyword + semantic search
olympus answer <question>                  # Cited answer using configured secure model
olympus folder-mode <folder> <full|names_only|skip|inherit>
olympus prune [--dry-run]                  # Remove junk files & skipped-folder items
olympus backup --out <path>                # Create AES-256-GCM encrypted backup
olympus export-all --out <path>            # Export all non-Secret data
olympus token <list|create|revoke>         # Manage per-agent/per-surface bearer tokens
olympus credentials rekey --backend <mode> # Migrate credentials.enc key backend offline
olympus update [--now]                     # Check for (or run) configured updates
```
