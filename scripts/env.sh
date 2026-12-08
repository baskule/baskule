# Source me: `source baskule/scripts/env.sh`
# Run scripts/worktree setup first: .tools links to the shared pinned Node, pnpm and workerd.
BASKULE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]:-${(%):-%x}}")/.." && pwd)"
export BASKULE_ROOT
if [[ -z ${BASKULE_SHARED:-} ]]; then
  if [[ -L $BASKULE_ROOT/.tools ]]; then
    BASKULE_SHARED=$(dirname "$(readlink -f "$BASKULE_ROOT/.tools")")
  else
    BASKULE_SHARED=${XDG_CACHE_HOME:-$HOME/.cache}/baskule
  fi
fi
export BASKULE_SHARED
BASKULE_NODE=node-v26.14.0-linux-x64
BASKULE_PNPM=pnpm-12.26.0
BASKULE_PNPM_SHA256=4eff4ee4b144497f0df99d822e7aa0d3a546fd5880bad155a87365bc7617ed64
BASKULE_PNPM_LINUX_X64_SHA256=672f6842cc67f2141b1d452f456d8dcb262d091e4671afaa3c612667806e54ce
export PATH="$BASKULE_ROOT/.tools/$BASKULE_PNPM/node_modules/.bin:$BASKULE_ROOT/.tools/bin:$BASKULE_ROOT/.tools/$BASKULE_NODE/bin:$PATH"
export pnpm_config_store_dir="${BASKULE_PNPM_STORE:-$BASKULE_SHARED/cache/pnpm-store}"
export npm_config_cache="${npm_config_cache:-$BASKULE_SHARED/cache/npm}"
export T3CODE_TELEMETRY_ENABLED=false
