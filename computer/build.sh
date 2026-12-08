#!/usr/bin/env bash
# Build baskule-computer:local (niced; host network so no docker0 bridge is required).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
[ -w "$HOME/.docker/buildx/activity/default" ] 2>/dev/null || export DOCKER_CONFIG=${DOCKER_CONFIG:-$HOME/.local/baskule/docker-cli}
# deploy/images.sh hashes the browser bridge between building it and packaging the image.
if [ "${1:-}" = --image-only ]; then
  shift
else
  mkdir -p "$HERE/browser"
  (cd "$HERE/.." && nice -n 10 node app/apps/server/src/baskule/browser/build.mjs computer/browser/bridge.mjs)
  if [ "${1:-}" = --bridge-only ]; then exit 0; fi
fi
nice -n 10 "$HERE/../scripts/docker-build.sh" computer --network host -t "baskule-computer:${BASKULE_TAG:-local}" "$@" "$HERE"
