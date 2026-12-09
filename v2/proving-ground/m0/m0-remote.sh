#!/usr/bin/env bash
# Runs on test-omarchy as root (via sudo). Usage: m0-remote.sh <test> [synthetic-data-dir] [KEY=VALUE ...]
# KEY=VALUE arguments (M0_* knobs only) are passed into the sandboxed run's environment.
# Data tests run as user proving with no network on a fresh writable snapshot of v1-master.
# Test output stays in /home/proving/results/<test>/ ; only the exit code and validator verdict print here.
set -uo pipefail
t="$1"; shift; synth=""; extra=()
for a in "$@"; do
  if [[ "$a" == M0_*=* ]]; then extra+=(-E "$a"); elif [[ -z "$synth" ]]; then synth="$a"; fi
done
P=/home/proving
PGURL='postgresql://postgres@localhost/m0?host=/run/m0pg'

start_pg() {
  install -d -m 777 /run/m0pg
  docker rm -f m0pg >/dev/null 2>&1; docker volume rm m0pg-data >/dev/null 2>&1
  docker run -d -q --name m0pg --network none -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=m0 \
    -v m0pg-data:/var/lib/postgresql/data -v /run/m0pg:/var/run/postgresql pgvector/pgvector:pg17 >/dev/null
  for _ in $(seq 1 120); do
    docker logs m0pg 2>&1 | grep -q "PostgreSQL init process complete" && \
      docker exec m0pg psql -qtA -U postgres -d m0 -c 'CREATE EXTENSION IF NOT EXISTS vector' >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "pg: did not start"; return 1
}
stop_pg() { docker rm -f m0pg >/dev/null 2>&1; docker volume rm m0pg-data >/dev/null 2>&1; true; }

out="$P/results/$t"
if [[ -n "$synth" ]]; then data="$synth"; out="$P/results/smoke-$t"; else data="$P/data/snap-$t"; fi
rm -rf "$out"; install -d -o proving -g proving -m 700 "$out"
if [[ -z "$synth" ]]; then
  btrfs subvolume delete "$data" >/dev/null 2>&1
  btrfs subvolume snapshot "$P/data/v1-master" "$data" >/dev/null || { echo "$t: snapshot failed"; exit 1; }
fi
pg=0; if [[ "$t" == 2a || "$t" == 2a-readers || "$t" == 2b ]]; then start_pg && pg=1; fi
start=$(date +%s)
systemd-run --wait --pipe --quiet --uid=proving --gid=proving \
  -p PrivateNetwork=yes -p UMask=0077 -p WorkingDirectory=$P \
  -E PATH=/opt/m0/bun/bin:/opt/m0/node/bin:/usr/bin -E HOME=$P -E TMPDIR=$P/tmp \
  -E XDG_RUNTIME_DIR=/run/user/1003 -E DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1003/bus \
  -E M0_PG_URL="$([[ $pg == 1 ]] && echo "$PGURL")" \
  -E M0_LLAMA_SERVER_BIN=/opt/m0/llama/llama-server -E M0_RERANKER_GGUF=/opt/m0/models/qwen3-reranker-0.6b-q8_0.gguf \
  "${extra[@]}" \
  /opt/m0/harness/run.sh "$t" "$data" "$out" >"$out/run.out" 2>&1 < /dev/null
rc=$?
chown proving:proving "$out/run.out"
[[ $pg == 1 ]] && stop_pg
[[ -z "$synth" ]] && btrfs subvolume delete "$data" >/dev/null
rm -rf $P/tmp/m0-* 2>/dev/null
if [[ -s "$out/$t.json" ]] && runuser -u proving -- env PATH=/opt/m0/bun/bin:/usr/bin /opt/m0/harness/run.sh validate "$t" "$out/$t.json" >/dev/null 2>&1; then v=VALID; else v=INVALID; fi
echo "$t: rc=$rc $v pg=$pg secs=$(( $(date +%s) - start ))"
