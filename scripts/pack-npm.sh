#!/usr/bin/env bash
# Packs every npm package into dist/npm: pack-npm.sh <dir with flasher-<target>/<binary>> <repository url>
# Rewrites package.json, so run it in CI or a scratch checkout.
set -euo pipefail

cd "$(dirname "$0")/.."
binaries=$1
repository=$2
version=$(jq -r .version package.json)

for directory in "$binaries"/flasher-*; do
  target=${directory##*/flasher-}
  staged=$(bun scripts/pack-flasher.ts "$target" "$directory"/panio-flasher*)
  (cd "$staged" && npm pkg set "repository.type=git" "repository.url=$repository")
  npm pack "./$staged" --silent --pack-destination dist/npm
  npm pkg set "optionalDependencies[@0xp/panio-flasher-$target]=$version"
done
npm pkg set "repository.type=git" "repository.url=$repository"
npm pack --silent --pack-destination dist/npm
