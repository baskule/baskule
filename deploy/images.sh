#!/usr/bin/env bash
# Build the images (niced) when no image of their exact sources exists on this Docker host.
#   images.sh            for each image: reuse <name>:src-<hash> if this host ever built those sources, else build
#   images.sh --all      rebuild every image
#   images.sh --missing  only build missing images (what up.sh does)
# <hash> covers the files git would see in the image's source dirs (tracked + untracked, not ignored). Every build is
# also tagged <name>:src-<hash>, so a checkout, branch or revert that returns to the same sources only retags.
# Prints the names of the images whose $TAG now points at another image (one per line).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
MODE=${1:-changed}

src_hash() { # src_hash <dir>...: content hash of the files git would see (tracked + untracked, not ignored)
  local d
  for d in "$@"; do
    if [ -f "$d" ]; then sha256sum "$d" | cut -d' ' -f1; else python3 "$ROOT/scripts/source-hash.py" "$d"; fi
  done | sha256sum | cut -c1-16
}

# image | build command | source dirs (hashed) | extra key
build_one() {
  local img=$1 cmd=$2 extra=$3; shift 3
  local name=${img%%:*} h before
  before=$(docker image inspect -f '{{.Id}}' "$img" 2>/dev/null || true)
  [ "$MODE" = --missing ] && [ -n "$before" ] && return 0
  h=$(printf '%s:%s' "$(src_hash "$@")" "$extra" | sha256sum | cut -c1-16)
  if [ "$MODE" != --all ] && docker image inspect "$name:src-$h" >/dev/null 2>&1; then
    docker tag "$name:src-$h" "$img"
  else
    log "building $img (source $h)"
    eval "$cmd" >&2
    docker tag "$img" "$name:src-$h"
  fi
  [ "$(docker image inspect -f '{{.Id}}' "$img")" = "$before" ] || echo "$img"
}

if [[ $MODE != --workerd ]]; then
  if [[ $MODE != --missing ]] || ! docker image inspect "baskule-computer:$TAG" >/dev/null 2>&1; then
    # Hash the shared-browser bridge so unrelated app changes preserve the computer image.
    "$ROOT/computer/build.sh" --bridge-only
    bridge=$(sha256sum "$ROOT/computer/browser/bridge.mjs" | cut -c1-16)
    build_one "baskule-computer:$TAG" '"$ROOT/computer/build.sh" --image-only -q >/dev/null' "$bridge" "$ROOT/computer"
  fi
  # Hash the shared lock as a whole: platform/e2e dependency changes may also rebuild computerd.
  build_one "baskule-computerd:$TAG" 'nice -n 10 docker build --network host -q -t "baskule-computerd:$TAG" -f "$ROOT/computerd/Dockerfile" "$ROOT" >/dev/null' "" "$ROOT/computerd" "$ROOT/package.json" "$ROOT/pnpm-workspace.yaml" "$ROOT/pnpm-lock.yaml"
fi
if [[ $MODE != --computers ]]; then
  bundle=$(find "$ROOT/platform/dist" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
  build_one "baskule-workerd:$TAG" 'nice -n 10 docker build --network host -q -t "baskule-workerd:$TAG" -f "$DEPLOY_DIR/workerd/Dockerfile" "$ROOT" >/dev/null' "$bundle" "$DEPLOY_DIR/workerd" "$ROOT/scripts/install-workerd.sh" "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md"
fi
