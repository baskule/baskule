#!/usr/bin/env bash
# Baskule browser end-to-end suite against the REAL stack (deploy on :47090), signed in, system Chrome.
#
#   e2e/run.sh                        acceptance: phase 1 `main` (parallel), then phase 2 `lifecycle` (@slow, serial)
#   e2e/run.sh --grep @chat           one area (both phases; a phase with no match is skipped)
#   e2e/run.sh tests/05-*.ts          files, --grep, ... go to `playwright test`
#   E2E_SLOW=0 e2e/run.sh             skip the lifecycle phase (idle/restart/failover/same-chat restart)
#   E2E_REAL=1 e2e/run.sh             also the real-model subset (configured provider, metered, logged in the ledger)
#
# What it does:
#   1. takes the stack lock (deploy/.stack-lock; waits STACK_LOCK_WAIT seconds, default 600, for another runner);
#   2. BUILD=1: deploy/build.sh first; otherwise starts the stack if down;
#   3. points the cells at the e2e LLM router (e2e/llm: fake by default, real for "[[real]]" messages, budget
#      E2E_REAL_BUDGET, default $0.25 per router lifetime; no redeploy when already pointed at it) and sets computerd's
#      idle stop to E2E_IDLE_MINUTES (1.5);
#   4. runs Playwright (e2e/playwright.config.ts) in two phases; artifacts in e2e/artifacts/
#      (results-main.json, results-lifecycle.json);
#   5. appends the metered real-model spend to .run/llm-spend.md (if any);
#   6. restores: the saved organization settings ( KEEP_ROUTER=1 keeps the router for
#      the next run of an iteration session — restore before you finish), releases the lock.
# Env: E2E_RUN (fixture id; default a timestamp), E2E_WORKERS (main phase, default 2), E2E_CHROME, KEEP_ROUTER=1,
#      RESTORE=0, BUILD=1. See docs/development-workflow.md for test selection.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
. "$ROOT/deploy/lib.sh"
export STACK_LOCK_OWNER=${STACK_LOCK_OWNER:-baskule-e2e}
export STACK_LOCK_WAIT=${STACK_LOCK_WAIT:-600}
source "$ROOT/scripts/env.sh"
say() { printf '\033[1m[e2e %s]\033[0m %s\n' "$(date +%T)" "$*"; }

if [ "${E2E_REAL:-0}" = 1 ]; then
  : "${REAL_BASE_URL:?Real runs require REAL_BASE_URL}" "${E2E_MODEL:?Real runs require E2E_MODEL}"
  : "${PRICE_IN:?Real runs require PRICE_IN}" "${PRICE_OUT:?Real runs require PRICE_OUT}"
  : "${E2E_REAL_API_KEY:?Real runs require E2E_REAL_API_KEY}"
else
  export E2E_MODEL=fake-model
fi

stack_lock_acquire $$ "e2e/run.sh $*" || exit 1
RC=0
cleanup() {
  local rc=$?; [ $RC -ne 0 ] && rc=$RC
  if docker container inspect "$SOURCE_PROJECT-llm" >/dev/null 2>&1; then
    after=$("$HERE/llm/llm.sh" usage 2>/dev/null || echo '{}')
    node -e '
      const [b, a, ledger, run] = process.argv.slice(1);
      const B = JSON.parse(b || "{}"), A = JSON.parse(a || "{}");
      const d = (k) => (A[k] ?? 0) - (B[k] ?? 0);
      if (d("requests") <= 0) process.exit(0);
      const line = `| ${new Date().toISOString().slice(0, 10)} | e2e/run.sh (run ${run}): real-model subset through the e2e LLM router, ${d("requests")} chat completions, ${process.env.E2E_MODEL} metered by the router | ${d("input")} in (${d("cached")} cached) / ${d("output")} out | ~$${d("upperBoundUsd").toFixed(4)} (upper bound, input $${process.env.PRICE_IN}/M, output $${process.env.PRICE_OUT}/M) |\n`;
      require("fs").mkdirSync(require("path").dirname(ledger), { recursive: true });
      require("fs").appendFileSync(ledger, line);
      console.log("real-model spend logged: " + line.trim());' "${before:-{\}}" "$after" "$ROOT/.run/llm-spend.md" "$E2E_RUN" || true
  fi
  if [ "${RESTORE:-1}" = 1 ]; then
    if [ "${KEEP_ROUTER:-0}" != 1 ]; then say "restore organization settings"; "$HERE/llm/llm.sh" restore >/dev/null 2>&1 || true; fi
  fi
  stack_lock_release
  say "exit $rc"
  exit $rc
}
trap cleanup EXIT

if [ "${BUILD:-0}" = 1 ]; then
  say "build + deploy (deploy/build.sh)"
  "$DEPLOY_DIR/build.sh" || exit 1
elif [ -z "$(dc ps -q baskule-workerd-a)" ]; then
  say "stack is down: deploy/up.sh"
  "$DEPLOY_DIR/up.sh" || exit 1
fi
for peer in baskule-workerd-a baskule-workerd-b; do
  say "waiting for $peer /ready"
  dc exec -T "$peer" curl -fsS --retry 120 --retry-all-errors --retry-delay 1 \
    --max-time 3 --retry-max-time 120 http://127.0.0.1:47092/ready >/dev/null || exit 1
done
export E2E_IDLE_MINUTES=${E2E_IDLE_MINUTES:-1.5}
say "LLM router"
"$HERE/llm/llm.sh" router "${E2E_REAL_BUDGET:-0.25}" || exit 1
before=$("$HERE/llm/llm.sh" usage)

[ -d "$ROOT/e2e/node_modules/@playwright/test" ] || (cd "$ROOT/e2e" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile --prefer-offline)
mkdir -p "$HERE/artifacts"
rm -rf "$HERE/artifacts/test-results"
b=$(env_get BASKULE_BIND); p=$(env_get BASKULE_PORT)
export E2E_BASE_URL=${E2E_BASE_URL:-http://${b:-127.0.0.1}:${p:-47090}}
export E2E_RUN=${E2E_RUN:-$(date -u +%m%d%H%M)}
say "playwright (run $E2E_RUN, $E2E_BASE_URL, version $(curl -s "$E2E_BASE_URL/version.json" | jq -c '{umbrella, fork}'))"
curl -s "$E2E_BASE_URL/version.json" >"$HERE/artifacts/version.json" || true
PW="$ROOT/e2e/node_modules/.bin/playwright"
reports=()
phase() { # phase <project> [playwright args]: one Playwright invocation, timed
  local project=$1 t0 rc=0; shift
  t0=$(date +%s)
  say "phase $project"
  (cd "$HERE" && E2E_RESULTS_FILE="artifacts/results-$project.json" "$PW" test --project "$project" --pass-with-no-tests "$@") || rc=$?
  if [ -f "$HERE/artifacts/results-$project.json" ]; then reports+=("$HERE/artifacts/results-$project.json"); fi
  say "phase $project: exit $rc in $(( $(date +%s) - t0 )) s"
  [ $rc -ne 0 ] && RC=$rc
  return 0
}
if printf '%s\n' "$@" | grep -q -- '^--project'; then
  (cd "$HERE" && "$PW" test "$@") || RC=$?
else
  rm -f "$HERE/artifacts/results-main.json" "$HERE/artifacts/results-lifecycle.json"
  phase main "$@"
  if [ "${E2E_SLOW:-1}" = 1 ]; then phase lifecycle "$@"; else say "lifecycle phase skipped (E2E_SLOW=0)"; fi
  if [ "$RC" = 0 ] && ! jq -s -e 'any(.[]; (.suites | length) > 0)' "${reports[@]}" </dev/null >/dev/null; then
    say "no tests matched the live e2e selection"
    RC=1
  fi
fi
say "playwright exit $RC"
exit $RC
