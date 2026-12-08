#!/usr/bin/env bash
set -euo pipefail
T=$(cd "$(dirname "$0")" && pwd)
source "$T/../../../../scripts/env.sh"
trap '"$T/devstack.sh" stop' EXIT
REAL_LLM=0 "$T/devstack.sh" start --clean
node "$T/pi-rpc.mjs"
node "$T/pi-parity.mjs"
