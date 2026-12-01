#!/bin/sh
# Applies each patch in mutants.tsv to a copy of the tree and runs the test it
# names, which must fail: a guard whose test still passes without it is not
# guarded. Usage: sh scripts/mutants/run.sh
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
dir="$root/scripts/mutants"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tail -n +2 "$dir/mutants.tsv" | while IFS="$(printf '\t')" read -r patch name; do
  copy="$work/$patch-$(printf '%s' "$name" | cksum | cut -d' ' -f1)"
  mkdir -p "$copy"
  (cd "$root" && git ls-files -z | xargs -0 tar -cf - | tar -xf - -C "$copy")
  ln -s "$root/node_modules" "$copy/node_modules"
  [ -d "$root/packages/whereabouts/node_modules" ] && ln -s "$root/packages/whereabouts/node_modules" "$copy/packages/whereabouts/node_modules"
  (cd "$copy" && git apply "$dir/$patch")
  if (cd "$copy" && python3 scripts/build-site.py >/dev/null && npx vitest run --passWithNoTests -t "$name" >"$copy.log" 2>&1); then
    echo "SURVIVED $patch: \"$name\" passes"
    tail -n 5 "$copy.log"
    exit 1
  fi
  grep -q "Tests .*failed" "$copy.log" || { echo "ERROR $patch: \"$name\" did not run"; tail -n 20 "$copy.log"; exit 1; }
  echo "killed $patch: \"$name\" fails"
done
