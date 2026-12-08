#!/usr/bin/env bash
# Agent runner dev stack (ports 47650-47699), independent of the live stack:
#   47650  workerd, harness app (test/harness: the merged SpaceCell with embedded Pi + a routing
#          Worker), state in test/.run/app/state
#   47651  fake LLM (platform/dev/fake-llm, requires the bearer key "fake-llm-key": proves the key path)
#   47652  computerd from source (computerd/src/main.ts), the real API, IDLE_MINUTES=${IDLE_MINUTES:-3}
#
#   AGENT_PORT_BASE=47650         workerd, fake LLM, and computerd use consecutive ports
#   ./devstack.sh start [--clean]   build the harness, start everything
#   ./devstack.sh restart-workerd     restart workerd only (persistence checks; same state dir)
#   ./devstack.sh reload            rebuild the harness and restart workerd (after a code change)
#   ./devstack.sh stop              stop workerd, fake LLM, computerd
#   ./devstack.sh down              stop all processes
#   REAL_LLM=1 ./devstack.sh start  use explicit REAL_LLM_BASE_URL, REAL_LLM_MODEL, REAL_LLM_PROVIDER,
#                                   REAL_LLM_API_KEY. Requires authorization for paid model checks.
#   REAL_LLM_PROVIDER: openai, anthropic, mistral, opencode or custom (BASKULE_AI_PROVIDERS).
set -euo pipefail
# Keep the provider key out of build, computerd and workerd child environments.
export -n REAL_LLM_API_KEY
T=$(cd "$(dirname "$0")" && pwd)
P=$(cd "$T/../../.." && pwd)          # platform/
ROOT=$(cd "$P/.." && pwd)
RUN=$T/.run
mkdir -p "$RUN"
source "$ROOT/scripts/env.sh"
WORKERD_LAUNCHER=$ROOT/scripts/workerd.sh
CD_TOKEN=dev-computerd-token-0123456789
AGENT_PORT=${AGENT_PORT_BASE:-47650}
LLM_PORT=$((AGENT_PORT + 1))
COMPUTERD_PORT=$((AGENT_PORT + 2))
PORTS_FILTER="( sport = :$AGENT_PORT or sport = :$LLM_PORT or sport = :$COMPUTERD_PORT )"
INSTANCE="loop-agent-$(printf "%s" "$ROOT" | sha256sum | cut -c1-8)"

# Validate paid-provider configuration before starting processes or rebuilding the harness.
if [[ "${REAL_LLM:-0}" = 1 && ( "${1:-}" = start || "${1:-}" = reload ) ]]; then
  for name in REAL_LLM_BASE_URL REAL_LLM_MODEL REAL_LLM_PROVIDER REAL_LLM_API_KEY; do
    if [[ -z "${!name:-}" ]]; then
      echo "REAL_LLM=1 requires $name; set REAL_LLM_BASE_URL, REAL_LLM_MODEL, REAL_LLM_PROVIDER and REAL_LLM_API_KEY explicitly." >&2
      exit 1
    fi
  done
  export REAL_LLM_BASE_URL REAL_LLM_MODEL REAL_LLM_PROVIDER
fi

pidkill() {
  local pid cwd
  [[ -f $RUN/$1.pid ]] || return 0
  pid=$(cat "$RUN/$1.pid")
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
  if [[ $cwd == "$ROOT" || $cwd == "$ROOT/"* ]]; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 60); do
      [[ $(readlink "/proc/$pid/cwd" 2>/dev/null || true) != "$cwd" ]] && break
      sleep 0.1
    done
  fi
  rm -f "$RUN/$1.pid"
}
wait_http() { for _ in $(seq 1 "${2:-120}"); do curl -sf -o /dev/null "$1" && return 0; sleep 1; done; echo "timeout waiting for $1" >&2; return 1; }


build_harness() {
  local out=$RUN/app
  mkdir -p "$out"
  (cd "$P" && BASKULE_COMPONENT=agent BASKULE_ENTRY=src/agent/test/harness/entry.ts BASKULE_OUT="$out" nice -n 10 node scripts/build.mjs)
  local llm_url="http://127.0.0.1:$LLM_PORT/v1" model=fake-model settings='{}'
  if [ "${REAL_LLM:-0}" = 1 ]; then llm_url=$REAL_LLM_BASE_URL model=$REAL_LLM_MODEL; fi
  REAL_LLM_API_KEY="${REAL_LLM_API_KEY:-}" node -e '
    const [out, url, model, settings, token, configPath, computerUrl, pluginOrigin] = process.argv.slice(1);
    const vars = JSON.parse(require("fs").readFileSync(configPath, "utf8"));
    const product = JSON.parse(vars.TEST_PRODUCT_SETTINGS);
    product.ai.baseUrl = url; product.ai.model.id = model; product.ai.model.settings = JSON.parse(settings);
    if (process.env.REAL_LLM === "1") { product.ai.providerId = process.env.REAL_LLM_PROVIDER; product.apiKey = process.env.REAL_LLM_API_KEY; }
    Object.assign(vars, { TEST_PRODUCT_SETTINGS: JSON.stringify(product), COMPUTERD_TOKEN: token, COMPUTERD_URL: computerUrl, TEST_PLUGIN_ORIGIN: pluginOrigin });
    require("fs").writeFileSync(out + "/vars.json", JSON.stringify(vars, null, 2), { mode: 0o600 });
  ' "$out" "$llm_url" "$model" "$settings" "$CD_TOKEN" "$T/harness/vars.json" "http://127.0.0.1:$COMPUTERD_PORT" "http://127.0.0.1:$AGENT_PORT"
}

start_workerd() {
  local app=$RUN/app
  if [[ ${1:-} == --clean ]]; then rm -rf "$app/state"; fi
  mkdir -p "$app/state"
  (
    cd "$app"
    while IFS= read -r -d '' binding; do export "$binding"; done < <(
      node -e 'for (const [k,v] of Object.entries(require("./vars.json"))) process.stdout.write(k+"="+v+"\0")'
    )
    exec setsid "$WORKERD_LAUNCHER" serve --experimental config.capnp \
      --socket-addr "http=127.0.0.1:$AGENT_PORT" --directory-path "do-storage=$app/state"
  ) >> "$RUN/workerd.log" 2>&1 < /dev/null & echo $! > "$RUN/workerd.pid"
  wait_http "http://127.0.0.1:$AGENT_PORT/" 180
}

case "${1:-}" in
  start)
    if [[ -n $(ss -H -ltnp "$PORTS_FILTER") ]]; then
      ss -H -ltnp "$PORTS_FILTER" >&2
      exit 1
    fi
    if [ "${REAL_LLM:-0}" != 1 ]; then
      FAKE_LLM_KEY=fake-llm-key setsid node "$P/dev/fake-llm/server.mjs" --port "$LLM_PORT" >> "$RUN/fake-llm.log" 2>&1 < /dev/null & echo $! > "$RUN/fake-llm.pid"
    fi
    env COMPUTERD_INSTANCE="$INSTANCE" COMPUTERD_TOKEN=$CD_TOKEN COMPUTERD_PORT="$COMPUTERD_PORT" COMPUTERD_HOST=127.0.0.1 COMPUTER_BACKEND=docker COMPUTER_NETWORK="baskule-$INSTANCE" \
      IDLE_MINUTES=${IDLE_MINUTES:-3} LOG_LEVEL=info \
      setsid node "$ROOT/computerd/src/main.ts" >> "$RUN/computerd.log" 2>&1 < /dev/null & echo $! > "$RUN/computerd.pid"
    wait_http "http://127.0.0.1:$COMPUTERD_PORT/healthz" 30
    build_harness
    unset REAL_LLM_API_KEY
    start_workerd "${2:-}"
    echo "agent dev stack up: workerd :$AGENT_PORT, fake LLM :$LLM_PORT, computerd :$COMPUTERD_PORT" ;;
  restart-workerd)
    pidkill workerd; start_workerd; echo "workerd restarted" ;;
  reload)
    build_harness; pidkill workerd; start_workerd; echo "harness rebuilt, workerd restarted" ;;
  stop)
    for f in workerd fake-llm computerd; do pidkill $f; done; echo "stopped" ;;
  down)
    for f in workerd fake-llm computerd; do pidkill $f; done
    echo "down" ;;
  *) sed -n 2,14p "$0"; exit 2 ;;
esac
