#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: bash scripts/package-code.sh IMAGE /new/path/package.zip' >&2
}

die() {
  echo "package-code: $*" >&2
  exit 1
}

if [[ $# != 2 || "$2" != /* || "$2" != *.zip ]]; then
  usage
  exit 2
fi
image=$1
output=$2
if [[ -e "$output" ]]; then
  echo "Refusing to overwrite existing file: $output" >&2
  usage
  exit 2
fi

# Temporary state of this run. Everything below is removed on exit, so a failed
# run leaves neither a partial ZIP at $output nor a stray container behind.
stage=
publish_stage=
container=
cleanup() {
  status=$?
  trap - EXIT
  if [[ -n "$container" ]]; then
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
  if [[ -n "$stage" ]]; then
    rm -rf "$stage"
  fi
  if [[ -n "$publish_stage" ]]; then
    rm -rf "$publish_stage"
  fi
  exit "$status"
}
trap cleanup EXIT

if [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" != linux/amd64 ]]; then
  echo 'AgentCore code packages require a linux/amd64 image' >&2
  exit 1
fi

output_dir=$(dirname "$output")
stage=$(mktemp -d) || die 'cannot create a temporary staging directory'
# The archive is built next to the target path so publishing is a same-filesystem
# hard link: it either appears complete or not at all, and never replaces an
# existing file.
publish_stage=$(mktemp -d "$output_dir/.package-code.XXXXXX") || die "cannot write next to $output"
archive="$publish_stage/package.zip"

container=$(docker create --platform linux/amd64 "$image") || die 'docker create failed'
docker cp "$container:/app/." "$stage" || die "docker cp failed for container $container"

(
  cd "$stage"
  zip -q -r -1 "$archive" package.json profile.patch.yml dist node_modules \
    -x '*.map' '*.d.ts' '*.d.cts' '*/.bin/*' '*/.package-lock.json'
) || die 'zip failed; nothing was published to the target path'

# The entry list is written to a file rather than piped into a matcher: under
# `set -o pipefail`, a reader such as `grep -q` exits as soon as it matches,
# `unzip -Z1` then dies of SIGPIPE (141) while still listing a real node_modules
# tree, and a valid package would be reported as missing its entry.
archive_entries() {
  if command -v unzip >/dev/null 2>&1; then
    unzip -Z1 "$1"
  elif command -v zipinfo >/dev/null 2>&1; then
    zipinfo -1 "$1"
  else
    echo 'package-code: neither unzip nor zipinfo is available to check the generated ZIP' >&2
    return 1
  fi
}

archive_is_readable() {
  if command -v unzip >/dev/null 2>&1; then
    unzip -tqq "$1" >/dev/null 2>&1
  elif command -v zipinfo >/dev/null 2>&1; then
    zipinfo -t "$1" >/dev/null 2>&1
  else
    return 1
  fi
}

entries="$publish_stage/entries.txt"

archive_is_readable "$archive" || die 'the generated ZIP cannot be read; nothing was published to the target path'
archive_entries "$archive" > "$entries" \
  || die 'the entry list of the generated ZIP cannot be read; nothing was published to the target path'
grep -qx 'dist/main.js' "$entries" \
  || die 'the generated ZIP does not contain dist/main.js; nothing was published to the target path'

if ! ln "$archive" "$output" 2>/dev/null; then
  if [[ -e "$output" ]]; then
    die "refusing to overwrite existing file: $output"
  fi
  die "cannot publish the archive to $output (does its filesystem support hard links?)"
fi
