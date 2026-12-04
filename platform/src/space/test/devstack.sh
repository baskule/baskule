#!/usr/bin/env bash
# Starts (or stops) the SpaceCell test stack by hand, for debugging: fake LLM :47551, fake
# computerd :47552, workerd on the harness :47550. `./devstack.sh start [--clean]` / `./devstack.sh stop`.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../../../.." && pwd); RUN=$D/.run; mkdir -p "$RUN"
source "$ROOT/scripts/env.sh"
build_harness() {
  BASKULE_COMPONENT=space BASKULE_ENTRY=src/space/test/harness/entry.ts BASKULE_OUT="$RUN/app" node "$ROOT/platform/scripts/build.mjs"
}
case "${1:-}" in
  build) build_harness ;;
  start)
    if [[ -n $(ss -H -ltnp "( sport >= :47550 and sport <= :47552 )") ]]; then
      ss -H -ltnp "( sport >= :47550 and sport <= :47552 )" >&2
      exit 1
    fi
    build_harness
    setsid node "$ROOT/platform/dev/fake-llm/server.mjs" --port 47551 >> "$RUN/fake-llm.log" 2>&1 & echo $! > "$RUN/fake-llm.pid"
    setsid node "$D/fake-computerd.mjs" --port 47552 --root "$RUN/computers" >> "$RUN/computerd.log" 2>&1 & echo $! > "$RUN/computerd.pid"
    if [[ ${2:-} == --clean ]]; then rm -rf "$RUN/app/state"; fi
    mkdir -p "$RUN/app/state"
    TEST_PRODUCT_SETTINGS=$(node -p 'require(process.argv[1]).TEST_PRODUCT_SETTINGS' "$D/harness/vars.json") \
      COMPUTERD_URL=http://127.0.0.1:47552 COMPUTERD_TOKEN=test-computerd-token PUBLIC_ORIGINS=http://127.0.0.1:47550 \
      setsid "$ROOT/scripts/workerd.sh" serve --experimental "$RUN/app/config.capnp" --socket-addr http=127.0.0.1:47550 \
      --directory-path "do-storage=$RUN/app/state" >> "$RUN/workerd.log" 2>&1 & echo $! > "$RUN/workerd.pid"
    for _ in $(seq 1 120); do curl -sf -o /dev/null http://127.0.0.1:47550/ && break; sleep 1; done; echo "up" ;;
  stop)
    for f in workerd fake-llm computerd; do [ -f "$RUN/$f.pid" ] && kill "$(cat "$RUN/$f.pid")" 2>/dev/null || true; rm -f "$RUN/$f.pid"; done; echo "stopped" ;;
  *) echo "usage: $0 start [--clean] | stop"; exit 2 ;;
esac
