#!/usr/bin/env bash
# Publishes the olympusplugin.ai static site to the relay host.
#
#   site/deploy/deploy.sh --version <semver>            # copy site/ (minus deploy/) to the host
#   site/deploy/deploy.sh --version <semver> --dry-run  # show what would change, copy nothing
#
# --version is required and has no default: it is the release the served
# installers must pin, and both installer checks below refuse any other.
#
# The site includes the Mac installer: site/install.sh and the release tarball
# under site/releases/<version>/, both written by
# `bun scripts/publish-release-to-site.ts` and never committed. This script
# refuses to publish unless `publish-release-to-site.ts --check` passes (the
# served installer is the template rendered with its pins, and the tarball it
# pins is present with that SHA-256), and it uploads releases/ before the rest
# so the live install.sh never names a tarball the host does not have yet.
#
# Overrides: SITE_SSH_TARGET (default relayadmin@188.245.18.84),
#            SITE_SSH_KEY    (default ~/.ssh/id_ed25519_olympus_relay),
#            SITE_REMOTE_DIR (default /srv/olympus-site).
#
# The remote directory must exist and be writable by the SSH user. Serving it
# is Caddy's job (site/deploy/Caddyfile.site); this script does not touch
# Caddy's configuration.
set -euo pipefail

TARGET="${SITE_SSH_TARGET:-relayadmin@188.245.18.84}"
KEY="${SITE_SSH_KEY:-$HOME/.ssh/id_ed25519_olympus_relay}"
REMOTE_DIR="${SITE_REMOTE_DIR:-/srv/olympus-site}"
SITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DRY_RUN=()
VERSION=""
usage() { echo "Usage: $0 --version <semver> [--dry-run]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=(--dry-run); shift ;;
    --version) [ $# -ge 2 ] && [ -n "$2" ] || usage; VERSION="$2"; shift 2 ;;
    *) usage ;;
  esac
done
if [ -z "$VERSION" ]; then
  echo "Refusing to publish: name the release the site must serve with --version <semver>." >&2
  usage
fi

if [ ! -f "$SITE_DIR/index.html" ]; then
  echo "No index.html in $SITE_DIR; refusing to publish." >&2
  exit 1
fi
# Films are not in Git (site/media/.gitignore): a checkout without them would
# publish a broken poster and a 404 after Play, and --delete would remove the
# host's copies. Every /media/ file a page names, and the .mp4 and poster of
# every data-film, must be here.
missing=()
while IFS= read -r ref; do
  case "$ref" in
    data-film=*) name="${ref#data-film=\"}"; name="${name%\"}"
      set -- "/media/$name.mp4" "/media/$name-poster.jpg" ;;
    *) set -- "$ref" ;;
  esac
  for path in "$@"; do
    [ -s "$SITE_DIR$path" ] || missing+=("$path")
  done
done < <(grep -rhoE 'data-film="[^"]+"|/media/[A-Za-z0-9._-]+' --include='*.html' "$SITE_DIR" | sort -u)
if [ ${#missing[@]} -gt 0 ]; then
  echo "Refusing to publish: missing $(printf '%s\n' "${missing[@]}" | sort -u | tr '\n' ' ')(copy the films from the Olympus Brand folder into site/media/)." >&2
  exit 1
fi
if ! bun "$SITE_DIR/../scripts/publish-release-to-site.ts" --check --version "$VERSION"; then
  echo "Refusing to publish: run bun scripts/publish-release-to-site.ts first." >&2
  exit 1
fi
# The Linux installer is a build product too (gitignored): when a page offers
# it, it must be here and check out, or --delete would leave every Omarchy
# install command a 404.
if grep -rqF '/install-linux.sh' --include='*.html' "$SITE_DIR" &&
   ! bun "$SITE_DIR/../scripts/publish-release-to-site.ts" --linux --check --version "$VERSION"; then
  echo "Refusing to publish: the site offers install-linux.sh; run bun scripts/publish-release-to-site.ts --linux --artifact <artifact> first." >&2
  exit 1
fi
# Update now (#1063) runs only an installer with a signed release manifest
# beside it. Once the engine ships the release key, every rendered installer
# here must carry one that verifies.
if ! bun "$SITE_DIR/../scripts/sign-release-manifest.ts" --check; then
  echo "Refusing to publish: sign the installers with bun scripts/sign-release-manifest.ts site/install.sh (and site/install-linux.sh)." >&2
  exit 1
fi
# The CSP allows inline scripts only by hash. A scene edited without its hash
# renders as an empty card on the live site (15 Dec 2026). The relay deploy
# (connect-relay/deploy/deploy.sh), not this script, installs Caddyfile.site.
if ! (cd "$SITE_DIR/.." && bun test test/site-csp.test.ts); then
  echo "Refusing to publish: update the script-src hashes in site/deploy/Caddyfile.site; connect-relay/deploy/deploy.sh installs it on the host." >&2
  exit 1
fi

SSH_CMD="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes"
echo "Publishing $SITE_DIR to $TARGET:$REMOTE_DIR"
# Releases first, without --delete, so the tarball is live before the
# install.sh that pins it. Published releases are never deleted
# automatically: the rest of the site is synced with --delete, but releases/
# is excluded from it, so a release this checkout no longer has stays
# downloadable (an installer someone saved still pins it). Remove one on the
# host by hand when it must go.
rsync -rlt --itemize-changes ${DRY_RUN[@]+"${DRY_RUN[@]}"} \
  --exclude '.*' \
  -e "$SSH_CMD" \
  "$SITE_DIR/releases/" "$TARGET:$REMOTE_DIR/releases/"
rsync -rlt --delete --itemize-changes ${DRY_RUN[@]+"${DRY_RUN[@]}"} \
  --exclude '/deploy/' \
  --exclude '/releases/' \
  --exclude '.*' \
  -e "$SSH_CMD" \
  "$SITE_DIR/" "$TARGET:$REMOTE_DIR/"
# macOS ships openrsync, which has no --chmod: set modes on the host instead.
if [ ${#DRY_RUN[@]} -eq 0 ]; then
  $SSH_CMD "$TARGET" \
    "find '$REMOTE_DIR' -type d -exec chmod 755 {} + && find '$REMOTE_DIR' -type f -exec chmod 644 {} +"
fi
echo "Done."
