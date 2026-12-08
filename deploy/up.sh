#!/usr/bin/env bash
# Bring the source stack up: build missing images, start the services, deploy the app. Idempotent. Options: --build (rebuild all images first).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
# Ensure the app is available to build the node image.
[ -f "$ROOT/platform/dist/config.capnp" ] || "$DEPLOY_DIR/build.sh" --no-deploy
if [ "${1:-}" = --build ]; then "$DEPLOY_DIR/images.sh" --all >/dev/null; else "$DEPLOY_DIR/images.sh" --missing >/dev/null; fi
if [ -n "$(dc ps -q baskule-workerd-a)" ]; then
  "$DEPLOY_DIR/deploy.sh"
else
  dc up -d --no-build
fi
wait_healthy "$(dc ps -q baskule-computerd)" 60
b=${BASKULE_BIND:-$(env_get BASKULE_BIND)}; p=${BASKULE_PORT:-$(env_get BASKULE_PORT)}; port=${b:-127.0.0.1}:${p:-47090}
for _ in $(seq 60); do curl -s -o /dev/null "http://$port/" && break; sleep 1; done
log "up: http://$port/"
