#!/bin/sh
# Olympus 2.0 uninstaller for Linux.
#
#   curl -fsSL https://olympusplugin.ai/uninstall-linux.sh | sh
#
# Removes what https://olympusplugin.ai/install-linux.sh put on this computer,
# for the user running it (no administrator password):
#   - stops and disables olympus-v2.service and removes its unit file;
#   - removes the 2.0 app, previous app, Bun runtime, and bundled helper
#     binaries inside ${XDG_DATA_HOME:-$HOME/.local/share}/olympus2 while
#     KEEPING all user data (database, credentials, tokens, models, settings);
#   - removes ~/.local/bin/olympus (when written by the installer) and the
#     managed desktop app launcher.
#
# Uses only operating-system tools: never runs the downloaded Bun or app.
set -eu

LAUNCHER_MARK='Written by the Olympus installer'
UNIT_NAME=olympus-v2.service

say() { printf '%s\n' "$*"; }
step() { printf '  %s\n' "$*"; }
die() {
  printf '\nOlympus was not uninstalled: %s\n' "$1" >&2
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >&2; fi
  exit 1
}

stop_unit() {
  systemctl --user disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
  tries=0
  while :; do
    state=$(systemctl --user show "$UNIT_NAME" --property=ActiveState --value 2>/dev/null || echo inactive)
    case "$state" in inactive|failed|'') return 0 ;; esac
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || break
    [ "$tries" -ne 2 ] || step "Stopping Olympus (this can take up to 30 seconds)..."
    sleep 1
  done
  die "$UNIT_NAME could not be stopped, so nothing was removed." "Stop it with: systemctl --user stop $UNIT_NAME, then run this again."
}

main() {
  [ "$(uname -s)" = Linux ] || die "this uninstaller is for Linux."
  [ "$(id -u)" != "0" ] \
    || die "it was run as root (for example with sudo)." "Run it again as yourself, without sudo."
  if [ -z "${HOME:-}" ] || [ ! -d "$HOME" ]; then die "your home directory (\$HOME) was not found."; fi

  XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
  XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
  XDG_STATE_HOME=${XDG_STATE_HOME:-$HOME/.local/state}

  DATA_DIR="$XDG_DATA_HOME/olympus2"
  LOGDIR="$XDG_STATE_HOME/olympus2"
  UNIT_PATH="$XDG_CONFIG_HOME/systemd/user/$UNIT_NAME"
  LAUNCHER="$HOME/.local/bin/olympus"
  DESKTOP_FILE="$XDG_DATA_HOME/applications/ai.olympusplugin.Olympus.desktop"

  say "Uninstalling Olympus 2.0 from this computer."
  if [ -e "$UNIT_PATH" ] && [ ! -L "$UNIT_PATH" ] && [ ! -f "$UNIT_PATH" ]; then
    die "$UNIT_PATH is not a file, so nothing was removed." "Move it aside, then run this again."
  fi

  # 1. Stop, disable, and remove the systemd user unit.
  if command -v systemctl >/dev/null 2>&1; then
    stop_unit
  fi
  if [ -e "$UNIT_PATH" ] || [ -L "$UNIT_PATH" ]; then
    rm -f "$UNIT_PATH"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    step "Stopped Olympus and removed $UNIT_PATH."
  else
    step "Olympus 2.0 service is not installed."
  fi

  # 2. Remove ONLY the installed app, runtime, and installer machinery inside
  #    DATA_DIR; never delete user data (olympus.db, credentials, models, etc.).
  if [ ! -L "$DATA_DIR" ] && [ -d "$DATA_DIR" ]; then
    removed_any=0
    for sub in app app.previous app.next app.failed runtime; do
      if [ -e "$DATA_DIR/$sub" ] || [ -L "$DATA_DIR/$sub" ]; then
        rm -rf "${DATA_DIR:?}/$sub"
        removed_any=1
      fi
    done
    if [ -d "$DATA_DIR/bin" ] && [ ! -L "$DATA_DIR/bin" ]; then
      rm -f "$DATA_DIR/bin/olympus-whatsapp-bridge" "$DATA_DIR/bin/telegram-telethon-reader.py"
      rmdir "$DATA_DIR/bin" 2>/dev/null || true
      removed_any=1
    fi
    rm -rf "$DATA_DIR"/.discard.* "$DATA_DIR/.install-lock" "$DATA_DIR/.install-swap"
    if [ "$removed_any" = 1 ]; then
      step "Removed the Olympus 2.0 app and runtime from $DATA_DIR (kept your data)."
    fi
  fi

  # 3. Remove the installer-owned command and desktop launcher.
  if [ ! -L "$LAUNCHER" ] && [ -f "$LAUNCHER" ] && grep -qF "$LAUNCHER_MARK" "$LAUNCHER" 2>/dev/null; then
    rm -f "$LAUNCHER"
    step "Deleted the olympus command ($LAUNCHER)."
  fi
  if [ ! -L "$DESKTOP_FILE" ] && [ -f "$DESKTOP_FILE" ] && grep -qF 'X-Olympus-Managed=true' "$DESKTOP_FILE" 2>/dev/null; then
    rm -f "$DESKTOP_FILE"
    if command -v update-desktop-database >/dev/null 2>&1; then
      update-desktop-database "$(dirname "$DESKTOP_FILE")" >/dev/null 2>&1 || true
    fi
    step "Removed the Olympus desktop launcher ($DESKTOP_FILE)."
  fi

  say ""
  say "Olympus is uninstalled. Your data and settings are still on this computer:"
  seen=''
  for kept in \
    "$DATA_DIR" \
    "$LOGDIR" \
    "$XDG_DATA_HOME/olympus-v1-backup" \
    "$XDG_DATA_HOME/olympus" \
    "$XDG_DATA_HOME/openclaw/olympus" \
    "$XDG_CONFIG_HOME/olympus" \
    "$HOME/.olympus"; do
    case "$seen" in *"|$kept|"*) continue ;; esac
    seen="$seen|$kept|"
    if [ -e "$kept" ]; then say "  $kept"; fi
  done
  say ""
  say "Reinstalling Olympus picks up your 2.0 data again."
  say "To delete all Olympus 2.0 data permanently, remove: $DATA_DIR"
  say "To disconnect an AI app, remove Olympus in that app."
}

main "$@"
