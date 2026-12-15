#!/bin/sh
# Olympus 2.0 installer for Linux (x86_64: Omarchy / Arch Linux and Ubuntu 24.04 LTS).
#
#   curl -fsSL https://olympusplugin.ai/install-linux.sh | sh
#
# This file is the template. scripts/publish-release-to-site.ts writes the
# release pins into the OLYMPUS_* / BUN_* / WHATSAPP_BRIDGE_* lines below and
# writes site/install-linux.sh. The template itself refuses to run.
#
# What it does, for the user running it only (no administrator password,
# nothing written outside $HOME):
#   1. Checks platform (Linux x86_64, glibc >= 2.17, SSE4.2, systemd >= 254),
#      extraction prerequisites (bubblewrap, poppler-utils/pdftotext, ffmpeg),
#      and systemd user linger — stopping before changing anything with the one
#      install or `sudo loginctl enable-linger` command when needed.
#   2. Downloads the Linux x64 bundle over HTTPS only (or uses --bundle PATH)
#      and checks its SHA-256 and exact byte count before unpacking anything,
#      plus verifies the bundled Bun 1.4.5 runtime and WhatsApp bridge digests.
#   3. Installs into ${XDG_DATA_HOME:-$HOME/.local/share}/olympus2:
#        runtime/bun                   pinned Bun 1.4.5
#        bin/olympus-whatsapp-bridge   prebuilt WhatsApp bridge
#        app/                          Olympus 2.0
#        app.previous/                 previous 2.0 version on upgrade
#      adds ~/.local/bin/olympus and the Olympus desktop app launcher.
#   4. If an Olympus 1.x installation is found, stops and disables it, migrates
#      1.x data with parity verification, and copies OAuth sign-ins by default
#      (OLYMPUS_NO_COPY_SIGN_INS=1 skips sign-in copy). 1.x data is kept intact.
#   5. Registers olympus-v2.service, starts it, and verifies `olympus status`
#      returns ok. If an upgrade fails to start, puts the previous version back.
#
# Uninstall: curl -fsSL https://olympusplugin.ai/uninstall-linux.sh | sh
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
BUN_GLIBC_MIN=@BUN_GLIBC_MIN@
WHATSAPP_BRIDGE_NAME=@WHATSAPP_BRIDGE_NAME@
WHATSAPP_BRIDGE_SHA256=@WHATSAPP_BRIDGE_SHA256@

RELEASE_BASE=https://olympusplugin.ai/releases
RELEASE_FALLBACK_BASE=https://github.com/jamiezigelbaum/Olympus/releases/download
UNIT_NAME=olympus-v2.service
V1_UNIT_NAME=olympus-engine.service
SUPPORT_EMAIL=support@olympusplugin.ai
UNINSTALL_COMMAND='curl -fsSL https://olympusplugin.ai/uninstall-linux.sh | sh'
LAUNCHER_MARK='Written by the Olympus installer'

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
sha256_of() { sha256sum "$1" | awk '{print $1}'; }
bytes_of() { wc -c < "$1" | tr -d ' '; }

fetch() {
  FETCH_STATUS=$(curl -fsSL --proto '=https' --tlsv1.2 --retry 6 --retry-delay 5 -w '%{http_code}' -o "$2" "$1" 2>/dev/null) || return 1
}
download_advice() {
  case "${FETCH_STATUS:-000}" in
    5??) printf 'The download server returned an error (HTTP %s). Try again in a few minutes. Nothing was changed.' "$FETCH_STATUS" ;;
    *) printf 'Check HTTPS connectivity and CA certificates, then run this again. Nothing was changed.' ;;
  esac
}

usage() {
  say 'Usage: install-linux.sh [--bundle PATH]'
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

is_arch_distro() {
  if [ -r /etc/os-release ] && grep -Eq '^(ID|ID_LIKE)=.*(arch|omarchy)' /etc/os-release 2>/dev/null; then
    return 0
  fi
  command -v pacman >/dev/null 2>&1
}

is_debian_distro() {
  if [ -r /etc/os-release ] && grep -Eq '^(ID|ID_LIKE)=.*(ubuntu|debian)' /etc/os-release 2>/dev/null; then
    return 0
  fi
  command -v apt-get >/dev/null 2>&1
}

check_tools_and_prereqs() {
  missing=''
  for tool in sha256sum tar stat getconf mktemp mkdir chmod rm wc tr id uname df cp mv cat dirname sed head find awk grep cmp ps flock loginctl systemctl od; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  if [ -z "$LOCAL_BUNDLE" ] && ! command -v curl >/dev/null 2>&1; then
    missing="$missing curl"
  fi
  if [ -n "$missing" ]; then
    say "Missing required system tools:$missing" >&2
    say 'Omarchy / Arch: sudo pacman -S --needed curl ca-certificates tar coreutils findutils gawk grep diffutils procps-ng util-linux systemd bubblewrap poppler ffmpeg' >&2
    say 'Ubuntu: sudo apt install curl ca-certificates tar coreutils findutils gawk grep diffutils procps util-linux systemd bubblewrap poppler-utils ffmpeg' >&2
    die 'install these packages, then retry. Nothing was changed.'
  fi
  flock --version 2>/dev/null | grep -q 'util-linux' || die 'util-linux flock is required.'

  # Check Olympus 2.0 sandbox & document/media extraction prerequisites.
  missing_prereqs=''
  arch_pkgs=''
  apt_pkgs=''
  if ! command -v bwrap >/dev/null 2>&1; then
    missing_prereqs="$missing_prereqs bubblewrap"
    arch_pkgs="$arch_pkgs bubblewrap"
    apt_pkgs="$apt_pkgs bubblewrap"
  fi
  if ! command -v pdftotext >/dev/null 2>&1; then
    missing_prereqs="$missing_prereqs poppler-utils"
    arch_pkgs="$arch_pkgs poppler"
    apt_pkgs="$apt_pkgs poppler-utils"
  fi
  if ! command -v ffmpeg >/dev/null 2>&1; then
    missing_prereqs="$missing_prereqs ffmpeg"
    arch_pkgs="$arch_pkgs ffmpeg"
    apt_pkgs="$apt_pkgs ffmpeg"
  fi
  if [ -n "$missing_prereqs" ]; then
    say "Olympus needs these tools before installing:$missing_prereqs" >&2
    if is_arch_distro; then
      say "Run: sudo pacman -S --needed$arch_pkgs" >&2
    elif is_debian_distro; then
      say "Run: sudo apt install$apt_pkgs" >&2
    else
      say "Omarchy / Arch: sudo pacman -S --needed$arch_pkgs" >&2
      say "Ubuntu / Debian: sudo apt install$apt_pkgs" >&2
    fi
    die "install the missing prerequisites above, then run this installer again. Nothing was changed."
  fi
}

check_path() {
  case "$1" in /*) ;; *) die "use an absolute path: $1" ;; esac
  case "$1" in *'
'*|*'	'*|*/../*|*/./*|*/..|*/.|*//*) die "unsafe path: $1" ;; esac
  path=$1
  while [ "$path" != / ]; do
    [ ! -L "$path" ] || die "symbolic link refused: $path"
    if [ -e "$path" ]; then
      owner=$(stat -c %u "$path")
      [ "$owner" = "$USER_ID" ] || [ "$owner" = 0 ] || die "foreign-owned path: $path"
      if [ -n "$(find "$path" -maxdepth 0 -perm /022 -print)" ]; then
        [ "$owner" = 0 ] && [ -d "$path" ] && [ -n "$(find "$path" -maxdepth 0 -perm -1000 -print)" ] || die "writable by other users: $path"
      fi
    fi
    path=$(dirname "$path")
  done
}

check_session_and_linger() {
  [ "$(uname -s)" = Linux ] || die 'this installer is for Linux.'
  [ "$(uname -m)" = x86_64 ] || die 'this installer supports Linux x86_64 only.'
  USER_ID=$(id -u)
  USER_NAME=$(id -un)
  [ "$USER_ID" != 0 ] || die 'run this as yourself, without sudo: Olympus installs for your user only.'
  [ -n "${HOME:-}" ] && [ -d "$HOME" ] || die 'your home directory (HOME) was not found.'

  libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || die 'GNU glibc is required; musl is not supported.'
  printf '%s\n' "$libc" | awk -v min="$BUN_GLIBC_MIN" '
    BEGIN { split(min,m,".") } $1 == "glibc" { split($2,v,"."); if (v[1]>m[1] || (v[1]==m[1] && v[2]>=m[2])) ok=1 } END { exit !ok }' \
    || die "Bun requires glibc $BUN_GLIBC_MIN or newer."
  awk '/^flags[[:space:]]*:/ { seen++; if ($0 !~ /(^|[[:space:]])sse4_2([[:space:]]|$)/) bad=1 } END { exit (!seen || bad) }' /proc/cpuinfo \
    || die 'Bun requires SSE4.2 on every CPU.'
  systemctl --version | awk 'NR==1 { exit !($1=="systemd" && $2>=254) }' \
    || die 'systemd 254 or newer is required.'
  systemctl --user show-environment >/dev/null 2>&1 \
    || die 'a working systemd user session is required. Log in as your ordinary user and retry.'

  [ -n "${XDG_RUNTIME_DIR:-}" ] || die 'a session-owned XDG_RUNTIME_DIR is required.'
  check_path "$XDG_RUNTIME_DIR"
  [ -d "$XDG_RUNTIME_DIR" ] && [ "$(stat -c %u "$XDG_RUNTIME_DIR")" = "$USER_ID" ] && [ "$(stat -c %a "$XDG_RUNTIME_DIR")" = 700 ] \
    || die 'XDG_RUNTIME_DIR must be a private (0700) directory owned by you.'

  # Check linger BEFORE changing anything on the machine.
  linger=$(loginctl show-user "$USER_NAME" --property=Linger --value 2>/dev/null || true)
  if [ "$linger" != yes ]; then
    loginctl --no-ask-password enable-linger "$USER_NAME" >/dev/null 2>&1 || true
    linger=$(loginctl show-user "$USER_NAME" --property=Linger --value 2>/dev/null || true)
  fi
  if [ "$linger" != yes ]; then
    say "" >&2
    say "Olympus needs systemd user linger enabled so it keeps running after you log out." >&2
    say "Run this one command, then run the installer again:" >&2
    say "" >&2
    say "  sudo loginctl enable-linger $USER_NAME" >&2
    say "" >&2
    die "user linger is not enabled yet. Nothing was changed."
  fi

  XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
  XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
  XDG_STATE_HOME=${XDG_STATE_HOME:-$HOME/.local/state}
  XDG_CACHE_HOME=${XDG_CACHE_HOME:-$HOME/.cache}
  export XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME
  for root in "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"; do
    check_path "$root"
  done
}

# --- Managed layout safety --------------------------------------------------

check_dir() {
  if [ -L "$1" ]; then die "symbolic link refused: $1"; fi
  [ -e "$1" ] || return 0
  [ -d "$1" ] || die "$1 is not a directory."
  [ "$(stat -c %u "$1")" = "$USER_ID" ] || die "$1 belongs to another user."
}

check_file() {
  if [ -L "$1" ]; then die "symbolic link refused: $1"; fi
  [ -e "$1" ] || return 0
  [ -f "$1" ] || die "$1 is not a regular file."
  [ "$(stat -c %u "$1")" = "$USER_ID" ] || die "$1 belongs to another user."
}

check_layout() {
  for dir in "$DATA_DIR" "$APP" "$APP.next" "$APP.previous" "$APP.failed" \
    "$RUNTIME" "$BINDIR" "$LOGDIR" "$HOME/.local" "$HOME/.local/bin" \
    "$XDG_CONFIG_HOME/systemd" "$XDG_CONFIG_HOME/systemd/user"; do
    check_dir "$dir"
  done
  for file in "$BUN" "$BUN.previous" "$LOG" "$SWAP_STATE"; do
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
    if recover_swap; then
      printf '%s\n' "The upgrade stopped before it finished, so the previous version was put back. Run the installer again." >&2
    else
      printf '%s\n' "The upgrade stopped before it finished, and the previous version could not be put back yet. Run the installer again." >&2
    fi
  fi
  if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
  exit "$status"
}

# --- Bundle verification & extraction ---------------------------------------

verify_and_unpack_bundle() {
  bundle_file=$1
  if [ "$(sha256_of "$bundle_file")" != "$OLYMPUS_SHA256" ] || [ "$(bytes_of "$bundle_file")" != "$OLYMPUS_BYTES" ]; then
    die "the Olympus download did not match its checksum, so it was not used." "Nothing was changed. Run this again; if it happens again, email $SUPPORT_EMAIL."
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
  tar -xzf "$bundle_file" --no-same-owner -C "$WORK/unpacked" || die "the Olympus download could not be unpacked."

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
    || die "the bundled Bun runtime could not execute on this CPU/glibc, or reported the wrong version."
  "$BUNDLE_BUN" --no-env-file -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(p.name!=="olympus" || p.version!==process.argv[2]) process.exit(1)' \
    "$RELEASE/package.json" "$OLYMPUS_VERSION" \
    || die "the package identity inside the bundle disagrees with the release pins."

  printf '%s\n' "$OLYMPUS_SHA256" > "$RELEASE/$RECEIPT_NAME"
}

# --- Service helpers --------------------------------------------------------

stop_systemd_unit() {
  unit=$1
  systemctl --user stop "$unit" >/dev/null 2>&1 || true
  tries=0
  while :; do
    state=$(systemctl --user show "$unit" --property=ActiveState --value 2>/dev/null || echo inactive)
    case "$state" in inactive|failed|'') return 0 ;; esac
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    [ "$tries" -ne 2 ] || step "Waiting for $unit to stop..."
    sleep 1
  done
}

cli_exec() {
  pkg=$1
  shift
  OLYMPUS_DATA_DIR="$DATA_DIR" "$BUN" --no-env-file "$pkg/v2/scripts/olympus-cli.ts" "$@" >> "$LOG" 2>&1 </dev/null 9>&-
}

wait_for_status_ok() {
  pkg=$1
  max_wait=${OLYMPUS_INSTALL_STATUS_WAIT_S:-60}
  waited=0
  while :; do
    if OLYMPUS_DATA_DIR="$DATA_DIR" "$BUN" --no-env-file "$pkg/v2/scripts/olympus-cli.ts" status --json > "$WORK/status.json" 2>> "$LOG" </dev/null 9>&-; then
      if "$BUN" --no-env-file -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!s || typeof s.engine_version!=="string" || s.ok===false) process.exit(1);' "$WORK/status.json" 2>> "$LOG" </dev/null 9>&-; then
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
  stop_systemd_unit "$UNIT_NAME" || true
  if [ -f "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ]; then
    rm -f "$UNIT_PATH"
  fi
  systemctl --user daemon-reload >/dev/null 2>&1 || true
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
  for cand in "$XDG_DATA_HOME/olympus" "$XDG_DATA_HOME/openclaw/olympus" "$HOME/.local/share/olympus" "$HOME/.local/share/openclaw/olympus"; do
    if has_v1_data_files "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

find_v1_config_dir() {
  for cand in "$XDG_CONFIG_HOME/olympus" "$HOME/.config/olympus" "$HOME/.olympus"; do
    if [ -d "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

stop_v1_if_present() {
  v1_unit_path="$XDG_CONFIG_HOME/systemd/user/$V1_UNIT_NAME"
  v1_load=$(systemctl --user show "$V1_UNIT_NAME" --property=LoadState --value 2>/dev/null || echo not-found)
  if [ "$v1_load" = loaded ] || [ -f "$v1_unit_path" ]; then
    step "Found an Olympus 1.x service ($V1_UNIT_NAME). Stopping and disabling it..."
    systemctl --user disable --now "$V1_UNIT_NAME" >> "$LOG" 2>&1 || true
    stop_systemd_unit "$V1_UNIT_NAME" \
      || die "Olympus 1.x ($V1_UNIT_NAME) could not be stopped cleanly." "Stop it manually and rerun this installer. Your 1.x data was not modified."
    if [ -f "$v1_unit_path" ] && [ ! -L "$v1_unit_path" ]; then
      rm -f "$v1_unit_path"
    fi
    systemctl --user daemon-reload >> "$LOG" 2>&1 || true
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
  V1_WA_STATE="$XDG_DATA_HOME/olympus/whatsapp-live"
  MIGRATE_WORK="$XDG_CACHE_HOME/olympus2-migrate-work"
  MIGRATE_BACKUP="$XDG_DATA_HOME/olympus-v1-backup"
  mkdir -p "$XDG_CACHE_HOME" "$XDG_DATA_HOME"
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

  if ! "$BUN" --no-env-file "$@" >> "$LOG" 2>&1 </dev/null 9>&-; then
    rm -rf "$MIGRATE_WORK"
    fail "Olympus 1.x migration failed." "Your 1.x data at $V1_ROOT was left untouched. Details are in $LOG."
  fi

  step "Verifying migrated data parity..."
  if ! "$BUN" --no-env-file "$@" --verify-only >> "$LOG" 2>&1 </dev/null 9>&-; then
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
      --owner-config-dir "$V1_CONFIG" 2>> "$LOG" </dev/null 9>&-); then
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

# --- Launcher & Desktop Entry -----------------------------------------------

is_olympus_launcher() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  grep -qF "$LAUNCHER_MARK" "$1" 2>/dev/null && return 0
  grep -Eq 'OLYMPUS_STANDALONE|olympus-engine/generations/|/olympus/engine/generations/' "$1" 2>/dev/null
}

install_command() {
  BIN_DIR="$HOME/.local/bin"
  LAUNCHER="$BIN_DIR/olympus"
  if [ -L "$LAUNCHER" ] || { [ -e "$LAUNCHER" ] && ! is_olympus_launcher "$LAUNCHER"; }; then
    step "Left $LAUNCHER alone: this installer did not write it."
  else
    mkdir -p "$BIN_DIR"
    rm -f "$LAUNCHER.next"
    cat > "$LAUNCHER.next" <<'LAUNCHER'
#!/bin/sh
# Written by the Olympus installer (https://olympusplugin.ai/install-linux.sh).
# The uninstaller (https://olympusplugin.ai/uninstall-linux.sh) removes it.
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/olympus2"
OLYMPUS_BUN="$DATA_DIR/runtime/bun"
export OLYMPUS_BUN
exec "$DATA_DIR/app/bin/olympus" "$@"
LAUNCHER
    chmod 755 "$LAUNCHER.next"
    mv -f "$LAUNCHER.next" "$LAUNCHER"
  fi

  # Add Olympus desktop launcher for Omarchy / desktop app menus (opens dashboard).
  APP_DIR="$XDG_DATA_HOME/applications"
  DESKTOP_FILE="$APP_DIR/ai.olympusplugin.Olympus.desktop"
  if [ ! -L "$DESKTOP_FILE" ] && { [ ! -e "$DESKTOP_FILE" ] || grep -qF 'X-Olympus-Managed=true' "$DESKTOP_FILE" 2>/dev/null; }; then
    mkdir -p "$APP_DIR"
    rm -f "$DESKTOP_FILE.next"
    cat > "$DESKTOP_FILE.next" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Olympus
Comment=Open the Olympus dashboard
Exec=xdg-open http://localhost:41900
Terminal=false
Categories=Utility;
X-Olympus-Managed=true
DESKTOP
    chmod 644 "$DESKTOP_FILE.next"
    mv -f "$DESKTOP_FILE.next" "$DESKTOP_FILE"
    if command -v update-desktop-database >/dev/null 2>&1; then
      update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
    fi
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
  say "Olympus is installed and running."
  say "Installed for your user without an administrator password."
  say ""
  say "Open http://localhost:41900 in your browser (or launch Olympus from your apps menu) to see your dashboard."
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
  say "You can see model download progress and check status anytime with: olympus status"
  say "To uninstall: $UNINSTALL_COMMAND"
}

main() {
  parse_args "$@"
  case "$OLYMPUS_VERSION$OLYMPUS_BUNDLE_NAME$OLYMPUS_SHA256$OLYMPUS_BYTES$BUN_VERSION$BUN_EXE_SHA256$BUN_GLIBC_MIN$WHATSAPP_BRIDGE_NAME$WHATSAPP_BRIDGE_SHA256" in
    *@*) die "this is the installer template, not a release." "Use the published installer: curl -fsSL https://olympusplugin.ai/install-linux.sh | sh" ;;
  esac
  printf '%s' "$OLYMPUS_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's release checksum is malformed."
  printf '%s' "$BUN_EXE_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's Bun checksum is malformed."
  printf '%s' "$WHATSAPP_BRIDGE_SHA256" | grep -Eq '^[0-9a-f]{64}$' || die "the installer's WhatsApp bridge checksum is malformed."
  printf '%s' "$WHATSAPP_BRIDGE_NAME" | grep -Eq '^olympus-whatsapp-bridge-[0-9a-f]{16}$' || die "the installer's WhatsApp bridge name is malformed."
  case "$OLYMPUS_BYTES" in ''|*[!0-9]*|0) die "the installer's release size is malformed." ;; esac

  say "Installing Olympus $OLYMPUS_VERSION for $(id -un 2>/dev/null || echo you) on Linux."
  say "It needs no administrator password and changes nothing outside your home folder."
  say "By installing Olympus you agree to its Terms (https://olympusplugin.ai/terms/)"
  say "and acknowledge its Privacy Policy (https://olympusplugin.ai/privacy/)."
  say "Olympus is provided as is, without warranty. Keep your own backups."
  say ""

  check_tools_and_prereqs
  check_session_and_linger

  DATA_DIR="$XDG_DATA_HOME/olympus2"
  APP="$DATA_DIR/app"
  RUNTIME="$DATA_DIR/runtime"
  BUN="$RUNTIME/bun"
  BINDIR="$DATA_DIR/bin"
  UNIT_PATH="$XDG_CONFIG_HOME/systemd/user/$UNIT_NAME"
  SWAP_STATE="$DATA_DIR/.install-swap"
  V1_MARKER="$DATA_DIR/.v1-migration-done"
  LOGDIR="$XDG_STATE_HOME/olympus2"
  LOG="$LOGDIR/install.log"
  RECEIPT_NAME=.olympus-release-sha256
  RUNTIME_LOCK_DIR="$XDG_RUNTIME_DIR/olympus2"
  LOCK="$RUNTIME_LOCK_DIR/install.lock"
  LOCKED=0
  WORK=""
  V1_MIGRATED=0
  V1_SIGNINS_COPIED=0
  V1_ROOT=""

  TXID=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  printf '%s' "$TXID" | grep -Eq '^[0-9a-f]{32}$' || die "a random transaction id could not be read from /dev/urandom."

  check_layout

  umask 077
  mkdir -p "$RUNTIME_LOCK_DIR"
  chmod 700 "$RUNTIME_LOCK_DIR"
  check_path "$LOCK"
  if [ -e "$LOCK" ]; then
    [ -f "$LOCK" ] && [ "$(stat -c %u "$LOCK")" = "$USER_ID" ] && [ "$(stat -c %a "$LOCK")" = 600 ] || die 'unsafe install lock.'
  fi

  mkdir -p "$XDG_CACHE_HOME"
  WORK=$(mktemp -d "$XDG_CACHE_HOME/olympus2-install.XXXXXX")
  chmod 700 "$WORK"
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  available=$(df -Pk "$WORK" | awk 'END {print $4}')
  [ "$available" -ge "$(( (OLYMPUS_BYTES * 4) / 1024 + 65536 ))" ] || die 'not enough free disk space to unpack the release.'

  # 1. Obtain and verify the platform bundle before changing anything.
  if [ -n "$LOCAL_BUNDLE" ]; then
    case "$LOCAL_BUNDLE" in /*) ;; *) die "--bundle path must be absolute: $LOCAL_BUNDLE" ;; esac
    check_path "$LOCAL_BUNDLE"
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

  # 2. Acquire exclusive flock and recover any interrupted upgrade.
  : > "$LOCK"
  chmod 600 "$LOCK"
  exec 9>"$LOCK"
  flock --nonblock 9 || die "another Olympus installer is running." "Wait for it to finish, then run this again."
  LOCKED=1

  mkdir -p "$DATA_DIR" "$LOGDIR"
  chmod 700 "$DATA_DIR" "$LOGDIR"
  check_layout
  rm -rf "$DATA_DIR"/.discard.*
  printf '\n== Olympus 2.0 Linux installer %s, %s\n' "$OLYMPUS_VERSION" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$LOG"
  recover_swap || die "an interrupted upgrade left $APP.previous that could not be put back." "Details may be in $LOG. Email $SUPPORT_EMAIL."

  # 3. Stop and disable Olympus 1.x if present.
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

  if [ -f "$APP/v2/scripts/olympus-cli.ts" ]; then
    stop_systemd_unit "$UNIT_NAME" || true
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

  # 6. If 1.x data exists and has not been migrated yet, migrate + verify + copy sign-ins now.
  run_v1_migration_if_needed

  # 7. Register olympus-v2.service, start Olympus, and verify `olympus status` returns ok.
  if ! start_v2_engine "$APP"; then
    if [ "$UPGRADE" = 1 ] && [ -d "$APP.previous" ]; then
      step "The new version did not start; restoring the previous version..."
      stop_systemd_unit "$UNIT_NAME" || true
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
