#!/bin/sh
# Rebuilds the routing fixtures with the routing files' build scripts,
# which write the files @reearth/whereabouts/route reads, from the inputs
# make.py writes (a made-up town, not Overture or OSM; see make.py):
#
#   drive.mokuji, drive-lines.mokuji    pipeline/drive-route/build.ts
#   drive-ch.mokuji, drive-ch-local.mokuji, drive-ch2.mokuji,
#   drive-ch2-local.mokuji              pipeline/drive-route/ch.ts: over level 0
#                                       and over levels 0 and 1, each with and
#                                       without motorways
#   walk.mokuji, walk-lines.mokuji      pipeline/walk-route/build.ts
#   other/drive.mokuji, other/drive-lines.mokuji, other/walk.mokuji,
#   other/walk-lines.mokuji             another drive file (the same town,
#                                       another release named) and another
#                                       walk file (5 by 5):
#                                       the tests offer their line files and
#                                       the drive file to the files above,
#                                       which refuse them
#
# SCRIPTS is the folder of drive-route/ and walk-route/; the default is the
# repository's pipeline/. The scripts need, where they are run from, a mokuji
# whose graph-cells has transitions and whose candidates have graph-lines.
#
#   sh test/fixtures/route/build.sh
#   SCRIPTS=../reearth-whereabouts/pipeline sh test/fixtures/route/build.sh
#
# mokuji's writer compresses with Node's zlib, whose bytes differ between
# platforms, so the files are the same in content but not always byte for
# byte on another machine.
set -eu
cd "$(dirname "$0")"
SCRIPTS=${SCRIPTS:-../../../pipeline}
python3 make.py
node "$SCRIPTS/drive-route/build.ts" drive drive.mokuji
for args in "drive-ch.mokuji 8" "drive-ch-local.mokuji 8 --no-motorways" "drive-ch2.mokuji 16 --levels=2" "drive-ch2-local.mokuji 16 --levels=2 --no-motorways"; do
  # shellcheck disable=SC2086 # the output, the core size and the flags, split
  set -- $args
  node "$SCRIPTS/drive-route/ch.ts" drive drive.mokuji "$@"
done
node "$SCRIPTS/walk-route/build.ts" walk walk.mokuji
mkdir -p other
node "$SCRIPTS/drive-route/build.ts" drive-other other/drive.mokuji
node "$SCRIPTS/walk-route/build.ts" walk-other other/walk.mokuji
