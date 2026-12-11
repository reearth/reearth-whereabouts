#!/bin/sh
# Download Re:Earth Whereabouts' collections and routing files, to search
# them and route offline.
#
#   curl -fsSL https://whereabouts.reearth.land/download.sh | sh -s -- jp-address jp-postal
#   curl -fsSL https://whereabouts.reearth.land/download.sh | sh -s -- jp-walk  # about 530 MB
#   curl -fsSL https://whereabouts.reearth.land/download.sh | sh -s -- all      # about 4 GB
#   sh download.sh --out whereabouts-data --base https://whereabouts.reearth.land jp-reverse
#
# Needs curl, and sha256sum or shasum: nothing to install on Linux or macOS.
# The script only fetches and checks files. Read them with mokuji, in
# whatever language you use. Each dataset's `query` in the catalog
# (/v1/datasets) says how it is asked; the routing files, jp-drive and
# jp-walk, are searched by @reearth/whereabouts/route.
#
# For each collection, /files/<id>/SHA256SUMS (the Worker, catalog.ts) lists
# its manifest and every file the manifest names, with their SHA-256. Each
# file is saved as the bucket has it, under <out>/<id>/, and checked before
# it replaces what was there; the manifest comes last, so a copy never points
# at files it does not have. Run it again to update. A file already there
# with the right hash is kept. Dated folders the manifest no longer points
# into are removed. <out>/<id>/ATTRIBUTION.txt is what to credit where the
# copy is used (/attribution/<id>.txt). <out>/catalog.json is the catalog,
# for a reader that starts from it (@reearth/whereabouts connect(), with `read`).
#
# The routing files are the same, but both kinds' manifests are in one
# folder, routing/ (/files/routing/jp-walk-latest.json): their SHA256SUMS is
# /files/routing/<id>/SHA256SUMS, and its paths are relative to routing/.
# <out>/jp-walk/ is laid out as routing/ is, with only jp-walk's files:
# jp-walk-latest.json, and 2026-12-10/jp-walk/walk.mokuji beside it.
#
# The same steps work by hand, or from any language: fetch SHA256SUMS, fetch
# each path it names from /files/<id>/<path> (/files/routing/<path> for the
# routing files), and run `sha256sum -c SHA256SUMS`.
#
# scripts/build-site.py publishes this file as it is, at /download.sh.

set -eu

base=https://whereabouts.reearth.land
out=whereabouts-data
usage() {
  echo "usage: sh download.sh [--out DIR] [--base URL] <dataset ...|all>" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case $1 in
    --out) [ $# -ge 2 ] || usage; out=$2; shift 2 ;;
    --base) [ $# -ge 2 ] || usage; base=${2%/}; shift 2 ;;
    -h | --help) usage ;;
    --) shift ;;
    -*) usage ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || usage

if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum "$@"; }
elif command -v shasum >/dev/null 2>&1; then
  sha() { shasum -a 256 "$@"; }
else
  echo "download.sh: needs sha256sum or shasum" >&2
  exit 1
fi

get() { curl -fsSL --retry 3 "$@"; }

mkdir -p "$out"
get -o "$out/catalog.json.part" "$base/v1/datasets"
# The collections the catalog lists, by the folder their manifest is in, and
# the routing files, by theirs and their id: routing/jp-walk for
# /files/routing/jp-walk-latest.json. A routing manifest is named after its
# catalog id (wrangler.jsonc; test/api.test.ts checks it), which is simpler to
# read here than the id itself, many fields before the manifest.
collections=$(grep -o '"manifest":"/files/[^"/]*/manifest.json"' "$out/catalog.json.part" | sed 's|.*"/files/||; s|/manifest.json"||')
routings=$(grep -o '"manifest":"/files/[^"]*/[a-z0-9-]*-latest.json"' "$out/catalog.json.part" | sed 's|.*"/files/||; s|-latest.json"||')
known=$collections
for r in $routings; do
  known="$known ${r##*/}"
done
if [ "$1" = all ]; then
  set -- $known
fi
for id in "$@"; do
  case " $(echo $known) " in
    *" $id "*) ;;
    *) echo "download.sh: no dataset $id; the catalog has $(echo $known)" >&2; exit 2 ;;
  esac
done

for id in "$@"; do
  dir=$out/$id
  # Where the paths in SHA256SUMS are, and SHA256SUMS: a collection's folder,
  # or for the routing files their manifest's folder, which both kinds share,
  # with the sums under the id.
  src=$base/files/$id
  sums=$src/SHA256SUMS
  for r in $routings; do
    if [ "${r##*/}" = "$id" ]; then
      src=$base/files/${r%/*}
      sums=$src/$id/SHA256SUMS
    fi
  done
  mkdir -p "$dir"
  get -o "$dir/SHA256SUMS.part" "$sums"
  echo "$id: $(grep -c . "$dir/SHA256SUMS.part") file(s)"
  while read -r sum path; do
    case $path in
      "" | /* | *..*) echo "download.sh: $id/SHA256SUMS names $path" >&2; exit 1 ;;
    esac
    if [ -f "$dir/$path" ] && (cd "$dir" && echo "$sum  $path" | sha -c - >/dev/null 2>&1); then
      echo "  $path: up to date"
      continue
    fi
    mkdir -p "$(dirname "$dir/$path")"
    get -o "$dir/$path.part" "$src/$path"
    if ! (cd "$dir" && echo "$sum  $path.part" | sha -c - >/dev/null 2>&1); then
      rm -f "$dir/$path.part"
      echo "download.sh: $id/$path is not the file SHA256SUMS lists (a new build may be going out; run again)" >&2
      exit 1
    fi
    mv "$dir/$path.part" "$dir/$path"
    echo "  $path: $(wc -c <"$dir/$path" | tr -d ' ') bytes"
  done <"$dir/SHA256SUMS.part"
  mv "$dir/SHA256SUMS.part" "$dir/SHA256SUMS"
  # The credits to show where the copy is used, as text beside its files.
  get -o "$dir/ATTRIBUTION.txt" "$base/attribution/$id.txt"
  echo "  ATTRIBUTION.txt: the credits to show"
  # Dated folders this manifest no longer points into: an older build.
  for folder in "$dir"/*/; do
    [ -d "$folder" ] || continue
    name=$(basename "$folder")
    if ! grep -q "  $name/" "$dir/SHA256SUMS"; then
      rm -rf "$folder"
      echo "  removed $name/, no longer served"
    fi
  done
done
mv "$out/catalog.json.part" "$out/catalog.json"
echo "done: $out"
