#!/usr/bin/env bash
# Runs the full Test 4 judge-rate measurement against Delphi (600 windows), then
# publishes the validated JSON to olympus-ops. Intended to run under overnight-job.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${M0_JUDGE_OUT:-$HOME/m0-judge-rate-out}"
OPS="$HOME/Code/olympus-ops"
DEST_REL="docs/v2/m0-results/test-4-rate-delphi.json"

bun "$HERE/judge-rate.ts" "$OUT" 200

cd "$OPS"
git pull --rebase --autostash
mkdir -p "$(dirname "$DEST_REL")"
cp "$OUT/4-rate-delphi.json" "$DEST_REL"
git add "$DEST_REL"
git commit -m "M0 test 4: judge rate on Delphi, 600 windows" -- "$DEST_REL"
git push || { git pull --rebase --autostash && git push; }
