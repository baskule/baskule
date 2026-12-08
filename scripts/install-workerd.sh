#!/usr/bin/env bash
set -euo pipefail

target=$1
version=1.20261202.1
checksum=e1d34dbabe212b89b763bb5995afc661e64eb1d439d1f5977bf2889765e280ce
if [[ -x $target ]] && printf '%s  %s\n' "$checksum" "$target" | sha256sum -c --status; then
  exit 0
fi
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
curl -fsSL --retry 3 "https://registry.npmjs.org/@cloudflare/workerd-linux-64/-/workerd-linux-64-$version.tgz" -o "$temp/workerd.tgz"
tar -xzf "$temp/workerd.tgz" -C "$temp" package/bin/workerd
printf '%s  %s\n' "$checksum" "$temp/package/bin/workerd" | sha256sum -c --status
install -m 755 "$temp/package/bin/workerd" "$target.pending"
mv "$target.pending" "$target"
