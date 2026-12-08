#!/usr/bin/env bash
# Apply the built images to a running source installation.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
stack_lock_check
# Caddy normally selects a. Make sure both peers are ready before starting the roll.
for node in baskule-workerd-a baskule-workerd-b; do
  wait_healthy "$(dc ps -q "$node")" 120
done
# Compose sends SIGTERM on replacement. /ready turns red before workerd hands off.
for node in baskule-workerd-b baskule-workerd-a; do
  dc up -d --wait --wait-timeout 120 --no-build --no-deps "$node"
done
dc run --rm --no-deps baskule-bootstrap
dc up -d --no-build --no-deps baskule-traces baskule-computerd
