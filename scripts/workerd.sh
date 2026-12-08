#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
exec "${WORKERD_BIN:-$root/.tools/bin/workerd}" "$@"
