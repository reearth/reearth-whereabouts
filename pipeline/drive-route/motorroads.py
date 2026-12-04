#!/usr/bin/env python3
"""The OSM ways a drive off motorways keeps off where it can, besides class
motorway: 自動車専用道路 (`motorroad=yes`) and toll roads (`toll=yes`), for
prepare.py to mark the pieces of the Overture segments that came from them.

    work/venv/bin/python -I pipeline/drive-route/motorroads.py work/osm/japan-latest.osm.pbf work/drive-route

Overture has neither tag, but each segment records the OSM ways it came from
and where along it each lies (fetch.py's `osm_ways`). This writes, into the
directory:

    motorroads.tsv  osm way  motorroad  toll
                    each 1 or 0; only ways with a `highway` and one of the two
                    (`toll:motorcar` and other keys of one vehicle are not read)

Run it on the extract junctions.py reads: build.ts records that one as the
drive file's OSM source. Uses pyosmium, reading only the ways.
"""

import os
import sys

import osmium


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    pbf, d = sys.argv[1:]
    counts = {}
    fp = osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(osmium.filter.KeyFilter("motorroad", "toll"))
    with open(os.path.join(d, "motorroads.tsv"), "w") as out:
        for w in fp:
            highway = w.tags.get("highway")
            if not highway:
                continue
            motorroad = int(w.tags.get("motorroad") == "yes")
            toll = int(w.tags.get("toll") == "yes")
            if not (motorroad or toll):
                continue
            out.write(f"{w.id}\t{motorroad}\t{toll}\n")
            key = (highway, motorroad, toll)
            counts[key] = counts.get(key, 0) + 1
    for (highway, motorroad, toll), n in sorted(counts.items(), key=lambda x: -x[1]):
        print(f"{n} ways: highway={highway}{' motorroad' if motorroad else ''}{' toll' if toll else ''}", file=sys.stderr)


if __name__ == "__main__":
    main()
