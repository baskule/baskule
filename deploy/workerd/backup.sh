#!/bin/bash
set -euo pipefail
: "${COMPUTERD_INSTANCE:?installation identity required}"
: "${BACKUP_IMAGE:?helper image required}"
: "${BACKUP_COMPOSE_PROJECT:?Compose project required}"
: "${BACKUP_S3_ENDPOINT:?bucket endpoint required}"
api() { curl --silent --show-error --fail --unix-socket /var/run/docker.sock "$@"; }
url=http://localhost
stage=$(mktemp -d)
helper=
cleanup() {
  if [ -n "$helper" ]; then api -X DELETE "$url/containers/$helper" >/dev/null; fi
  rm -rf "$stage"
}
trap cleanup EXIT
mount_disk() {
  local name=$1 readonly=$2
  helper=$(api -H 'Content-Type: application/json' -d "$(jq -n --arg name "$name" --arg image "$BACKUP_IMAGE" --argjson ro "$readonly" '{Image:$image,HostConfig:{NetworkMode:"none",Mounts:[{Type:"volume",Source:$name,Target:"/disk",ReadOnly:$ro,VolumeOptions:{NoCopy:true}}]}}')" "$url/containers/create" | jq -er .Id)
}
unmount_disk() { api -X DELETE "$url/containers/$helper" >/dev/null; helper=; }
computer_filters=$(jq -nc --arg instance "$COMPUTERD_INSTANCE" '{label:["baskule.managed=true",("baskule.instance="+$instance)]}')
for service in baskule-workerd-a baskule-workerd-b baskule-rustfs baskule-computerd; do
  filters=$(jq -nc --arg project "$BACKUP_COMPOSE_PROJECT" --arg service "$service"     '{label:[("com.docker.compose.project="+$project),("com.docker.compose.service="+$service)]}')
  running=$(api -G --data-urlencode "filters=$filters" "$url/containers/json")
  jq -e 'length == 0' <<< "$running" >/dev/null ||
    { echo "Stop workerd, the bundled bucket and this installation's computers before $1 ($service is running)" >&2; exit 1; }
done
running=$(api -G --data-urlencode "filters=$computer_filters" "$url/containers/json")
jq -e 'length == 0' <<< "$running" >/dev/null ||
  { echo "Stop workerd, the bundled bucket and this installation's computers before $1" >&2; exit 1; }
platform_dirs=(platform-secrets computerd-secrets storage-secrets)
storage=external
if [ "$BACKUP_S3_ENDPOINT" = http://baskule-rustfs:47093 ]; then
  platform_dirs+=(rustfs)
  storage=rustfs
fi
case "$1" in
backup)
  mkdir "$stage/disks"
  api -G --data-urlencode "filters=$computer_filters" "$url/volumes" | jq '[.Volumes[]? | select(.Name | test("^baskule-space-[a-zA-Z0-9_-]+$")) | {Name,Labels,Driver,Options}]' > "$stage/volumes.json"
  while read -r name; do
    mount_disk "$name" true
    api -G --data-urlencode 'path=/disk/.' "$url/containers/$helper/archive" > "$stage/disks/$name.tar"
    unmount_disk
  done < <(jq -r '.[].Name' "$stage/volumes.json")
  printf '%s\n' "$storage" > "$stage/storage"
  tar --xattrs --xattrs-include='*' --numeric-owner -C /backup -cf "$stage/platform.tar" "${platform_dirs[@]}"
  tar -C "$stage" -czf - storage platform.tar volumes.json disks
  ;;
restore)
  tar -C "$stage" -xzf -
  [[ -f "$stage/storage" && $(<"$stage/storage") == "$storage" ]] ||
    { echo "Backup storage type differs from this installation" >&2; exit 1; }
  jq -e --arg instance "$COMPUTERD_INSTANCE" 'type == "array" and all(.[]; (.Name | test("^baskule-space-[a-zA-Z0-9_-]+$")) and .Labels["baskule.managed"] == "true" and .Labels["baskule.instance"] == $instance and .Driver == "local" and ((.Options // {}) | length == 0))' "$stage/volumes.json" >/dev/null || { echo "Restore refused: invalid manifest, instance mismatch, or destination volume already exists" >&2; exit 1; }
  for directory in /backup/*; do
    [ -z "$(ls -A "$directory")" ] || { echo 'restore requires empty platform volumes' >&2; exit 1; }
  done
  # Reject existing names before changing any data, including another installation's disks.
  api "$url/volumes" > "$stage/existing.json"
  jq -e --slurpfile existing "$stage/existing.json" 'all(.[]; .Name as $name | all($existing[0].Volumes[]?; .Name != $name))' "$stage/volumes.json" >/dev/null || { echo "Restore refused: invalid manifest, instance mismatch, or destination volume already exists" >&2; exit 1; }
  while read -r metadata; do
    name=$(jq -r .Name <<< "$metadata")
    api -H 'Content-Type: application/json' -d "$metadata" "$url/volumes/create" >/dev/null
    mount_disk "$name" false
    api -X PUT -H 'Content-Type: application/x-tar' --data-binary "@$stage/disks/$name.tar" "$url/containers/$helper/archive?path=/disk" >/dev/null
    unmount_disk
  done < <(jq -c '.[]' "$stage/volumes.json")
  tar --xattrs --xattrs-include='*' --numeric-owner --same-owner --same-permissions -C /backup -xf "$stage/platform.tar"
  ;;
*) exit 2 ;;
esac
