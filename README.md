![Olympus: a towering mountain crowned by a celestial palace, surrounded by cyborg gods, AI agents, and lobster adventurers](https://raw.githubusercontent.com/jamiezigelbaum/Olympus/main/assets/olympus-banner.png)

# Olympus 2.0

**Your machine, your memory. Keep your private things private.**

Olympus 2.0 is a local-first memory engine and OpenClaw/MCP plugin that keeps your email, files, notes, and messages on your own computer and enforces per-item privacy gates across every AI app you connect. Runs on macOS (13+) and Linux (Ubuntu 24.04 LTS and Omarchy). Free and open source under the MIT License.

[![version](https://img.shields.io/badge/version-2.0.4-534AB7)](CHANGELOG.md) [![license](https://img.shields.io/badge/license-MIT-0F6E56)](LICENSE) [![openclaw](https://img.shields.io/badge/OpenClaw-2026.12.5%2B-378ADD)](openclaw.plugin.json) [![runtime](https://img.shields.io/badge/runtime-Bun%201.4.5%20%2B%20TypeScript-B45309)](https://bun.sh)

[Quickstart](docs/QUICKSTART.md) · [Upgrade from 1.x](docs/UPGRADE_V1_TO_V2.md) · [How Privacy Works](#privacy-and-security-model) · [Supported Sources](#supported-sources) · [AI Surfaces](#ai-surfaces-and-tools) · [CLI Reference](#command-reference) · [Changelog](CHANGELOG.md)

---

## What Olympus 2.0 does

Frontier AI models are capable, but handing them raw access to every mailbox, chat, and document puts your whole life in third-party clouds. Olympus runs a local engine on your own computer that indexes your chosen sources into a single SQLite store and gates what each AI app can list, search, read, or synthesize.

Your items, search index, and encrypted credential store (`credentials.enc`) live on your computer. Data leaves your computer only to:
- **AI apps you explicitly connect**, subject to your per-item privacy tiers and approval gate;
- **Optional secure model providers you configure** in `models.yaml` (local models on your computer, [Tinfoil](https://tinfoil.sh) sealed hardware checked by Olympus on each connection, or [Venice](https://venice.ai) under Venice's own terms);
- **The source services you sign into directly** (for example Google, Dropbox, X, Readwise, Evernote, Telegram, or WhatsApp).

Olympus is made by Jamie Zigelbaum and published by his company, Open Coordination Unlimited, Inc. It's free, open-source software under the MIT licence. There's no business model: no paid tier, no ads, and no selling data. You pay only for the model services you choose, like your AI app, Tinfoil, or Venice.

---

## Privacy and security model

### Three per-item privacy tiers

Every email, file, note, and message is judged individually on its own content as **Internal**, **Confidential**, or **Secret**, unless an explicit owner rule applies (`item` > narrowest folder/chat > `account` > `source` > automatic judge). **Automatic labels can be wrong** — you can inspect and change any item, chat, folder, person, or source rule in the dashboard or CLI.

- **Internal:** Eligible for connected AI apps to list, search, read, and answer from with citations.
- **Confidential:** Protected by your disclosure gate (**Send it** by default, or **Ask me first**).
  - In **Send it** (default), direct owner chats may receive Confidential items when you ask, marked `"Confidential, sent at your request"` and capped at 10 distinct items per turn on raw reads. Background jobs, group chats, and untrusted callers cannot read Confidential content.
  - In **Ask me first**, non-secure AI apps see only a withheld notice (`"Confidential, needs your approval"`) until you explicitly approve (via OpenClaw inline approval or the local dashboard approval page) or query through a verified secure-model agent.
  - Every Confidential disclosure is recorded in a local audit log (`audit.jsonl`) viewable under **Privacy → Activity**.
- **Secret:** Passwords, API keys, private keys, and recovery codes. Once Olympus recognizes a Secret (via the local deterministic secret screen or an owner Secret rule), its body is cleared (`NULL`), zero chunks/FTS/vectors are stored, and it is never sent or answered from. Olympus keeps only a minimal tombstone/location record with screened metadata so future syncs do not re-index it. **Recognition can miss** secrets that do not match known patterns.

### Defense-in-depth walls

- **No-network local extraction sandbox (`@olympus/extract`):** Document, PDF, and media extraction runs inside an OS-enforced no-network child sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux) with read access limited to the single input file, minimal OS runtime libraries, and an isolated scratch directory.
- **Passkey-protected local dashboard (`@olympus/dashboard`):** Loopback-only (`127.0.0.1:41900` by default), protected by WebAuthn passkeys (`@simplewebauthn/server`, requiring user verification) with an optional scrypt passphrase fallback, CSRF header checks, `HttpOnly`/`SameSite=Lax` cookies, and fresh-touch verification for sensitive actions (such as lowering privacy rules).
- **Encrypted credentials & exclusive data-folder lock (`@olympus/lifecycle`):** Source tokens and surface bearer keys are stored in AES-256-GCM `credentials.enc` backed by the OS keyring (macOS Keychain, Linux Secret Service, systemd encrypted credentials, or `0600` key file), under a kernel-enforced `flock(2)` single-writer hold.
- **OS account isolation honesty:** An unsandboxed local shell running under the same OS user account as Olympus can read local files on disk. `olympus doctor` checks for shared agent harness directories (`~/.openclaw`, `~/.claude`, `~/.codex`) and flags when OS-account isolation is recommended.
- **Relay & OAuth transparency:** The optional remote relay (`https://mcp.olympusplugin.ai`) is built not to store or log questions, answers, or tokens; like any HTTPS service, it handles them in transit. Google OAuth connects directly with Google (`oauth2.googleapis.com`). Dropbox OAuth uses the publisher return page at `https://auth.olympusplugin.ai/oauth/callback/` while the PKCE verifier stays on your computer. Update checks run only when invoked (`olympus update` or dashboard **Check for updates**); there is no background telemetry.

---

## Quickstart

Full setup instructions live in [docs/QUICKSTART.md](docs/QUICKSTART.md) (or visit [olympusplugin.ai/install](https://olympusplugin.ai/install/)). Upgrading from Olympus 1.x? Follow [docs/UPGRADE_V1_TO_V2.md](docs/UPGRADE_V1_TO_V2.md).

### One-line install (macOS Apple silicon / Linux x86_64)

```bash
# macOS (Apple silicon, macOS 13+):
curl -fsSL https://olympusplugin.ai/install.sh | sh

# Linux (Omarchy / Ubuntu 24.04 LTS, x86_64):
curl -fsSL https://olympusplugin.ai/install-linux.sh | sh
```

### From source

```bash
# 1. Install dependencies (Bun 1.4.5+) and build the OpenClaw plugin bundle
bun install --frozen-lockfile
(cd v2 && bun install --frozen-lockfile)
bun run build:plugin

# 2. Initialize data directory, OS service, and CLI bearer token
#    (Add --no-start to initialize without installing a LaunchAgent/systemd unit)
./bin/olympus setup

# 3. Verify engine, sandbox, and ingestion health
./bin/olympus doctor --ingestion
```

Open `http://localhost:41900` to register your dashboard passkey and connect sources.

---

## Supported sources

| Source | Connector | Notes |
|---|---|---|
| **Gmail** | `v2/connectors/gmail` | Direct Google OAuth; per-label `full` / `names_only` / `skip` sync modes (`SPAM` & `TRASH` skipped by default) |
| **Google Drive** | `v2/connectors/gdrive` | Direct Google OAuth; folder hierarchy & Docs/PDF/file extraction |
| **Dropbox** | `v2/connectors/dropbox` | OAuth 2 + PKCE; drill-down folder sync-mode picker |
| **Local files** | `v2/connectors/local-files` | Local directories with junk-file filtering & sandboxed extraction |
| **Archive imports** | `v2/connectors/archive-imports` | Local imports for mbox, WhatsApp, Telegram, Reflect, Roam, Evernote `.enex`, ChatGPT, and Claude exports |
| **X bookmarks** | `v2/connectors/x` | OAuth 2 + PKCE bookmark folders and posts |
| **Telegram** | `v2/connectors/telegram` | Local read-only capture helper |
| **WhatsApp** | `v2/connectors/whatsapp` | Local Go bridge (`tools/whatsapp-bridge/`, built from source). **Risk note:** uses an unofficial linked-device client (`whatsmeow`); WhatsApp's terms do not allow third-party clients and accounts may be restricted or banned. |
| **Readwise** | `v2/connectors/readwise` | API key sign-in for books & highlights |
| **Evernote** | `v2/connectors/evernote` | Official Evernote MCP OAuth 2.1 + PKCE + DCR for notebooks, notes, and attachments (`full` / `names_only` / `skip` notebook modes) |
| **Apple Messages** | `v2/connectors/apple-messages` | macOS local Messages + Contacts reader (requires Full Disk Access & Contacts permission once) |

User-authored connectors are also supported via the declarative connector kit ([v2/docs/USER_CONNECTOR_KIT.md](v2/docs/USER_CONNECTOR_KIT.md)).

---

## AI surfaces and tools

Every surface (`OpenClaw`, `MCP stdio`, `Relay Bridge`, and `CLI`) is a thin `/v1` loopback HTTP client that never touches the SQLite database directly.

- **`olympus_list`** — Browse metadata, recent items, conversations, folders, attachments, or exact grouped counts.
- **`olympus_read`** — Read exact verbatim text without a model (by `item_ids`, citation `span`, `last_n`, or cursor), with optional direct-to-owner delivery on OpenClaw.
- **`olympus_search`** — Keyword, phrase, filename, and semantic vector search with structured filters and Confidential withheld notices.
- **`olympus_answer`** — Synthesize a cited answer across matching items using your configured secure model (`models.yaml`) with explicit coverage-gap reporting.
- **`olympus_manage`** — Owner-only management (`status`, `doctor`, `setup`, `privacy`, `people`, `models`, `undo`).
- **`olympus_export`** — Export an item's original binary file (PDF, image, `.eml`, attachment) into a safe relative path inside an agent workspace (OpenClaw surface).

### OpenClaw plugin (`>=2026.12.5`)

Root manifest [openclaw.plugin.json](openclaw.plugin.json) + bundled entrypoint `dist/index.js` + [skills/olympus/SKILL.md](skills/olympus/SKILL.md). Build a publishable package tarball with:

```bash
bun run release:artifact
```

---

## Command reference

```bash
olympus setup [--system] [--dashboard-url <url>] [--no-start] [--data-dir <dir>] [--port <n>]  # Alias: olympus init
olympus engine                                               # Run Olympus 2.0 engine daemon
olympus mcp [--token-file <path>]                            # Run local stdio MCP server
olympus relay                                                # Run optional remote MCP relay bridge
olympus migrate-v1 --root <v1> --data-dir <v2> --work-dir <tmp> --backup-dir <bak> [--verify-only]
olympus sign-in <source>                                     # Start source sign-in flow
olympus status [--json]                                      # Source status & Needs-you list
olympus doctor [--ingestion] [--fix] [--json]                # Health & ingestion completeness audit
olympus list / read / search / answer / export               # Memory verbs from the terminal
olympus folder-mode <folder> <full|names_only|skip|inherit>  # Adjust folder/label sync mode
olympus prune [--dry-run] [--junk-only|--skipped-folders-only]
olympus backup --out <path>                                  # AES-256-GCM encrypted backup
olympus export-all --out <path>                              # Export all non-Secret data
olympus delete --source <id> | --all                         # Delete source or all stored data
olympus token <list|create|revoke>                           # Manage per-agent/per-surface tokens
olympus credentials rekey --backend <key-file|keyring|systemd-cred>  # Migrate credentials.enc key backend offline
olympus update [--now]                                       # Check or run configured updater
olympus tunnel <ssh-host> [--local-port <n>]                 # Print SSH dashboard tunnel plan
```

---

## Repository layout & verification

- `v2/packages/` — `memory-core`, `olympus`, `models`, `extract`, `lifecycle`, `dashboard`, `relay-bridge`
- `v2/connectors/` — 11 built-in source connectors
- `v2/tools/migrate-v1/` — Strictly read-only 1.x → 2.0 migrator
- `connect-relay/` — Remote MCP relay server (pinned `/openai/mcp` ChatGPT reviewer path + `/mcp`)
- `tools/whatsapp-bridge/` — Receive-only Go WhatsApp linked-device helper (source-only)

Run the full verification checks locally (Bun `1.4.5`):

```bash
bun run typecheck
bun run build:plugin
bun run test:connect-relay
bun run test:exchange
(cd v2 && bun run format:check && bun run typecheck && bun run check:boundaries && bun run test:bun)
```

---

## License

MIT License — Copyright (c) 2026 Open Coordination Unlimited, Inc. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
