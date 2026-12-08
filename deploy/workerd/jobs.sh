#!/bin/bash
set -euo pipefail

log() { echo "[baskule-workerd-job] $*" >&2; }
secrets_root=${BASKULE_SECRETS_DIR:-/run/baskule}
load_secrets() {
  for role in storage platform; do
    [ ! -f "$secrets_root/$role/secrets" ] || . "$secrets_root/$role/secrets"
  done
  if [ -f "$secrets_root/storage/secrets" ]; then
    export AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID:-${S3_ACCESS_KEY:-${RUSTFS_ACCESS_KEY:-}}}
    export AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY:-${S3_SECRET_KEY:-${RUSTFS_SECRET_KEY:-}}}
  fi
}
load_secrets

# A key can be shared by consumers, but their mounted volumes expose only their own keys.
ensure_secret() {
  local filename=$1 key=$2 role value= file
  shift 2
  for role in "$@"; do
    file="$secrets_root/$role/$filename"
    if [ -f "$file" ] && grep -q "^export $key=" "$file"; then
      value=$(unset "$key"; . "$file"; printf '%s' "${!key}")
      break
    fi
  done
  [ -n "$value" ] || value=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  for role in "$@"; do
    file="$secrets_root/$role/$filename"
    mkdir -p "$secrets_root/$role"
    chmod 755 "$secrets_root/$role"
    if [ ! -f "$file" ] || ! grep -q "^export $key=" "$file"; then
      printf 'export %s=${%s:-%s}\n' "$key" "$key" "$value" >> "$file"
    fi
    chmod 444 "$file"
  done
}
generate_secrets() {
  local role
  umask 077
  local roles=(platform computerd)
  if [ -d "$secrets_root/storage" ] || [ -n "${AWS_ENDPOINT_URL:-}" ]; then roles+=(storage); fi
  for role in "${roles[@]}"; do
    mkdir -p "$secrets_root/$role"
    chmod 755 "$secrets_root/$role"
    if [ -f "$secrets_root/$role/secrets" ]; then
      cp "$secrets_root/$role/secrets" "$secrets_root/$role/.pending"
    else
      : > "$secrets_root/$role/.pending"
    fi
  done
  if [ -d "$secrets_root/storage" ]; then
    ensure_secret .pending RUSTFS_ACCESS_KEY storage
    ensure_secret .pending RUSTFS_SECRET_KEY storage
    ensure_secret .pending WORKERD_CLUSTER_KEY storage
  fi
  ensure_secret .pending COMPUTERD_TOKEN platform computerd
  ensure_secret .pending SETUP_TOKEN platform
  for role in "${roles[@]}"; do
    mv "$secrets_root/$role/.pending" "$secrets_root/$role/secrets"
  done
}

print_setup_link() {
  local deadline=$((SECONDS + 90)) status
  while (( SECONDS < deadline )); do
    status=$(curl -fsS --connect-timeout 2 --max-time 10 "$SETUP_STATUS_URL" 2>/dev/null) || status=
    if printf '%s' "$status" | jq -e '(.required | type) == "boolean"' >/dev/null 2>&1; then
      if printf '%s' "$status" | jq -e '.required' >/dev/null; then
        log "Create the first admin: ${PUBLIC_URL:-http://127.0.0.1:47090}/setup#token=$SETUP_TOKEN"
      fi
      return 0
    fi
    (( SECONDS >= deadline )) || sleep 0.5
  done
  log "setup status timed out at $SETUP_STATUS_URL"
  return 1
}
sig="aws:amz:${AWS_REGION:-us-east-1}:s3"
# RustFS requires the payload hash header (empty body).
h="x-amz-content-sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

# Keep retries inside one minute, including time spent in curl.
wait_s3() {
  local deadline=$((SECONDS + 60)) remaining code=000 put=none
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    (( remaining <= 5 )) || remaining=5
    code=$(curl -s --connect-timeout 2 --max-time "$remaining" -o /dev/null -w '%{http_code}' \
      --aws-sigv4 "$sig" -H "$h" -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
      -I "$AWS_ENDPOINT_URL/$WORKERD_BUCKET_NAME") || code=000
    if [ "$code" = 200 ]; then log "bucket $WORKERD_BUCKET_NAME ready"; return 0; fi
    if (( SECONDS < deadline )); then
      remaining=$((deadline - SECONDS))
      (( remaining <= 5 )) || remaining=5
      put=$(curl -s --connect-timeout 2 --max-time "$remaining" -o /dev/null -w '%{http_code}' \
        --aws-sigv4 "$sig" -H "$h" -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
        -X PUT "$AWS_ENDPOINT_URL/$WORKERD_BUCKET_NAME") || put=000
    fi
    (( SECONDS >= deadline )) || sleep 0.5
  done
  log "S3 readiness timed out at $AWS_ENDPOINT_URL (last HTTP status: HEAD/GET=$code PUT=$put)"
  return 1
}

publish_edge() {
  local target=/srv/baskule next previous
  next=$(mktemp -d "$target/web.XXXXXX")
  chmod 755 "$next"
  cp -R /app/web "$next/web"
  cp /app/Caddyfile "$next/Caddyfile"
  previous=$(readlink "$target/current" || true)
  ln -s "${next##*/}" "$next/current"
  mv -Tf "$next/current" "$target/current"
  if [[ $previous == web.* ]]; then rm -rf "$target/$previous"; fi
}

case "${1:-}" in
  setup)
    case "${BASKULE_EDGE:-http}" in
      http) ;;
      https)
        [ -n "${BASKULE_DOMAIN:-}" ] || { log "BASKULE_DOMAIN is required when BASKULE_EDGE=https"; exit 1; }
        ;;
      *) log "BASKULE_EDGE must be http or https (lowercase)"; exit 1 ;;
    esac
    print_setup_link
    ;;
  run)
    shift
    mkdir -p /var/lib/workerd
    auth=${AUTH_CONFIG:-'{"version":1,"mode":"authenticated","password":true}'}
    if [ -f /run/baskule/auth.json ]; then auth=$(cat /run/baskule/auth.json); fi
    AUTH_CONFIG=$(printf '%s' "$auth" | jq -ce 'walk(if type == "object" and keys == ["env"] then
      .env as $name | env[$name] | if type == "string" and length > 0 then . else error("Missing authentication environment reference") end
      else . end)')
    export AUTH_CONFIG
    : "${WORKERD_CLUSTER_BUCKET:?installation cluster bucket required}"
    exec workerd serve --experimental config.capnp \
      --socket-addr http=0.0.0.0:47091 --directory-path do-storage=/var/lib/workerd "$@"
    ;;
  backup|restore)
    exec /usr/local/bin/baskule-backup "$1"
    ;;
  bootstrap)
    generate_secrets
    load_secrets
    if [[ ${AWS_ENDPOINT_URL:-} == http://baskule-rustfs:47093 ]]; then wait_s3; fi
    if [ -d /srv/baskule ]; then publish_edge; fi
    ;;
  create-bucket)
    wait_s3
    ;;
  publish-edge)
    publish_edge
    ;;
  *) echo "usage: baskule-workerd-job setup|run [serve flags]|bootstrap|create-bucket|publish-edge|backup|restore" >&2; exit 2 ;;
esac
