# Overture Maps Transportation

[Overture Maps](https://overturemaps.org/)' transportation theme: road
segments and the connectors between them, with each segment's class,
access rules, speed limits, turn bans, line, name (`names.primary`) and route
numbers (`routes`), released monthly as GeoParquet. The drive files are made
from Japan's roads in it (pipeline/drive-route; docs/operations.md, "Routing
files").

## License

The theme is under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/)
(ODbL 1.0); `LICENSE.pdf` is its text as printed on 2026-12-03. It gathers
OpenStreetMap's roads and TomTom's, and Overture's attribution page
(docs/_generated_attribution.mdx in OvertureMaps/docs, read 2026-12-03) asks
for:

| Dataset | Credit as Overture words it |
|---|---|
| OpenStreetMap | "© OpenStreetMap contributors. Available under the Open Database License." |
| TomTom | "Data from TomTom." |

and Overture's own citation, "Overture Maps Foundation, overturemaps.org".
`source.json`'s `attribution` is the three in that order, and
pipeline/drive-route/build.ts writes it, with the junction names' credit to OSM
(sources/osm-japan), into every drive file; route.js and ch.js return it with
every drive.

The drive files are a derivative database of this one, and are published
under ODbL, apart from the `permissive` files (docs/datasets.md, "License
policy"). A route made from them is a Produced Work, which needs the credit
near where it is shown (proto/TOWARD-RELEASE.md, Decided, 2).

## Obtaining

```sh
python3 -m venv work/venv && work/venv/bin/pip install duckdb==2.0.1
work/venv/bin/python sources/overture-transportation/fetch.py --out work/drive                  # all of Japan, the latest release
work/venv/bin/python sources/overture-transportation/fetch.py --out work/drive-kanto --region kanto --release 2026-11-18.0
```

`fetch.py` asks the STAC catalog (`stac.overturemaps.org`) for the latest
release and runs `pipeline/drive-route/fetch.py` with it, which reads only the
row groups that meet Japan's seven boxes from Overture's public bucket and
writes `segments.parquet`, `connectors.parquet` and `release.txt`. It adds
`fetch.lock.json` with the release and the two files' hashes. All of Japan
is about 1.7 GB of parquet; on GitHub's runner the read took 6 min 46 s with
DuckDB held to 4 GB (proto/TOWARD-RELEASE.md, Building).

DuckDB writes the rows in a different order each run, so two fetches of one
release differ in their hashes, and the drive file's bytes with them;
prepare.py numbers segments and connectors by id, so the graph is the same.

## Caveats

- Timed closures, size limits, timed turn bans and roads open only to reach
  a place there are not read (pipeline/drive-route/README.md, What it gets
  wrong).
- New releases may need new fixes to the data; prepare.py has two
  heuristics today. The gate in pipeline/routing.py drives
  pipeline/routing.json's samples on every build to catch a release that
  breaks them.
