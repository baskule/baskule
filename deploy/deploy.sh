#!/usr/bin/env bash
# Apply the built image and current environment to one worker node at a time.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
stack_lock_check
dc up -d --no-build --no-deps baskule-traces baskule-computerd
for node in baskule-workerd-a baskule-workerd-b; do
  dc up -d --wait --wait-timeout 120 --no-build --no-deps --force-recreate "$node"
done
dc run --rm --no-deps baskule-deploy
