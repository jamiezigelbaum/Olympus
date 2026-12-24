# Olympus Photos Sync (`ai.olympusplugin.photos-sync`)

Dedicated, read-only macOS Swift PhotoKit helper app for continuous Apple Photos ingestion into Olympus 2.0 (both local Mac engines and remote engines over HTTPS/Tailscale).

## Security Design

- **Isolated Photos permission:** Only `Olympus Photos Sync.app` (signed with Hardened Runtime by Open Coordination Unlimited, Inc., Team ID `ND2P3ZTQRD`) receives macOS Photos read-only access (`NSPhotoLibraryUsageDescription`) — never `olympus`, `bun`, `python3`, Terminal, or any AI agent.
- **Strictly read-only:** Uses Apple's native `PHPhotoLibrary` / `PHAsset` / `PHImageManager` APIs with `.readOnly` authorization. Never modifies the Photos library.
- **iCloud Photos friendly:** Fetches compact JPEG thumbnails (`<= 768px`) via `PHImageManager` even when "Optimize Mac Storage" is enabled.
- **Zero-secret LaunchAgent:** Stores the scoped `apple-photos` ingest token in the user's macOS login Keychain (`ai.olympusplugin.photos-sync`). The LaunchAgent plist contains zero tokens.
- **Transport safety:** Refuses plaintext HTTP for any non-loopback host (`https://` required for remote engines).

## Build & Sign

```bash
cd tools/apple-photos-sync
./scripts/build-app.sh
```

## Usage

```bash
# Install LaunchAgent + save token in macOS Keychain (stdin avoids shell history)
printf '%s' "$INGEST_TOKEN" | \
  "/Applications/Olympus Photos Sync.app/Contents/MacOS/OlympusPhotosSync" install \
  --url https://your-olympus-host \
  --account-id <account-id> \
  --token-stdin \
  --open-settings

# Test with 5 photos first
"/Applications/Olympus Photos Sync.app/Contents/MacOS/OlympusPhotosSync" sync --limit 5

# Check status
"/Applications/Olympus Photos Sync.app/Contents/MacOS/OlympusPhotosSync" status
```
