#!/bin/sh
# Fills the local R2 bucket that `wrangler dev` reads (.wrangler/state).
#
#   sh scripts/seed-local.sh                 the test fixtures, under fixtures/
#   SHARDS=../mokuji/tmp/shards sh scripts/seed-local.sh
#                                            also data/v0/manifest.json and every
#                                            shard in $SHARDS it names, under v0/
#
# Touches nothing remote: every put is --local.
set -eu
cd "$(dirname "$0")/.."
put() { pnpm exec wrangler r2 object put "reearth-places/$1" --file "$2" --local >/dev/null && echo "put $1"; }

for f in manifest.json east.mokuji west.mokuji; do put "fixtures/$f" "test/fixtures/$f"; done

if [ -n "${SHARDS:-}" ]; then
  put v0/manifest.json data/v0/manifest.json
  for f in "$SHARDS"/*.mokuji; do
    name=$(basename "$f")
    if grep -q "\"$name\"" data/v0/manifest.json || [ "$name" = JP.mokuji ]; then put "v0/$name" "$f"; fi
  done
fi
