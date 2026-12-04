# OpenStreetMap, Geofabrik's extract of Japan

[OpenStreetMap](https://www.openstreetmap.org/)'s data within Japan, as
[Geofabrik](https://download.geofabrik.de/asia/japan.html) cuts it every day:
`japan-latest.osm.pbf`, about 2.6 GB. The walk files are made from its paths
(proto/walk-route), and the drive files take the names of junctions from it
(proto/drive-route/junctions.py) and which roads are toll roads or 自動車専用道路
(proto/drive-route/motorroads.py; docs/operations.md, "Routing files").

## License

OpenStreetMap is under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/)
(ODbL 1.0); `LICENSE.pdf` is its text as printed on 2026-12-03. OSMF asks for
"© OpenStreetMap contributors" (osmfoundation.org/wiki/Licence/Attribution_Guidelines),
which is `source.json`'s `attribution`, the walk files' credit, and part of the
drive files'. Geofabrik's extracts carry OSM's license and add no terms.

The walk files are a derivative database of OSM, and are published under
ODbL, apart from the `permissive` files (docs/datasets.md, "License
policy"). A route shown from them is a Produced Work, which needs the credit
near the map, without a click (proto/TOWARD-RELEASE.md, Decided, 2).

## Obtaining

```sh
python3 sources/osm-japan/fetch.py --out work/osm
python3 sources/osm-japan/fetch.py --out work/osm --url https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf   # a region, to try
python3 sources/osm-japan/fetch.py --version   # the day of the extract the next download would be
```

`japan-latest.osm.pbf` redirects to the day's file (`japan-261201.osm.pbf`).
`fetch.py` downloads that file under the latest name (which
proto/walk-route/build.ts and proto/drive-route/junctions.py record),
resuming a broken connection, checks it against Geofabrik's `.md5`, and writes
`fetch.lock.json` with its URL, sha256, size, Last-Modified and its day as
`upstream_version`. On GitHub's runner the download took 36 min
(proto/TOWARD-RELEASE.md, Building). Standard library only.

## Caveats

What the walks make of the data is in proto/walk-route/README.md: roads
without mapped pavements are walked down the middle, crossings are wherever
ways meet, and `wheelchair` tags are often missing.
