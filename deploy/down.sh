#!/usr/bin/env bash
# Stop the stack. Data (volumes) is kept. `--purge` ALSO DELETES ALL DATA (computers and volumes).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
stack_lock_check
docker rm -f "$SOURCE_PROJECT-llm" >/dev/null 2>&1 || true  # the e2e LLM router (e2e/llm) is attached to baskule-net
if [ "${1:-}" = --purge ]; then
  read -r -p "Delete ALL baskule data (platform, computers)? type 'purge': " a; [ "$a" = purge ] || exit 1
  config=$(dc config --format json)
  instance=$(printf '%s' "$config" | jq -r '.services["baskule-computerd"].environment.COMPUTERD_INSTANCE')
  network=$(printf '%s' "$config" | jq -r '.services["baskule-computerd"].environment.COMPUTER_NETWORK')
  dc down -v --remove-orphans
  docker ps -aq --filter label=baskule.managed=true --filter "label=baskule.instance=$instance" | xargs -r docker rm -f
  docker volume ls -q --filter label=baskule.managed=true --filter "label=baskule.instance=$instance" | xargs -r docker volume rm
  if network_info=$(docker network inspect "$network" 2>/dev/null) &&
    printf '%s' "$network_info" | jq -e --arg instance "$instance" ' .[0] | .Labels["baskule.instance"] == $instance and (.Containers | length) == 0' >/dev/null; then
    docker network rm "$network"
  fi
  docker run --rm --network host --user 0:0 --cap-drop ALL --cap-add NET_ADMIN --read-only --tmpfs /run --entrypoint node "$(printf '%s' "$config" | jq -r '.services["baskule-computerd"].image')" --input-type=module -e 'import {guardGcScript} from "./src/guard.ts"; import {execFileSync} from "node:child_process"; execFileSync("sh", ["-ec", guardGcScript()], {stdio:"inherit"});'

else
  dc down --remove-orphans
fi
