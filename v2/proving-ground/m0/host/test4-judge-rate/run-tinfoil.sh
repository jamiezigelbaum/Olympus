#!/usr/bin/env bash
# Test 4 Tinfoil arm (600 windows through decision-medium), then publishes the
# validated JSON to olympus-ops. Intended to run under overnight-job.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${M0_JUDGE_OUT:-$HOME/m0-judge-rate-tinfoil-out}"
OPS="$HOME/Code/olympus-ops"
DEST_REL="docs/v2/m0-results/test-4-rate-tinfoil.json"

TINFOIL_API_KEY="$(secret get tinfoil-api-key)" bun "$HERE/judge-rate-tinfoil.ts" "$OUT" "${M0_WINDOWS_PER_SIZE:-200}"

cd "$OPS"
git pull --rebase --autostash
mkdir -p "$(dirname "$DEST_REL")"
cp "$OUT/4-rate-tinfoil.json" "$DEST_REL"
git add "$DEST_REL"
git commit -m "M0 test 4: judge rate on Tinfoil Decision medium, 600 windows" -- "$DEST_REL"
git push || { git pull --rebase --autostash && git push; }
