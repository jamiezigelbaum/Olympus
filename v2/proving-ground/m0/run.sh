#!/usr/bin/env bash
set -euo pipefail

# Single entry point for Milestone 0 proving-ground data tests.
# Usage:
#   run.sh <test> <data-dir> <out-dir>
#   run.sh validate <test-id> <json-file>
#   run.sh validate-self-test
#
# Supported <test>:
#   generate | 1a | 1a-prep | 1b | 2a | 2a-readers | 2a-layout | 2b | 2b-kill9 | 4 | 7 | 8 | 11 | 11-writers | 12 | all
#
# Works on Linux x86-64 and macOS arm64. Never calls v1 store code.
# Every test validates its JSON output against its strict Rule-2 schema
# before writing <out-dir>/<test>.json.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <test|validate|validate-self-test> [args...]" >&2
  exit 2
fi

CMD="$1"
shift

if [[ "$CMD" == "validate-self-test" ]]; then
  exec bun "$SCRIPT_DIR/lib/validate.ts" --self-test
fi

if [[ "$CMD" == "validate" ]]; then
  if [[ $# -ne 2 ]]; then
    echo "Usage: $0 validate <test-id> <json-file>" >&2
    exit 2
  fi
  exec bun "$SCRIPT_DIR/lib/validate.ts" "$1" "$2"
fi

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <test> <data-dir> <out-dir>" >&2
  exit 2
fi

DATA_DIR="$1"
OUT_DIR="$2"
mkdir -p "$OUT_DIR" "$OUT_DIR/logs"

run_one() {
  local test_id="$1"
  local script=""
  case "$test_id" in
    generate) script="$SCRIPT_DIR/generate.ts" ;;
    1a) script="$SCRIPT_DIR/tests/test-1a.ts" ;;
    1a-prep) script="$SCRIPT_DIR/tests/test-1a-prep.ts" ;;
    1b) script="$SCRIPT_DIR/tests/test-1b.ts" ;;
    2a) script="$SCRIPT_DIR/tests/test-2a.ts" ;;
    2a-readers) script="$SCRIPT_DIR/tests/test-2a-readers.ts" ;;
    2a-layout) script="$SCRIPT_DIR/tests/test-2a-layout.ts" ;;
    2b) script="$SCRIPT_DIR/tests/test-2b.ts" ;;
    4)  script="$SCRIPT_DIR/tests/test-4.ts" ;;
    7)  script="$SCRIPT_DIR/tests/test-7.ts" ;;
    8)  script="$SCRIPT_DIR/tests/test-8.ts" ;;
    11) script="$SCRIPT_DIR/tests/test-11.ts" ;;
    11-writers) script="$SCRIPT_DIR/tests/test-11-writers.ts" ;;
    2b-kill9) script="$SCRIPT_DIR/tests/test-2b-kill9.ts" ;;
    *)
      echo "Unknown test: $test_id" >&2
      return 2
      ;;
  esac

  bun "$script" "$DATA_DIR" "$OUT_DIR"
  bun "$SCRIPT_DIR/lib/validate.ts" "$test_id" "$OUT_DIR/$test_id.json"
}

if [[ "$CMD" == "all" ]]; then
  for t in 1a 1b 2a 2b 4 7 8 11; do
    echo "=== Running M0 test $t ==="
    run_one "$t"
  done
  exit 0
fi

run_one "$CMD"
