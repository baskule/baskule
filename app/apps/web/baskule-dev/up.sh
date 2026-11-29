#!/usr/bin/env bash
# baskule: hosted web mock loop. Starts the mock LLM (47702), optionally Vite (47701,
# MOCK_WEB=dev) and the mock Baskule front (47700). State and logs in baskule/.run/web-mock.
#   MOCK_WEB=dist ./up.sh   serve apps/web/dist (build it first with VITE_BASKULE_HOSTED=1)
#   MOCK_WEB=dev  ./up.sh   Vite dev server with HMR behind the mock
#   MOCK_BACKENDS=none      front-only manual checks; scripted sign-in journeys require t3
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WEB=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$WEB/../../.." && pwd)   # the umbrella checkout (app/ is vendored in it)
source "$ROOT/scripts/env.sh"
STATE=${MOCK_STATE_DIR:-$ROOT/.run/web-mock}
mkdir -p "$STATE/logs"
export MOCK_STATE_DIR=$STATE MOCK_WEB=${MOCK_WEB:-dist} MOCK_BACKENDS=${MOCK_BACKENDS:-t3}

start() { # name, command...
  local name=$1; shift
  if [[ -f $STATE/$name.pid ]] && kill -0 "$(cat "$STATE/$name.pid")" 2>/dev/null; then echo "$name already running"; return; fi
  # Own process group, so down.sh also stops the children (Vite, the T3 servers).
  setsid nice -n 10 "$@" > "$STATE/logs/$name.log" 2>&1 &
  echo $! > "$STATE/$name.pid"
  echo "started $name (pid $!)"
}

if [[ $MOCK_BACKENDS == t3 ]]; then
  start mock-llm node "$HERE/mock-llm.mjs"
fi
if [[ $MOCK_WEB == dev ]]; then
  (cd "$WEB" && VITE_BASKULE_HOSTED=1 PORT=47701 HOST=127.0.0.1 start vite "$WEB/../../node_modules/.bin/vp" dev --port 47701 --strictPort)
fi
start mock node "$HERE/mock-server.mjs"
for _ in $(seq 1 40); do
  if curl -s -o /dev/null http://127.0.0.1:47700/api/baskule/me; then break; fi
  sleep 0.5
done
echo "open http://127.0.0.1:47700  (logs: $STATE/logs)"
