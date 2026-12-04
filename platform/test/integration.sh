#!/usr/bin/env bash
# Worker + ControlCell with an echo SpaceCell and disposable storage.
set -euo pipefail
ONLY=
if [ "$#" -gt 0 ]; then
  if [ "$#" -ne 2 ] || [ "$1" != --only ] || [ "$2" != transcriptions ]; then
    echo "Usage: test/integration.sh [--only transcriptions]" >&2
    exit 2
  fi
  ONLY=$2
fi
D=$(cd "$(dirname "$0")/.." && pwd)
cd "$D"
source "$D/../scripts/env.sh"
WORKERD=$D/../scripts/workerd.sh
PORT=${PORT:-47620}
APP=$D/test/.run/app
STATE=$APP/state
base=http://127.0.0.1:$PORT
if [[ -n $(ss -H -ltnp "sport = :$PORT") ]]; then
  ss -H -ltnp "sport = :$PORT" >&2
  exit 1
fi
rm -rf "$APP"
mkdir -p "$STATE"
BASKULE_ENTRY=test/integration/entry.ts BASKULE_OUT="$APP" nice -n 10 node scripts/build.mjs
export SETUP_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
export AUTH_RATE_LIMIT=0 PUBLIC_ORIGINS=http://allowed.test:47090

PID=
start() {
  (cd "$APP"; exec "$WORKERD" serve --experimental "$APP/config.capnp" --socket-addr "http=127.0.0.1:$PORT" \
    --directory-path "do-storage=$STATE") >> "$D/test/.run/workerd.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do
    curl -fsS -o /dev/null "$base/" && return 0
    kill -0 "$PID" 2>/dev/null || { tail -30 "$D/test/.run/workerd.log"; return 1; }
    sleep 0.5
  done
  echo "workerd did not start" >&2
  return 1
}
stop() { [ -n "$PID" ] && kill $PID 2>/dev/null && wait $PID 2>/dev/null || true; PID=; }
trap stop EXIT
: > "$D/test/.run/workerd.log"
start
if [ -n "$ONLY" ]; then
  node test/integration/run.mjs "$base" phase1 --only "$ONLY"
else
  node test/integration/run.mjs "$base" phase1
  stop
  start
  node test/integration/run.mjs "$base" phase2
  stop
  node test/integration/oidc.mjs "$APP" "$base" "$WORKERD"
  rm -rf "$STATE"
  mkdir -p "$STATE"
  AUTH_CONFIG='{"mode":"anonymous"}' start
  node test/integration/run.mjs "$base" anonymous
fi
stop
[ "${KEEP:-0}" = 1 ] || rm -rf "$STATE"
echo "integration: OK"
