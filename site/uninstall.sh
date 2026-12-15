#!/bin/sh
# Olympus 2.0 uninstaller for macOS.
#
#   curl -fsSL https://olympusplugin.ai/uninstall.sh | sh
#
# Removes what https://olympusplugin.ai/install.sh put on this Mac, for the
# user running it (no administrator password):
#   - stops Olympus with launchctl and removes its login item
#     (~/Library/LaunchAgents/ai.olympusplugin.engine.plist);
#   - removes the 2.0 app, previous app, Bun runtime, and bundled helper
#     binaries inside ~/Library/Application Support/Olympus2 while KEEPING all
#     user data (database, credentials, tokens, models, originals, settings);
#   - deletes ~/.local/bin/olympus when the installer wrote it, and the one
#     PATH line the installer added to ~/.zprofile or ~/.bash_profile.
#
# Uses only tools macOS ships: never runs the downloaded Bun or app.
set -eu

LAUNCHER_MARK='Written by the Olympus installer'
PATH_MARK='# Added by the Olympus installer'
# shellcheck disable=SC2016
PATH_LINE='export PATH="$HOME/.local/bin:$PATH" # Added by the Olympus installer'
LABEL=ai.olympusplugin.engine

say() { printf '%s\n' "$*"; }
step() { printf '  %s\n' "$*"; }
die() {
  printf '\nOlympus was not uninstalled: %s\n' "$1" >&2
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >&2; fi
  exit 1
}

leave_line() {
  step "Left $1 unchanged: $2"
  step "  To finish, delete this line from it yourself: $PATH_LINE"
}

remove_marked_line() {
  profile=$1
  if [ ! -e "$profile" ] && [ ! -L "$profile" ]; then return 0; fi
  found=0
  grep -qF "$PATH_MARK" "$profile" 2>/dev/null || found=$?
  case "$found" in
    0) ;;
    1) return 0 ;;
    *) leave_line "$profile" "it could not be read."; return 0 ;;
  esac
  if [ -L "$profile" ]; then
    leave_line "$profile" "it is a symbolic link."
    return 0
  fi
  if [ ! -f "$profile" ] || [ -z "$(find "$profile" -prune -user "$(id -u)" 2>/dev/null)" ]; then
    leave_line "$profile" "it is not a regular file of yours."
    return 0
  fi
  dir=$(dirname "$profile")
  if ! next=$(mktemp "$dir/.olympus-uninstall.XXXXXX" 2>/dev/null); then
    leave_line "$profile" "a new copy could not be written beside it."
    return 0
  fi
  kept=0
  if cp -p "$profile" "$next" 2>/dev/null; then
    grep -vF "$PATH_MARK" "$profile" > "$next" 2>/dev/null || kept=$?
  else
    kept=2
  fi
  total=$(grep -c '' "$profile" 2>/dev/null || true)
  marked=$(grep -cF "$PATH_MARK" "$profile" 2>/dev/null || true)
  left=$(grep -c '' "$next" 2>/dev/null || true)
  for count in "$total" "$marked" "$left"; do
    case "$count" in ''|*[!0-9]*) kept=2 ;; esac
  done
  if [ "$kept" -gt 1 ] || grep -qF "$PATH_MARK" "$next" 2>/dev/null || [ "$((left + marked))" != "$total" ]; then
    rm -f "$next"
    leave_line "$profile" "the new copy did not check out."
    return 0
  fi
  if ! mv -f "$next" "$profile"; then
    rm -f "$next"
    leave_line "$profile" "it could not be replaced."
    return 0
  fi
  step "Removed the Olympus PATH line from $profile."
}

stop_agent() {
  target="gui/$(id -u)/$LABEL"
  launchctl bootout "$target" >/dev/null 2>&1 || true
  tries=0
  while :; do
    printed=0
    launchctl print "$target" >/dev/null 2>&1 || printed=$?
    case "$printed" in 113|3) return 0 ;; esac
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || break
    [ "$tries" -ne 2 ] || step "Stopping Olympus (this can take up to 30 seconds)..."
    sleep 1
  done
  die "Olympus could not be stopped, so nothing was removed." "launchctl still reports $target (status $printed). Restart the Mac, then run this again, or email support@olympusplugin.ai."
}

main() {
  [ "$(uname -s)" = "Darwin" ] || die "this uninstaller is for macOS."
  [ "$(id -u)" != "0" ] \
    || die "it was run as root (for example with sudo)." "Run it again as yourself, without sudo."
  if [ -z "${HOME:-}" ] || [ ! -d "$HOME" ]; then die "your home folder (\$HOME) was not found."; fi

  DATA_DIR="$HOME/Library/Application Support/Olympus2"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  LOGDIR="$HOME/Library/Logs/Olympus"
  LAUNCHER="$HOME/.local/bin/olympus"

  say "Uninstalling Olympus 2.0 from this Mac."
  if [ -e "$PLIST" ] && [ ! -L "$PLIST" ] && [ ! -f "$PLIST" ]; then
    die "$PLIST is not a file, so nothing was removed." "Move it aside, then run this again."
  fi

  # 1. Stop the per-user LaunchAgent and remove its plist.
  stop_agent
  if [ -e "$PLIST" ] || [ -L "$PLIST" ]; then
    rm -f "$PLIST"
    step "Stopped Olympus and removed its login item ($PLIST)."
  else
    step "Olympus is not running."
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

  # 3. Remove the installer-owned command and PATH line.
  if [ ! -L "$LAUNCHER" ] && [ -f "$LAUNCHER" ] && grep -qF "$LAUNCHER_MARK" "$LAUNCHER" 2>/dev/null; then
    rm -f "$LAUNCHER"
    step "Deleted the olympus command ($LAUNCHER)."
  fi
  remove_marked_line "$HOME/.zprofile"
  remove_marked_line "$HOME/.bash_profile"

  say ""
  say "Olympus is uninstalled. Your data and settings are still on this Mac:"
  seen=''
  for kept in \
    "$DATA_DIR" \
    "$LOGDIR" \
    "$HOME/.local/share/olympus-v1-backup" \
    "$HOME/.local/share/openclaw/olympus" \
    "$HOME/.local/share/olympus" \
    "$HOME/.config/olympus" \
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
