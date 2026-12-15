# Olympus Messages Sync (`ai.olympusplugin.messages-sync`)

Dedicated, read-only macOS Swift helper app for continuous Apple Messages (`~/Library/Messages/chat.db`) ingestion into Olympus 2.0 (both local Mac engines and remote engines over HTTPS/Tailscale).

## Security Design

- **Isolated Full Disk Access:** Only `Olympus Messages Sync.app` (signed with Hardened Runtime by Open Coordination Unlimited, Inc., Team ID `ND2P3ZTQRD`) receives macOS Full Disk Access — never `olympus`, `bun`, `python3`, Terminal, or any AI agent.
- **Strictly read-only:** Opens `~/Library/Messages/chat.db` and macOS Contacts (`AddressBook-v22.abcddb`) with `SQLITE_OPEN_READONLY | SQLITE_OPEN_URI` (`?mode=ro`) and a 5-second busy timeout. Never modifies Apple databases.
- **Zero-secret LaunchAgent:** Stores the scoped `apple-messages` ingest token in the user's macOS login Keychain (`ai.olympusplugin.messages-sync`). The `~/Library/LaunchAgents/ai.olympusplugin.messages-sync.plist` contains zero tokens or credentials.
- **Transport safety:** Refuses plaintext HTTP to any non-loopback host (`https://` required for remote engines; `http://127.0.0.1` / `http://localhost` permitted locally).
- **Zero idle memory:** Runs as a periodic `launchd` job (`StartInterval: 120`, `LowPriorityIO: true`) guarded by a non-blocking `flock` lock file, pushing only incremental rows (`ROWID > last_rowid`) and exiting immediately.

## Build & Sign

```bash
cd tools/apple-messages-sync
swift test
./scripts/build-app.sh
```

By default `build-app.sh` signs with:
`Developer ID Application: Open Coordination Unlimited, Inc. (ND2P3ZTQRD)`

## Usage

```bash
# Install LaunchAgent + save token in macOS Keychain (stdin avoids shell history)
printf '%s' "$INGEST_TOKEN" | \
  "/Applications/Olympus Messages Sync.app/Contents/MacOS/OlympusMessagesSync" install \
  --url https://your-olympus-host \
  --account-id <account-id> \
  --token-stdin \
  --open-settings

# Check status (LaunchAgent, Full Disk Access, Keychain token, cursor)
"/Applications/Olympus Messages Sync.app/Contents/MacOS/OlympusMessagesSync" status

# Uninstall LaunchAgent and remove Keychain token
"/Applications/Olympus Messages Sync.app/Contents/MacOS/OlympusMessagesSync" uninstall
```
