#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_NAME="Olympus Photos Sync.app"
EXECUTABLE_NAME="OlympusPhotosSync"
BUNDLE_ID="ai.olympusplugin.photos-sync"
VERSION="${OLYMPUS_SYNC_VERSION:-2.0.4}"
BUILD_NUMBER="${OLYMPUS_SYNC_BUILD:-204}"

DEFAULT_IDENTITY="Developer ID Application: Open Coordination Unlimited, Inc. (ND2P3ZTQRD)"
SIGN_IDENTITY="${CODESIGN_IDENTITY:-${DEFAULT_IDENTITY}}"

OUT_DIR="${1:-${ROOT_DIR}/build}"
APP_DIR="${OUT_DIR}/${APP_NAME}"

echo "==> Building release binary (${ROOT_DIR})..."
cd "${ROOT_DIR}"
swift build -c release

BIN_PATH="$(swift build -c release --show-bin-path)/${EXECUTABLE_NAME}"
if [[ ! -x "${BIN_PATH}" ]]; then
  echo "ERROR: Expected built executable at ${BIN_PATH}" >&2
  exit 1
fi

echo "==> Assembling ${APP_DIR}..."
rm -rf "${APP_DIR}"
mkdir -p "${APP_DIR}/Contents/MacOS" "${APP_DIR}/Contents/Resources"
cp "${BIN_PATH}" "${APP_DIR}/Contents/MacOS/${EXECUTABLE_NAME}"
chmod 0755 "${APP_DIR}/Contents/MacOS/${EXECUTABLE_NAME}"

cat > "${APP_DIR}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Olympus Photos Sync</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Olympus Photos Sync</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUMBER}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSPhotoLibraryUsageDescription</key>
  <string>Olympus Photos Sync reads your Apple Photos metadata, albums, and thumbnails read-only to index them into your private Olympus engine.</string>
  <key>NSHumanReadableCopyright</key>
  <string>Copyright © Open Coordination Unlimited, Inc.</string>
</dict>
</plist>
EOF

if [[ "${SKIP_SIGNING:-0}" == "1" ]]; then
  echo "==> Skipping codesign (SKIP_SIGNING=1)."
  exit 0
fi

echo "==> Signing with corporate identity: ${SIGN_IDENTITY}"
codesign --force --options runtime --timestamp --entitlements "${SCRIPT_DIR}/entitlements.plist" --sign "${SIGN_IDENTITY}" "${APP_DIR}"

echo "==> Verifying signature..."
codesign --verify --deep --strict --verbose=2 "${APP_DIR}"
codesign -dv --verbose=4 "${APP_DIR}" 2>&1 | grep -E "Authority=|TeamIdentifier=|Identifier=|Runtime Version=" || true

echo "==> Built and signed: ${APP_DIR}"
