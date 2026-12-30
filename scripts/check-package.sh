#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Node refuses to strip TypeScript inside node_modules. Exercise the shipped bin,
# resolving dependencies from the checkout without downloading another copy.
temp=$(mktemp -d ./node_modules/pack-test-XXXXXX)
trap 'rm -rf "$temp"' EXIT
archive=$(npm pack --silent --pack-destination "$temp" | tail -1)
tar -xzf "$temp/$archive" -C "$temp"
packed=$(node "$temp/package/bin/rex-agents.mjs" --version)
local_version=$(node bin/rex-agents.mjs --version)
[[ $packed =~ [^[:space:]] && $packed == "$local_version" ]] || {
  echo 'Packed CLI version is empty or differs from the checkout.' >&2
  exit 1
}
