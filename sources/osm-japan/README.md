# OpenStreetMap, Geofabrik's extract of Japan

[OpenStreetMap](https://www.openstreetmap.org/)'s data within Japan, as
[Geofabrik](https://download.geofabrik.de/asia/japan.html) cuts it every day:
`japan-latest.osm.pbf`, about 2.6 GB. The walk files are made from its paths
(pipeline/walk-route), and the drive files take the names of junctions from it
(pipeline/drive-route/junctions.py) and which roads are toll roads or 自動車専用道路
(pipeline/drive-route/motorroads.py; docs/operations.md, "Routing files").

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
pipeline/walk-route/build.ts and pipeline/drive-route/junctions.py record),
resuming a broken connection, checks it against Geofabrik's `.md5`, and writes
`fetch.lock.json` with its URL, sha256, size, Last-Modified and its day as
`upstream_version`. On GitHub's runner the download took 36 min
(proto/TOWARD-RELEASE.md, Building). Its other requests (the redirect, which
`--version` reads too, and the `.md5`) are made again over about nine minutes
when Geofabrik refuses the connection, times out, or answers 5xx or 429 (up
to about fifteen when every try waits out its 60 s timeout; pipeline/retry.py).
Standard library only.

The updates keep the extract in the bucket instead, under
`_private/osm-japan/` (not served; docs/operations.md), with its
`fetch.lock.json`, and bring it up to date with Geofabrik's daily diffs
(`--cache`, with rclone and pyosmium's `pyosmium-up-to-date`): a day's diffs
are 3 to 4 MB, and two days' took 1.5 min on a laptop, where the whole
extract came at about 1 MB/s from Geofabrik. It is downloaded whole again
when there is none kept, it was downloaded whole four weeks before
(`downloaded_at`, when that download began), its sha256 is not its lock's,
or anything in the update fails; the result is put back unless nothing
changed. An updated extract's lock keeps the `url` of the whole file it began
from, has no `md5` or `last_modified` (that file's), and has `replication`
(the diffs' URL, and the sequence number and time it is up to); `upstream_version` is the day of that time, as the
day Geofabrik names its own file of the same data by.

## Caveats

What the walks make of the data is in pipeline/walk-route/README.md: roads
without mapped pavements are walked down the middle, crossings are wherever
ways meet, and `wheelchair` tags are often missing.
