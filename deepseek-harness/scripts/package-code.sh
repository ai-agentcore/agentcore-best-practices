#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || "$2" != /* || "$2" != *.zip || -e "$2" ]]; then
  echo 'Usage: bash scripts/package-code.sh IMAGE /new/path/package.zip' >&2
  exit 2
fi
image=$1
output=$2
if [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" != linux/amd64 ]]; then
  echo 'AgentCore code packages require a linux/amd64 image' >&2
  exit 1
fi
stage=$(mktemp -d)
container=$(docker create --platform linux/amd64 "$image")
trap 'docker rm "$container" >/dev/null; rm -rf "$stage"' EXIT
docker cp "$container:/app/." "$stage"
cd "$stage"
zip -q -r -1 "$output" package.json profile.patch.yml dist node_modules \
  -x '*.map' '*.d.ts' '*.d.cts' '*/.bin/*' '*/.package-lock.json'
