#!/usr/bin/env python3
"""The names of junctions (交差点名, IC and JCT) from an OSM extract, for
prepare.py to give the connectors that came from those nodes.

    work/venv/bin/python -I proto/drive-route/junctions.py work/osm/japan-latest.osm.pbf work/drive-route

Overture's connectors have no names, but each records the OSM node it came
from (fetch.py's `osm_node`). This writes, into the directory:

    junctions.tsv     osm node  kind  name
                      kind 0 a signalled junction (highway=traffic_signals),
                      1 a motorway junction (highway=motorway_junction, an IC
                      or JCT), 2 another junction (junction=*); only nodes
                      with a `name`
    junctions.source  the extract's Geofabrik URL (japan-latest.osm.pbf, or a
                      region of Japan's), its sha256 and OSM's replication
                      timestamp from its header, for build.ts's metadata

Uses pyosmium (the `osmium` command-line tool on the build machine is
broken). Japan's extract takes a few minutes, reading only its nodes.
"""

import hashlib
import os
import sys

import osmium

KINDS = {"traffic_signals": 0, "motorway_junction": 1}


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    pbf, d = sys.argv[1:]
    header = osmium.io.Reader(pbf, osmium.osm.osm_entity_bits.NOTHING).header()
    stamp = header.get("osmosis_replication_timestamp") or ""
    counts = [0, 0, 0]
    fp = osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter("highway", "junction"))
    with open(os.path.join(d, "junctions.tsv"), "w") as out:
        for n in fp:
            name = " ".join((n.tags.get("name") or "").split())  # no tab or newline in a tsv field
            if not name:
                continue
            kind = KINDS.get(n.tags.get("highway"))
            if kind is None:
                if "junction" not in n.tags:
                    continue
                kind = 2
            out.write(f"{n.id}\t{kind}\t{name}\n")
            counts[kind] += 1
    h = hashlib.sha256()
    with open(pbf, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    with open(os.path.join(d, "junctions.source"), "w") as f:
        name = os.path.basename(pbf)
        url = f"https://download.geofabrik.de/asia/{'' if name.startswith('japan-') else 'japan/'}{name}"
        f.write(f"{url}\t{h.hexdigest()}\t{stamp}\n")
    print(f"named: {counts[0]} signalled junctions, {counts[1]} motorway junctions, {counts[2]} other junctions ({stamp})", file=sys.stderr)


if __name__ == "__main__":
    main()
