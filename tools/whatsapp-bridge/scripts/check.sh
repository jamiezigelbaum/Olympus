#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

ERRCHECK_BIN="$(go env GOPATH)/bin/errcheck"

if ! command -v "$ERRCHECK_BIN" >/dev/null 2>&1; then
  go install github.com/kisielk/errcheck@v1.30.0
fi

"$ERRCHECK_BIN" -blank -ignoretests -exclude config/errcheck-exclude.txt ./...
go vet ./...
go test -count=1 ./...
