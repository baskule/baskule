#!/usr/bin/env bash
# Service-free checks for disposable hosted runners; no evidence refs or model credentials.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
source "$ROOT/scripts/env.sh"
cd "$ROOT"

suite=${1:?Usage: scripts/ci/check.sh <suite> [--dry-run]}
shift
dry=false
while (($#)); do
  case "$1" in
    --dry-run) dry=true; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
run() {
  printf '+ '; printf '%q ' "$@"; printf '\n'
  if [[ "$dry" == false ]]; then "$@"; fi
}
vp="$ROOT/app/node_modules/.bin/vp"
tc="$ROOT/app/node_modules/.bin/effect-tsgo"
test_args=(test run --maxWorkers 4)
case "$suite" in
  harness)
    run node scripts/lint.mjs
    run node scripts/feature-map.mjs
    run node --test scripts/check-lock.test.mjs scripts/check-evidence.test.mjs scripts/release-plan.test.mjs scripts/lint.test.mjs scripts/stack.test.mjs scripts/worktree.test.mjs scripts/feature-map.test.mjs platform/dev/fake-llm/server.test.mjs
    run node --test e2e/secrets.test.mjs
    run node --test scripts/ci/llm.test.mjs
    run node --test scripts/ci/kubernetes.test.mjs
    run node --test scripts/ci/assemble-release.test.mjs
    run node --test scripts/ci/publish-images.test.mjs
    run node --test scripts/ci/native-signing.test.mjs
    ;;
  platform)
    cd platform
    run pnpm exec vitest run --maxWorkers 4
    ;;
  server)
    cd app/apps/server
    run "$vp" "${test_args[@]}" src/baskule Baskule src/mcp/McpHttpServer.baskule.test.ts
    ;;
  web-unit)
    cd app/apps/web
    run "$vp" "${test_args[@]}" --project unit src/baskule
    ;;
  mobile)
    cd app/apps/mobile
    run "$vp" "${test_args[@]}" --project unit --project react
    ;;
  shared)
    cd app/packages/client-runtime
    run "$vp" "${test_args[@]}"
    cd ../contracts
    run "$vp" "${test_args[@]}" --config ../../vite.config.ts --dir .
    cd ../shared
    # Match @effect/vitest's package-local Vite+ peer instead of the root installation.
    run pnpm exec vp "${test_args[@]}" --config ../../vite.config.ts --dir .
    for package in provider-core provider-pi; do
      cd "$ROOT/app/packages/$package"
      run pnpm exec vp "${test_args[@]}" --config ../../vite.config.ts --dir .
    done
    ;;
  desktop)
    run bash desktop/check.sh
    ;;
  type-root)
    run pnpm --dir platform typecheck
    run pnpm --dir computerd typecheck
    run pnpm --dir computerd test
    run pnpm --dir e2e typecheck
    ;;
  type-web|type-mobile)
    cd "app/apps/${suite#type-}"
    run "$tc" tsrs --noEmit
    ;;
  type-shared)
    for workspace in apps/server packages/client-runtime packages/contracts packages/shared packages/provider-core packages/provider-pi; do
      cd "$ROOT/app/$workspace"
      run "$tc" tsrs --noEmit
    done
    ;;
  *) echo "Unknown suite: $suite" >&2; exit 2 ;;
esac
