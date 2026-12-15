#!/bin/sh
# Olympus 2.0 installer for macOS (Apple silicon).
#
#   curl -fsSL https://olympusplugin.ai/install.sh | sh
#
# This file is the template. scripts/publish-release-to-site.ts writes the
# release pins into the OLYMPUS_* / BUN_* / WHATSAPP_BRIDGE_* lines below and
# writes site/install.sh. The template itself refuses to run.
#
# What it does, for the user running it only (no administrator password,
# nothing written outside $HOME):
#   1. Checks the Mac: macOS 13 or later on Apple silicon.
#   2. Downloads the macOS arm64 bundle over HTTPS only (or uses --bundle PATH)
#      and verifies its SHA-256 and exact byte count before unpacking anything,
#      plus verifies the bundled Bun 1.4.5 runtime and WhatsApp bridge digests.
#   3. Installs into ~/Library/Application Support/Olympus2:
#        runtime/bun                   pinned Bun 1.4.5
#        bin/olympus-whatsapp-bridge   prebuilt WhatsApp bridge
#        app/                          Olympus 2.0
#        app.previous/                 previous 2.0 version on upgrade
#      and adds ~/.local/bin/olympus (plus a marked PATH line in ~/.zprofile or
#      ~/.bash_profile when needed; OLYMPUS_NO_MODIFY_PATH=1 skips PATH edits).
#   4. If an Olympus 1.x installation is found, stops and unloads it, migrates
#      1.x data with parity verification, and copies OAuth sign-ins by default
#      (OLYMPUS_NO_COPY_SIGN_INS=1 skips sign-in copy). 1.x data is kept intact.
#   5. Registers the per-user LaunchAgent (ai.olympusplugin.engine), starts
#      Olympus, and verifies `olympus status` returns ok. If an upgrade fails
#      to start, restores the previous version and verifies it comes back ok.
#
# Uninstall: curl -fsSL https://olympusplugin.ai/uninstall.sh | sh
#
# The whole installer runs from main() on the last line, so a truncated
# download executes nothing.
set -eu

# Release pins, written by scripts/publish-release-to-site.ts.
OLYMPUS_VERSION=@OLYMPUS_VERSION@
OLYMPUS_BUNDLE_NAME=@OLYMPUS_BUNDLE_NAME@
OLYMPUS_SHA256=@OLYMPUS_SHA256@
OLYMPUS_BYTES=@OLYMPUS_BYTES@
BUN_VERSION=@BUN_VERSION@
BUN_EXE_SHA256=@BUN_EXE_SHA256@
WHATSAPP_BRIDGE_NAME=@WHATSAPP_BRIDGE_NAME@
WHATSAPP_BRIDGE_SHA256=@WHATSAPP_BRIDGE_SHA256@

RELEASE_BASE=https://olympusplugin.ai/releases
RELEASE_FALLBACK_BASE=https://github.com/jamiezigelbaum/Olympus/releases/download
MACOS_MIN_MAJOR=13
LABEL=ai.olympusplugin.engine
SUPPORT_EMAIL=support@olympusplugin.ai
UNINSTALL_COMMAND='curl -fsSL https://olympusplugin.ai/uninstall.sh | sh'
LAUNCHER_MARK='Written by the Olympus installer'
PATH_MARK='# Added by the Olympus installer'

say() { printf '%s\n' "$*"; }
step() { printf '  %s\n' "$*"; }
die() {
  printf '\nOlympus was not installed: %s\n' "$1" >&2
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >&2; fi
  exit 1
}
fail() {
  printf '\n%s\n' "$1" >&2
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >&2; fi
  exit 1
}

megabytes() { awk -v b="$1" 'BEGIN { printf "%d MB", (b / 1000000) + 0.5 }'; }
sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
bytes_of() { wc -c < "$1" | tr -d ' '; }

fetch() {
  FETCH_STATUS=$(curl -fsSL --proto '=https' --tlsv1.2 --retry 6 --retry-delay 5 -w '%{http_code}' -o "$2" "$1" 2>/dev/null) || return 1
}
download_advice() {
  case "${FETCH_STATUS:-000}" in
    5??) printf 'The download server returned an error (HTTP %s). Try again in a few minutes. Nothing was changed on this Mac.' "$FETCH_STATUS" ;;
    *) printf 'Check the internet connection and run this again. Nothing was changed on this Mac.' ;;
  esac
}

usage() {
  say 'Usage: install-macos.sh [--bundle PATH]'
  say 'A local bundle is checked against the exact release checksum before unpacking or execution.'
}

parse_args() {
  LOCAL_BUNDLE=''
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --bundle)
        [ "$#" -ge 2 ] && [ -n "$2" ] || die '--bundle needs a path.'
        LOCAL_BUNDLE=$2
        shift 2
        ;;
      --bundle=*) LOCAL_BUNDLE=${1#--bundle=}; shift ;;
      --help|-h) usage; exit 0 ;;
      *) die "Unknown option: $1" ;;
    esac
  done
}

check_mac() {
  [ "$(uname -s)" = "Darwin" ] || die "this installer is for macOS."
  [ "$(id -u)" != "0" ] \
    || die "it was run as root (for example with sudo)." "Run it again as yourself, without sudo: Olympus installs for your user only."
  if [ -z "${HOME:-}" ] || [ ! -d "$HOME" ]; then die "your home folder (\$HOME) was not found."; fi

  arch=$(uname -m)
  if [ "$arch" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
    arch=arm64
  fi
  case "$arch" in
    arm64) ;;
    x86_64) die "this Mac has an Intel processor." "Olympus needs a Mac with Apple silicon (M1 or later). Nothing was changed on this Mac." ;;
    *) die "this Mac's processor ($arch) is not supported." "Olympus needs a Mac with Apple silicon (M1 or later). Nothing was changed on this Mac." ;;
  esac

  macos=$(sw_vers -productVersion 2>/dev/null || echo 0)
  major=${macos%%.*}
  case "$major" in ''|*[!0-9]*) major=0 ;; esac
  [ "$major" -ge "$MACOS_MIN_MAJOR" ] \
    || die "this Mac runs macOS $macos." "Olympus needs macOS $MACOS_MIN_MAJOR (Ventura) or later. Update macOS in System Settings, then run this again."

  for tool in curl shasum tar awk cmp find ps od mkfifo grep wc tr sed launchctl; do
    command -v "$tool" >/dev/null 2>&1 || die "the $tool command is missing from this Mac."
  done
  if [ -x /usr/bin/lockf ]; then
    LOCKF=/usr/bin/lockf
  else
    LOCKF=$(command -v lockf 2>/dev/null) || die "the lockf command is missing from this Mac."
  fi
}

# --- Managed layout safety --------------------------------------------------

is_mine() { [ -n "$(find "$1" -prune -user "$USER_ID" 2>/dev/null)" ]; }

refuse_layout() {
  die "$1" "Olympus installs only into real folders (not symbolic links) that belong to you. Move that aside, then run this again."
}

check_dir() {
  if [ -L "$1" ]; then refuse_layout "$1 is a symbolic link."; fi
  [ -e "$1" ] || return 0
  [ -d "$1" ] || refuse_layout "$1 is not a folder."
  is_mine "$1" || refuse_layout "$1 belongs to another user."
}

check_file() {
  if [ -L "$1" ]; then refuse_layout "$1 is a symbolic link."; fi
  [ -e "$1" ] || return 0
  [ -f "$1" ] || refuse_layout "$1 is not a regular file."
  is_mine "$1" || refuse_layout "$1 belongs to another user."
}

check_layout() {
  for dir in "$HOME/Library" "$HOME/Library/Application Support" "$DATA_DIR" \
    "$APP" "$APP.next" "$APP.previous" "$APP.failed" "$RUNTIME" "$BINDIR" \
    "$HOME/Library/LaunchAgents" "$HOME/Library/Logs" "$LOGDIR" \
    "$HOME/.local" "$HOME/.local/bin"; do
    check_dir "$dir"
  done
  for file in "$BUN" "$BUN.previous" "$LOG" "$LOCK" "$SWAP_STATE"; do
    check_file "$file"
  done
}

discard() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then return 0; fi
  aside="$DATA_DIR/.discard.$$"
  rm -rf "$aside"
  mv "$1" "$aside"
  rm -rf "$aside"
}

# --- Exclusive lock via lockf -----------------------------------------------

acquire_lock() {
  mkfifo "$WORK/lock.hold" "$WORK/lock.ready"
  "$LOCKF" -k -s -t 0 "$LOCK" /bin/sh -c 'echo held; exec cat >/dev/null' \
    <"$WORK/lock.hold" >"$WORK/lock.ready" 2>/dev/null &
  LOCK_HELPER=$!
  exec 8>"$WORK/lock.hold"
  held=""
  read -r held <"$WORK/lock.ready" || true
  if [ "$held" != held ]; then
    exec 8>&-
    wait "$LOCK_HELPER" 2>/dev/null || true
    holder=$(awk 'NR == 1 { print $1 }' "$LOCK" 2>/dev/null || true)
    case "$holder" in ''|*[!0-9]*) holder="" ;; esac
    if [ -n "$holder" ]; then
      die "another Olympus installer is running (process $holder)." "Wait for it to finish, then run this again."
    fi
    die "another Olympus installer is running." "Wait for it to finish, then run this again."
  fi
  LOCKED=1
  printf '%s %s\n' "$$" "$TXID" > "$LOCK"
}

holds_lock() {
  [ "$LOCKED" = 1 ] || return 1
  helper_state=$(ps -o stat= -p "$LOCK_HELPER" 2>/dev/null || true)
  case "$helper_state" in ''|*Z*) return 1 ;; esac
}

release_lock() {
  if [ "$LOCKED" != 1 ]; then
    if [ -n "${LOCK_HELPER:-}" ]; then
      kill "$LOCK_HELPER" 2>/dev/null || true
      wait "$LOCK_HELPER" 2>/dev/null || true
      LOCK_HELPER=""
    fi
    return 0
  fi
  LOCKED=0
  exec 8>&-
  wait "$LOCK_HELPER" 2>/dev/null || true
}

# --- Interrupted upgrade recovery ------------------------------------------

recover_swap() {
  kind=$(awk 'NR == 1 { print $1 }' "$SWAP_STATE" 2>/dev/null || true)
  if [ ! -d "$APP" ] && [ -d "$APP.previous" ]; then
    mv "$APP.previous" "$APP" || return 1
    if [ -f "$BUN.previous" ]; then mv "$BUN.previous" "$BUN" || true; fi
    step "Put back the version an interrupted upgrade had moved aside."
  elif [ "$kind" = upgrade ] && [ -d "$APP" ] && [ -d "$APP.previous" ]; then
    rm -rf "$APP.failed"
    mv "$APP" "$APP.failed" || return 1
    if ! mv "$APP.previous" "$APP"; then
      mv "$APP.failed" "$APP" || true
      return 1
    fi
    if [ -f "$BUN.previous" ]; then mv "$BUN.previous" "$BUN" || true; fi
    step "Put back the version that was installed before an interrupted upgrade."
  fi
  rm -rf "$APP.failed" "$APP.next"
  rm -f "$SWAP_STATE"
}

owns_swap() {
  [ -f "$SWAP_STATE" ] && [ "$(cat "$SWAP_STATE" 2>/dev/null || true)" = "upgrade $TXID" ]
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" != 0 ] && [ "${LOCKED:-0}" = 1 ] && owns_swap; then
    if holds_lock && recover_swap; then
      printf '%s\n' "The upgrade stopped before it finished, so the previous version was put back. Run the installer again." >&2
    else
      printf '%s\n' "The upgrade stopped before it finished, and the previous version could not be put back yet. Run the installer again: it finishes putting it back first." >&2
    fi
  fi
  release_lock
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
  exit "$status"
}

# --- Bundle verification & extraction ---------------------------------------

verify_and_unpack_bundle() {
  bundle_file=$1
  if [ "$(sha256_of "$bundle_file")" != "$OLYMPUS_SHA256" ] || [ "$(bytes_of "$bundle_file")" != "$OLYMPUS_BYTES" ]; then
    die "the Olympus download did not match its checksum, so it was not used." "Nothing was changed on this Mac. Run this again; if it happens again, email $SUPPORT_EMAIL."
  fi

  tar -tzf "$bundle_file" > "$WORK/names" || die "the Olympus download is not a readable archive."
  awk '
    /^\// || /(^|\/)\.\.?($|\/)/ || /\/\// || /[[:cntrl:]]/ { bad = 1 }
    !($0 == "bundle-manifest.json" || $0 ~ /^(runtime|bin|olympus)(\/|$)/) { bad = 1 }
    END { exit bad }
  ' "$WORK/names" || die "the Olympus archive contains an unsafe path."

  tar -tvzf "$bundle_file" > "$WORK/types" || die "the Olympus archive metadata could not be read."
  awk '
    {
      t = substr($0, 1, 1)
      if (t != "-" && t != "d" && t != "l") { bad = 1 }
      if (t == "l") {
        pos = index($0, " -> ")
        if (pos == 0) { bad = 1; next }
        target = substr($0, pos + 4)
        left = substr($0, 1, pos - 1)
        if (target ~ /^\//) { bad = 1 }
        if (left !~ /olympus\/v2\/node_modules\//) { bad = 1 }
        if (target ~ /(^|\/)\.\.\/\.\.\/\.\.(\/|$)/) { bad = 1 }
      }
    }
    END { exit bad }
  ' "$WORK/types" || die "the Olympus archive contains a disallowed file type or symbolic link."

  mkdir "$WORK/unpacked"
  tar -xzf "$bundle_file" -C "$WORK/unpacked" || die "the Olympus download could not be unpacked."

  BUNDLE_BUN="$WORK/unpacked/runtime/bun"
  BUNDLE_BRIDGE="$WORK/unpacked/bin/olympus-whatsapp-bridge"
  BUNDLE_TG="$WORK/unpacked/bin/telegram-telethon-reader.py"
  RELEASE="$WORK/unpacked/olympus"

  if [ ! -f "$BUNDLE_BUN" ] || [ -L "$BUNDLE_BUN" ]; then
    die "the Olympus bundle is missing runtime/bun."
  fi
  [ "$(sha256_of "$BUNDLE_BUN")" = "$BUN_EXE_SHA256" ] \
    || die "the bundled Bun runtime did not match its checksum, so it was not used."
  chmod 755 "$BUNDLE_BUN"

  if [ ! -f "$BUNDLE_BRIDGE" ] || [ -L "$BUNDLE_BRIDGE" ]; then
    die "the Olympus bundle is missing bin/olympus-whatsapp-bridge."
  fi
  [ "$(sha256_of "$BUNDLE_BRIDGE")" = "$WHATSAPP_BRIDGE_SHA256" ] \
    || die "the bundled WhatsApp bridge did not match its checksum, so it was not used."
  chmod 755 "$BUNDLE_BRIDGE"

  [ -f "$RELEASE/package.json" ] && [ -f "$RELEASE/bin/olympus" ] \
    && [ -f "$RELEASE/v2/scripts/olympus-cli.ts" ] \
    && [ -f "$RELEASE/v2/packages/olympus/src/engine/main.ts" ] \
    || die "the Olympus bundle is missing required 2.0 runtime files."

  [ "$("$BUNDLE_BUN" --no-env-file --version)" = "$BUN_VERSION" ] \
    || die "the bundled Bun runtime could not execute or reported the wrong version."
  "$BUNDLE_BUN" --no-env-file -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(p.name!=="olympus" || p.version!==process.argv[2]) process.exit(1)' \
    "$RELEASE/package.json" "$OLYMPUS_VERSION" \
    || die "the package identity inside the bundle disagrees with the release pins."

  printf '%s\n' "$OLYMPUS_SHA256" > "$RELEASE/$RECEIPT_NAME"
}

# --- Service helpers --------------------------------------------------------

stop_launchd_agent() {
  target="gui/$USER_ID/$LABEL"
  launchctl bootout "$target" >/dev/null 2>&1 || true
  tries=0
  while :; do
    printed=0
    launchctl print "$target" >/dev/null 2>&1 || printed=$?
    case "$printed" in 113|3) return 0 ;; esac
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    [ "$tries" -ne 2 ] || step "Waiting for Olympus to stop..."
    sleep 1
  done
}

cli_exec() {
  pkg=$1
  shift
  OLYMPUS_DATA_DIR="$DATA_DIR" "$BUN" --no-env-file "$pkg/v2/scripts/olympus-cli.ts" "$@" >> "$LOG" 2>&1 </dev/null 8>&-
}

wait_for_status_ok() {
  pkg=$1
  max_wait=${OLYMPUS_INSTALL_STATUS_WAIT_S:-60}
  waited=0
  while :; do
    if OLYMPUS_DATA_DIR="$DATA_DIR" "$BUN" --no-env-file "$pkg/v2/scripts/olympus-cli.ts" status --json > "$WORK/status.json" 2>> "$LOG" </dev/null 8>&-; then
      if "$BUN" --no-env-file -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!s || typeof s.engine_version!=="string" || s.ok===false) process.exit(1);' "$WORK/status.json" 2>> "$LOG" </dev/null 8>&-; then
        return 0
      fi
    fi
    [ "$waited" -lt "$max_wait" ] || return 1
    sleep 2
    waited=$((waited + 2))
  done
}

start_v2_engine() {
  pkg=$1
  step "Starting Olympus in the background (this can take up to a minute)..."
  stop_launchd_agent || true
  # Remove our managed plist so `olympus setup` writes the exact service definition for this build.
  if [ -f "$PLIST" ] && [ ! -L "$PLIST" ]; then
    rm -f "$PLIST"
  fi
  if ! cli_exec "$pkg" setup --data-dir "$DATA_DIR"; then
    return 1
  fi
  wait_for_status_ok "$pkg"
}

place_runtime_and_helpers() {
  mkdir -p "$RUNTIME" "$BINDIR"
  chmod 700 "$DATA_DIR" "$RUNTIME" "$BINDIR"

  cp "$BUNDLE_BUN" "$RUNTIME/bun.next"
  chmod 755 "$RUNTIME/bun.next"
  mv -f "$RUNTIME/bun.next" "$BUN"
  [ "$(sha256_of "$BUN")" = "$BUN_EXE_SHA256" ] || die "the Bun runtime put in place does not match its checksum."

  cp "$BUNDLE_BRIDGE" "$BINDIR/olympus-whatsapp-bridge.next"
  chmod 755 "$BINDIR/olympus-whatsapp-bridge.next"
  mv -f "$BINDIR/olympus-whatsapp-bridge.next" "$BINDIR/olympus-whatsapp-bridge"
  [ "$(sha256_of "$BINDIR/olympus-whatsapp-bridge")" = "$WHATSAPP_BRIDGE_SHA256" ] \
    || die "the WhatsApp bridge put in place does not match its checksum."

  if [ -f "$BUNDLE_TG" ]; then
    cp "$BUNDLE_TG" "$BINDIR/telegram-telethon-reader.py.next"
    chmod 755 "$BINDIR/telegram-telethon-reader.py.next"
    mv -f "$BINDIR/telegram-telethon-reader.py.next" "$BINDIR/telegram-telethon-reader.py"
  fi
}

# --- Olympus 1.x detection & migration -------------------------------------

has_v1_data_files() {
  d=$1
  [ -d "$d" ] || return 1
  [ -d "$d/sources" ] && return 0
  [ -f "$d/registry.json" ] && return 0
  for f in "$d"/*-connector-store.sqlite; do
    [ -f "$f" ] && return 0
  done
  return 1
}

find_v1_data_root() {
  for cand in "$HOME/.local/share/openclaw/olympus" "$HOME/.local/share/olympus"; do
    if has_v1_data_files "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

find_v1_config_dir() {
  if [ -d "$HOME/.config/olympus" ]; then
    printf '%s\n' "$HOME/.config/olympus"
    return 0
  fi
  if [ -d "$HOME/.olympus" ]; then
    printf '%s\n' "$HOME/.olympus"
    return 0
  fi
  return 1
}

is_v1_plist() {
  [ -f "$PLIST" ] && [ ! -L "$PLIST" ] || return 1
  if grep -Fq "Application Support/Olympus2" "$PLIST" 2>/dev/null; then
    return 1
  fi
  grep -Eq "Application Support/Olympus/|dist/cli\.js|__engine-run" "$PLIST" 2>/dev/null
}

stop_v1_if_present() {
  if [ -f /Library/LaunchDaemons/ai.olympusplugin.engine.plist ]; then
    step "Note: a 1.x server daemon exists at /Library/LaunchDaemons/ai.olympusplugin.engine.plist; Olympus 2.0 runs as a per-user LaunchAgent only."
  fi
  if is_v1_plist; then
    step "Found an Olympus 1.x installation. Stopping and unloading it..."
    stop_launchd_agent \
      || die "Olympus 1.x could not be stopped cleanly." "Stop it manually and rerun this installer. Your 1.x data was not modified."
    rm -f "$PLIST"
  fi
}

run_v1_migration_if_needed() {
  V1_MIGRATED=0
  V1_SIGNINS_COPIED=0
  V1_ROOT=$(find_v1_data_root 2>/dev/null || true)
  [ -n "$V1_ROOT" ] || return 0
  if [ -f "$V1_MARKER" ]; then
    return 0
  fi

  V1_CONFIG=$(find_v1_config_dir 2>/dev/null || true)
  V1_WA_STATE="$HOME/.local/share/olympus/whatsapp-live"
  MIGRATE_WORK="$HOME/.cache/olympus2-migrate-work"
  MIGRATE_BACKUP="$HOME/.local/share/olympus-v1-backup"
  mkdir -p "$HOME/.cache" "$HOME/.local/share"
  rm -rf "$MIGRATE_WORK"
  mkdir -p "$MIGRATE_WORK" "$MIGRATE_BACKUP"
  chmod 700 "$MIGRATE_WORK" "$MIGRATE_BACKUP"

  step "Migrating your Olympus 1.x data from $V1_ROOT (keeping 1.x data in place)..."
  set -- "$APP/v2/tools/migrate-v1/src/main.ts" \
    --root "$V1_ROOT" \
    --data-dir "$DATA_DIR" \
    --work-dir "$MIGRATE_WORK" \
    --backup-dir "$MIGRATE_BACKUP"
  if [ -n "$V1_CONFIG" ]; then
    set -- "$@" --owner-config-dir "$V1_CONFIG"
  fi
  if [ -d "$V1_WA_STATE" ]; then
    set -- "$@" --whatsapp-state-dir "$V1_WA_STATE"
  fi

  if ! "$BUN" --no-env-file "$@" >> "$LOG" 2>&1 </dev/null 8>&-; then
    rm -rf "$MIGRATE_WORK"
    fail "Olympus 1.x migration failed." "Your 1.x data at $V1_ROOT was left untouched. Details are in $LOG."
  fi

  step "Verifying migrated data parity..."
  if ! "$BUN" --no-env-file "$@" --verify-only >> "$LOG" 2>&1 </dev/null 8>&-; then
    rm -rf "$MIGRATE_WORK"
    fail "Olympus 1.x migration parity verification failed." "Your 1.x data at $V1_ROOT was left untouched. Details are in $LOG."
  fi
  rm -rf "$MIGRATE_WORK"

  SIGNINS_SUMMARY='{"copied":[],"skipped":[]}'
  if [ "${OLYMPUS_NO_COPY_SIGN_INS:-0}" != 1 ] && [ -n "$V1_CONFIG" ] && [ -f "$V1_CONFIG/handles.json" ]; then
    step "Copying your existing sign-ins to Olympus 2.0..."
    if SIGNINS_OUT=$("$BUN" --no-env-file "$APP/v2/tools/migrate-v1/src/main.ts" \
      --copy-sign-ins \
      --data-dir "$DATA_DIR" \
      --owner-config-dir "$V1_CONFIG" 2>> "$LOG" </dev/null 8>&-); then
      SIGNINS_SUMMARY=$(printf '%s\n' "$SIGNINS_OUT" | tail -n 1)
      V1_SIGNINS_COPIED=1
      printf 'copy-sign-ins: %s\n' "$SIGNINS_SUMMARY" >> "$LOG"
    else
      step "Note: some sign-ins could not be copied automatically; reconnect them in the dashboard."
    fi
  fi

  umask 077
  printf '{"migrated_at":"%s","v1_root":"%s","v1_config":"%s","sign_ins":%s}\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$V1_ROOT" "${V1_CONFIG:-}" "$SIGNINS_SUMMARY" > "$V1_MARKER"
  chmod 600 "$V1_MARKER"
  V1_MIGRATED=1
}

# --- Launcher & PATH --------------------------------------------------------

is_olympus_launcher() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  grep -qF "$LAUNCHER_MARK" "$1" 2>/dev/null && return 0
  grep -Eq 'Application Support/Olympus/app/dist/cli\.js|OLYMPUS_STANDALONE' "$1" 2>/dev/null
}

install_command() {
  BIN_DIR="$HOME/.local/bin"
  LAUNCHER="$BIN_DIR/olympus"
  if [ -L "$LAUNCHER" ] || { [ -e "$LAUNCHER" ] && ! is_olympus_launcher "$LAUNCHER"; }; then
    step "Left $LAUNCHER alone: this installer did not write it."
    return 0
  fi
  mkdir -p "$BIN_DIR"
  rm -f "$LAUNCHER.next"
  cat > "$LAUNCHER.next" <<'LAUNCHER'
#!/bin/sh
# Written by the Olympus installer (https://olympusplugin.ai/install.sh).
# The uninstaller (https://olympusplugin.ai/uninstall.sh) removes it.
OLYMPUS_BUN="$HOME/Library/Application Support/Olympus2/runtime/bun"
export OLYMPUS_BUN
exec "$HOME/Library/Application Support/Olympus2/app/bin/olympus" "$@"
LAUNCHER
  chmod 755 "$LAUNCHER.next"
  mv -f "$LAUNCHER.next" "$LAUNCHER"
  case ":${PATH:-}:" in *":$BIN_DIR:"*) return 0 ;; esac
  if [ "${OLYMPUS_NO_MODIFY_PATH:-}" = 1 ]; then return 0; fi
  case "${SHELL:-/bin/zsh}" in
    */zsh) PROFILE="$HOME/.zprofile" ;;
    */bash) PROFILE="$HOME/.bash_profile" ;;
    *) return 0 ;;
  esac
  if ! grep -qF "$PATH_MARK" "$PROFILE" 2>/dev/null; then
    # shellcheck disable=SC2016
    printf '\nexport PATH="$HOME/.local/bin:$PATH" %s\n' "$PATH_MARK" >> "$PROFILE"
    step "Added ~/.local/bin to your PATH in $PROFILE."
  fi
}

same_package() {
  [ -f "$1/package.json" ] && [ -f "$2/package.json" ] \
    && [ -f "$2/bin/olympus" ] && [ -f "$2/v2/scripts/olympus-cli.ts" ] \
    && [ -f "$2/v2/packages/olympus/src/engine/main.ts" ] \
    && cmp -s "$1/package.json" "$2/package.json" \
    && cmp -s "$1/bin/olympus" "$2/bin/olympus" \
    && cmp -s "$1/v2/scripts/olympus-cli.ts" "$2/v2/scripts/olympus-cli.ts" \
    && cmp -s "$1/v2/packages/olympus/src/engine/main.ts" "$2/v2/packages/olympus/src/engine/main.ts"
}

finish() {
  install_command
  say ""
  say "Olympus is installed and running in the background on this Mac."
  say ""
  say "Open http://localhost:41900 in your browser to see your dashboard."
  if [ "${V1_MIGRATED:-0}" = 1 ]; then
    say ""
    say "Your Olympus 1.x data was migrated to $DATA_DIR."
    if [ "${V1_SIGNINS_COPIED:-0}" = 1 ]; then
      say "Your existing sign-ins were copied automatically."
    fi
    say "Your 1.x data at $V1_ROOT was kept in place and was not deleted."
  fi
  say ""
  say "To connect ChatGPT, Claude or other agents, see https://olympusplugin.ai/install"
  say "Olympus downloads its built-in models in the background."
  say "You can see progress and check status anytime with: olympus status"
  say "To uninstall: $UNINSTALL_COMMAND"
}

main() {
  parse_args "$@"
  case "$OLYMPUS_VERSION$OLYMPUS_BUNDLE_NAME$OLYMPUS_SHA256$OLYMPUS_BYTES$BUN_VERSION$BUN_EXE_SHA256$WHATSAPP_BRIDGE_NAME$WHATSAPP_BRIDGE_SHA256" in
    *@*) die "this is the installer template, not a release." "Use the published installer: curl -fsSL https://olympusplugin.ai/install.sh | sh" ;;
  esac
  printf '%s' "$OLYMPUS_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's release checksum is malformed."
  printf '%s' "$BUN_EXE_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's Bun checksum is malformed."
  printf '%s' "$WHATSAPP_BRIDGE_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's WhatsApp bridge checksum is malformed."
  printf '%s' "$WHATSAPP_BRIDGE_NAME" | grep -Eq '^olympus-whatsapp-bridge-[0-9a-f]{16}$' || die "the installer's WhatsApp bridge name is malformed."
  case "$OLYMPUS_BYTES" in ''|*[!0-9]*|0) die "the installer's release size is malformed." ;; esac

  say "Installing Olympus $OLYMPUS_VERSION for $(id -un 2>/dev/null || echo you) on this Mac."
  say "It needs no administrator password and changes nothing outside your home folder."
  say "By installing Olympus you agree to its Terms (https://olympusplugin.ai/terms/)"
  say "and acknowledge its Privacy Policy (https://olympusplugin.ai/privacy/)."
  say "Olympus is provided as is, without warranty. Keep your own backups."
  say ""
  check_mac
  step "This Mac is supported (Apple silicon, macOS $macos)."

  USER_ID=$(id -u)
  DATA_DIR="$HOME/Library/Application Support/Olympus2"
  APP="$DATA_DIR/app"
  RUNTIME="$DATA_DIR/runtime"
  BUN="$RUNTIME/bun"
  BINDIR="$DATA_DIR/bin"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  LOCK="$DATA_DIR/.install-lock"
  SWAP_STATE="$DATA_DIR/.install-swap"
  V1_MARKER="$DATA_DIR/.v1-migration-done"
  LOGDIR="$HOME/Library/Logs/Olympus"
  LOG="$LOGDIR/install.log"
  RECEIPT_NAME=.olympus-release-sha256
  LOCKED=0
  LOCK_HELPER=""
  WORK=""
  V1_MIGRATED=0
  V1_SIGNINS_COPIED=0
  V1_ROOT=""

  TXID=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  printf '%s' "$TXID" | grep -Eq '^[0-9a-f]{32}$' || die "a random transaction id could not be read from /dev/urandom."

  check_layout

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/olympus-install.XXXXXX")

  # 1. Obtain and verify the platform bundle before changing anything.
  if [ -n "$LOCAL_BUNDLE" ]; then
    [ -f "$LOCAL_BUNDLE" ] && [ ! -L "$LOCAL_BUNDLE" ] || die "local bundle is not a regular file: $LOCAL_BUNDLE"
    step "Verifying local Olympus $OLYMPUS_VERSION bundle..."
    cp "$LOCAL_BUNDLE" "$WORK/$OLYMPUS_BUNDLE_NAME" || die "could not copy local bundle."
  else
    PRIMARY_URL="$RELEASE_BASE/$OLYMPUS_VERSION/$OLYMPUS_BUNDLE_NAME"
    FALLBACK_URL="$RELEASE_FALLBACK_BASE/v$OLYMPUS_VERSION/$OLYMPUS_BUNDLE_NAME"
    step "Downloading Olympus $OLYMPUS_VERSION ($(megabytes "$OLYMPUS_BYTES"))..."
    if ! fetch "$PRIMARY_URL" "$WORK/$OLYMPUS_BUNDLE_NAME"; then
      if ! fetch "$FALLBACK_URL" "$WORK/$OLYMPUS_BUNDLE_NAME"; then
        die "Olympus could not be downloaded from $PRIMARY_URL." "$(download_advice)"
      fi
    fi
  fi
  verify_and_unpack_bundle "$WORK/$OLYMPUS_BUNDLE_NAME"
  step "The download matches its published checksums."

  # 2. Acquire exclusive lock and recover any interrupted upgrade.
  mkdir -p "$DATA_DIR" "$LOGDIR"
  chmod 700 "$DATA_DIR" "$LOGDIR"
  acquire_lock
  check_layout
  rm -rf "$DATA_DIR"/.discard.*
  printf '\n== Olympus 2.0 installer %s, %s\n' "$OLYMPUS_VERSION" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$LOG"
  recover_swap || die "an interrupted upgrade left $APP.previous that could not be put back." "Details may be in $LOG. Email $SUPPORT_EMAIL."

  # 3. Stop and unload Olympus 1.x if present.
  stop_v1_if_present

  # 4. Same-version re-run (repair / ensure running).
  if [ -f "$APP/$RECEIPT_NAME" ] && [ "$(cat "$APP/$RECEIPT_NAME")" = "$OLYMPUS_SHA256" ] \
    && [ -f "$BUN" ] && [ "$(sha256_of "$BUN")" = "$BUN_EXE_SHA256" ] \
    && [ -f "$BINDIR/olympus-whatsapp-bridge" ] && [ "$(sha256_of "$BINDIR/olympus-whatsapp-bridge")" = "$WHATSAPP_BRIDGE_SHA256" ] \
    && same_package "$RELEASE" "$APP"; then
    step "Olympus $OLYMPUS_VERSION is already installed. Checking that it is running..."
    if ! wait_for_status_ok "$APP"; then
      start_v2_engine "$APP" \
        || fail "Olympus is installed but did not start." "Details are in $LOG. Run this again, or email $SUPPORT_EMAIL with that file."
    fi
    finish
    return 0
  fi

  # 5. Install, repair, or upgrade (preserving app.previous & runtime/bun.previous on upgrade).
  UPGRADE=0
  SAME_RECEIPT=0
  if [ -f "$APP/$RECEIPT_NAME" ] && [ "$(cat "$APP/$RECEIPT_NAME")" = "$OLYMPUS_SHA256" ]; then
    SAME_RECEIPT=1
    step "The installed copy of Olympus $OLYMPUS_VERSION is incomplete or changed; repairing it from the verified download..."
  fi

  rm -rf "$APP.next"
  mv "$RELEASE" "$APP.next"

  # Stop running 2.0 engine before swapping files or migrating v1 data.
  if [ -f "$APP/v2/scripts/olympus-cli.ts" ]; then
    stop_launchd_agent || true
  fi

  if [ "$SAME_RECEIPT" = 0 ] && [ -f "$APP/v2/scripts/olympus-cli.ts" ]; then
    UPGRADE=1
    discard "$APP.previous"
    rm -f "$BUN.previous"
    if [ -f "$BUN" ] && [ ! -L "$BUN" ]; then
      cp -p "$BUN" "$BUN.previous"
    fi
    printf 'upgrade %s\n' "$TXID" > "$SWAP_STATE"
    mv "$APP" "$APP.previous"
  else
    discard "$APP"
  fi

  mv "$APP.next" "$APP"
  place_runtime_and_helpers

  # 6. If 1.x data exists and has not been migrated yet, migrate + verify + copy sign-ins now
  #    (before starting the 2.0 daemon so migrate-v1 can take the data-folder lock).
  run_v1_migration_if_needed

  # 7. Register the LaunchAgent, start Olympus, and verify `olympus status` returns ok.
  if ! start_v2_engine "$APP"; then
    if [ "$UPGRADE" = 1 ] && [ -d "$APP.previous" ]; then
      step "The new version did not start; restoring the previous version..."
      stop_launchd_agent || true
      rm -rf "$APP.failed"
      mv "$APP" "$APP.failed"
      mv "$APP.previous" "$APP"
      if [ -f "$BUN.previous" ]; then
        mv -f "$BUN.previous" "$BUN"
        chmod 755 "$BUN"
      fi
      RESTORED=0
      if start_v2_engine "$APP"; then
        RESTORED=1
      fi
      rm -rf "$APP.failed"
      rm -f "$SWAP_STATE"
      if [ "$RESTORED" = 1 ]; then
        fail "Olympus $OLYMPUS_VERSION could not be started, so the previous version was restored and is running." "Details are in $LOG. Email $SUPPORT_EMAIL with that file."
      fi
      fail "Olympus $OLYMPUS_VERSION could not be started, and the restored previous version did not come back healthy either." "Details are in $LOG. Email $SUPPORT_EMAIL with that file."
    fi
    fail "Olympus is installed but did not start." "Details are in $LOG. Run this again, or email $SUPPORT_EMAIL with that file."
  fi

  rm -f "$SWAP_STATE" "$BUN.previous"
  finish
}

main "$@"
