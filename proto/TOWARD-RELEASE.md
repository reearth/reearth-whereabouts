# Toward a release of routing

What stands between the prototypes in this folder and walking and driving
routes that Whereabouts serves. Rail is out of the first release (no
timetables), and so are trips on foot and by train, which need it. As of
2026-12-03.

## Where things stand

| | Built and checked | Not yet |
|---|---|---|
| Drive file | All of Japan from Overture: 313 MB, 10.64 M vertices; one-way streets, turn bans of one to three steps. In 関東, the lines along the roads, road names and numbers, and junction names, in a line file beside it (46 MB) | Rebuilt from the seven boxes: this build's four cut off 福江島 and took in 鬱陵島 and 国後島. Overture's monthly release is taken by update-jp-drive.yml, within a week |
| Drive hierarchy | Over levels 0 and 1, 193 MB (and 189 MB off motorways). 17 drives across Japan within 0.67% of kenro's quickest, every path a real one; 7 to 13 rounds, 7.7 to 12.3 MB a drive | Times and memory of the build re-measured after the last change |
| Walk file | All of Japan from OSM: 319 MB, 14.79 M vertices. 26 walks equal kenro's to the centimetre; a walk across a city under a second | Walks of 7 to 20 km take more rounds: 28 and 2.0 s for 13 km, at 50 ms a round. Walks over 20 km are not offered |
| Readers | route.js and walk-route/route.js run in Node and in a page; ch.js, the hierarchy's, in Node only (cli-ch.ts) | No package, no tests, no API; the drive page does not use the hierarchy |
| Checks | check.py against kenro for each, by hand; a gate of fixed samples before every upload (pipeline/routing.py) | kenro's check not in CI; samples picked by hand |

## Decided (2026-12-03)

1. **A search runs in both places.**
   - In the page, the client library reads the files over range requests.
   - In the Worker, `GET /v1/jp-route` answers with the route alone.
   - Both read the same files with the same code. The costs of each are
     worked out in [README.md](README.md#hosting-a-month).
     - The page costs R2's reads only, but the phone downloads 7.7 to
       12.3 MB for a long drive, in 7 to 13 rounds.
     - The Worker's CPU time and 128 MB are to be checked. The hierarchy's
       core alone is 9.3 MB of JSON, and a long drive reads 11 MB
       compressed, several times that once inflated.
2. **The licenses are mostly a matter of credit, and of telling users.**
   - Overture's transportation theme is ODbL. Its attribution page asks
     for "© OpenStreetMap contributors. Available under the Open Database
     License." and "Data from TomTom." (docs/_generated_attribution.mdx in
     OvertureMaps/docs, read 2026-12-03). The walk file is OSM's, ODbL too.
   - A route shown or returned is a Produced Work (ODbL 4.3). It needs a
     notice that it was made from the database, which is under ODbL.
     OSMF's guidelines ask for the credit near the map, or where users
     would look for it, without having to click to see it.
   - The files are derivative databases. A Produced Work made from them in
     public makes them publicly used (4.4c), and then they must be offered
     to its users, or the method of making them (4.6). Publishing the files
     under ODbL, with the build scripts, does both. That was planned
     anyway (docs/datasets.md, License policy).
   - What is left is how users are told:
     - the credit in every answer of `/v1/jp-route`;
     - in the client library's result;
     - in `/attribution`;
     - in the files' own metadata (mokuji's `attribution` and `license`).
       The drive files' credit is now Overture's wording, its citation
       ("Overture Maps Foundation, overturemaps.org") and OSM's for the
       junction names, and route.js and ch.js put the file's `attribution`
       and `license` in every result;
     - and in docs/api.md and docs/datasets.md.
3. **A route follows the road, and names it.**
   - Overture has both:
     - each segment's line;
     - its name (`names.primary`: 内堀通り, 桜田通り);
     - its route numbers (`routes`: 国道1号 as network `JP:national`,
       ref `1`; 都道府県道 as `JP:prefectural:…`).
   - Measured in the 23 wards and in central 長野:

     | Class | Named | A 国道 number | A 都道府県道 number |
     |---|---|---|---|
     | trunk | 95 to 100% | 85 to 97% | |
     | primary | 94 to 100% | | 85 to 97% |
     | secondary | 98 to 100% | | 33 to 37% |
     | motorway | 84 to 86% | | |
     | tertiary | 12 to 37% | | |
     | streets | 7% or less | | |

     So a drive can say 国道20号 or 内堀通り on main roads; the streets
     between are mostly nameless, as they are on the ground.
   - The drive file has them now (pipeline/drive-route/README.md, The line, the
     names and the junctions): fetch.py takes the lines, `names.primary`
     and `routes`, and a drive's result carries its line along the roads
     and each step's road.
     - They are in a file of their own, drive-lines.mokuji, bound to
       drive.mokuji and opened only for a drive that wants its line, while
       the search runs; the search reads no more than it did.
     - 関東: 6.73 million points; drive.mokuji 77.4 MB, the line file
       46.4 MB. A drive with its line reads one round more, and 0.28 to
       0.49 MB more. Japan is estimated at about 307 MB and 160 MB, both
       under the 512 MB Cloudflare caches; to be measured on the runner.
   - Walks: OSM's ways have their lines and `name`, the same way, and
     walk-route now reads them (pipeline/walk-route/README.md, The line and the
     names).
     - A walk's result has its line along the ways, each edge's `name` and
       `ref`, and the file's `attribution` and `license`; the page shows
       the credit with the map, without a click.
     - They are in a file of their own, walk-lines.mokuji, bound to
       walk.mokuji, so that the walk file stays 319 MB, under the 512 MB
       Cloudflare caches below Enterprise. It is opened only for a walk
       that wants its line, while the search runs.
     - In the 23 wards the line file is 3.4 MB beside the 13.8; a walk
       with its line reads one round more, of 11 to 70 KB, and 256 KiB to
       open the line file.
     - For all of Japan the line file is estimated, not built, at 250 to
       340 MB (about 58 million points), and opening it at about 0.6 MB, as
       the walk file's opening reads. Points within 1 m of the line could
       be dropped (45% kept in the 23 wards) if it needs to be smaller.
4. **The off-motorway hierarchy ships** beside the other (189 MB).
5. **Both an API and a client library.** The API also has to say what
   happens when there is no route: 広島駅 → 高知駅 off motorways (every road
   bridge to 四国 is a motorway), or a point on an island the network does
   not reach.

6. **No walks over 20 km.** route.js refuses two points more than 20 km
   apart in a straight line before it reads anything. Walks from 7 to
   20 km cost more rounds: 13 km takes 28 rounds and 2.0 s at 50 ms a
   round. A hierarchy over the walking graph is worth building later all
   the same, for those rounds and for walks over 20 km if they are ever
   offered; it is not needed for the first release.

7. **Points on the way, and turn-by-turn instructions, are in the first
   release.**
   - Points on the way: a route through A, B and C is the routes A → B and
     B → C, searched at once, so it takes about the rounds of its longest
     leg. Whether a car may turn round at a point on the way is to be
     decided. The files do not change.
   - Instructions are made from the path found:
     - which way to turn, from the roads' directions on either side of a
       junction (better with the lines of decision 3);
     - road names and numbers from Overture (decision 3);
     - joining and leaving motorways, from the `_link` classes;
     - junction names from OSM.
   - Junction names, 交差点名, are not in Overture: its connectors have
     no names. But each connector records the OSM node it came from
     (`sources[].record_id`, such as `n622324957@5`), so OSM's names join
     to it exactly. The drive file has them now (junctions.py; 34,310
     vertices in 関東), and a drive lists the named junctions it passes.
     In Japan's extract:
     - 73,176 of 206,359 signalled junctions (`highway=traffic_signals`)
       have a `name`, 35%;
     - 7,232 of 7,405 motorway junctions (`highway=motorway_junction`, the
       IC and JCT) have one, 98%;
     - 8,478 of 21,955 other `junction` nodes have one.
   - Signposts (`destinations`, "○○方面") are on 241 of 3,626 main-road
     segments in central Tokyo (6.6%), and are left out.
   - Walks get "right", "left" and distances, since most paths have no
     name.
8. **Alternative routes are by motorway and off motorways.** The two
   hierarchies give the two. A true second route needs a search from both
   ends, or a search without the hierarchy, and reads several times as
   much: later.
9. **Walks for a wheelchair: later.** They are only as good as the
   `wheelchair` tags, which are often missing.

## Work, by area

### The data

- **Fetch on a schedule.**
  - Overture's roads: monthly, 3 hours on this connection, 1.7 GB of
    parquet.
  - OSM's Japan extract: 2.3 GB, from Geofabrik, daily or weekly.
  - Both are sources now, `sources/overture-transportation` and
    `sources/osm-japan` (source.json, LICENSE.pdf, fetch.py writing
    fetch.lock.json), of a new kind, `network`, with no records or sample.
    A build publishes its files with manifest.json, sources.lock.json and
    attribution.json, not the sources' data
    ([docs/operations.md](../docs/operations.md), Routing files).
  - `.github/workflows/update-jp-drive.yml` and `update-jp-walk.yml` build and
    upload when Overture's release, Geofabrik's extract or the code has
    changed since the last upload: asked every Tuesday (drives, so once a
    release) and Wednesday (walks).
- **Overture's data.** Two heuristics fix it today: turn bans that trap a
  car are dropped, and pieces of 100 m or less between main roads are
  lifted to their level. New releases may need others. The drive checks
  should run on each release to find them.
- **Road rules the drives ignore** (pipeline/drive-route/README.md, What it gets
  wrong):
  - timed closures, such as roads closed at night;
  - size limits;
  - timed turn bans;
  - roads open only to reach a place there, which are driven through.

  Routes through those are what users would notice first.
- **The time model.**
  - A class's speed in town (motorway 80 km/h … residential 15), or the
    posted limit where lower.
  - Turning costs nothing; there is no traffic, no lights, no time of day,
    and no tolls.
  - It is checked against kenro, which only says the search is exact on
    this model. Nothing yet says the times are realistic. Comparing a
    sample of drives with another router's times would.
- **Walking's data.**
  - Roads without mapped pavements are walked down the middle.
  - Crossings are wherever ways meet.
  - Elevators are not read, and `wheelchair` tags are often missing.
  - Areas such as plazas are walked around their edge.

### Building

- **Into the pipeline.** Done, around the proto scripts, which stay here
  unchanged while they change faster than the pipeline:
  - `pipeline/routing.py` checks the licenses, gates the build (below) and
    writes each build's manifest, sources.lock.json (every file fetched,
    and the commit) and attribution.json; `pipeline/routing.json` says
    what each kind is made of.
  - The drive file and its hierarchy are already bound by digest, so a
    reader refuses a mismatched pair.
  - The license check covers `pipeline/routing.json` too: its sources must
    be in the `odbl` family, so ODbL data stays out of the permissive
    files (`scripts/validate.py` in CI, and `routing.py licenses` before
    each build).
- **Machine size.** GitHub's standard runner does it.
  - A trial workflow (`routing-build.yml`, on the prototypes' branch,
    deleted with it) built everything for Japan on 2026-12-02 (run
    46939889793); `update-jp-drive.yml` and `update-jp-walk.yml` follow it. The runner was a public repository's: 4
    CPUs and 16 GB.
  - Each job's longest steps and peaks (max RSS):

    | Job | Step | Time | Peak |
    |---|---|---|---|
    | Drive | fetch.py (Overture) | 6 min 46 s | 14.8 GB (DuckDB's default; capped at 4 GB since) |
    | | prepare.py | 3 min 33 s | 6.9 GB |
    | | build.ts | 1 min 27 s | 5.4 GB |
    | Hierarchy, a job each | ch.ts over level 0 | 0.8 to 1.1 min | 2.5 to 2.7 GB |
    | | ch.ts over levels 0 and 1 | 3.4 to 3.9 min | 8.0 to 8.1 GB |
    | Walk | the OSM extract from Geofabrik | 36 min 29 s | |
    | | prepare.py | 11 min 49 s | 5.1 GB |
    | | build.ts | 1 min 7 s | 5.0 GB |

  - The walk's nodes.tsv and edges.tsv were the same, byte for byte, as on
    a Mac from the same extract. walk.mokuji was not: 312.8 MB against
    319.2 MB from the same rows. The JS writer compresses with Node's zlib,
    which does not give the same bytes on x86 Linux as on ARM macOS.
  - check.py peaked at 13 GB on a Mac (SQLite's), and was not run there.
- **Checks as a gate.**
  - Each update runs the CLIs over `pipeline/routing.json`'s samples and
    stops before the upload unless every drive (ten, 関東 to 沖縄 and
    福江島, by motorway and off them, with the levels and with each
    hierarchy) and every walk (cli.ts's thirteen) is found, credited, of a
    sane length and speed, within 15% of the figures measured here where
    there are some, and no slower with a hierarchy than with the levels
    (over level 0, exactly as quick).
  - Run check.py against kenro on a fixed set of drives and walks, every
    build, and fail the build on a mismatch: not yet. CI needs kenro's
    loadable extension built (prebuilt and kept in the bucket, as the
    mokuji CLI is, would do), and check.py peaked at 13 GB.
  - Today's samples were picked by hand: 36 drives, 13 walks, and the turn
    cases in 関東. A few hundred random pairs across Japan would cover
    more.
  - kenro takes 21 to 24 s a drive pair over all of Japan's 13.8 M edges.
    A few hundred pairs would take one to two hours a build, less where
    check.py keeps only the edges near them.

### The format and mokuji

- **Payload offsets.**
  - Opening the drive file reads about 3 MB, the offsets of its 380,863
    blocks, before any route. That is a quarter to two-fifths of a long
    drive's bytes.
  - Reading them in chunks is mokuji's to decide, in the proposal for
    graph cells now with mokuji's maintainers (its question 3). Until then,
    the walk file uses coarser cells where paths are few.
- **Payloads are JSON.** No binary encoding has been tried. It would
  shrink the files and the parse time, which matters more if the Worker
  searches.

### The routers

- **A package.**
  - route.js, ch.js and walk-route/route.js become a library, with types
    and tests over small fixture files. `packages/whereabouts` holds the
    other readers.
  - The drive page uses the hierarchy.
  - mokuji's demo/routing shows the same layout on a made-up city, for the
    format's side of it.
- **Known gaps in the drives**, each written down in the READMEs:
  - a U-turn onto another level's parallel edge can go unseen at a
    shortcut's end (check.py would catch it; none of the drives did);
  - one point snapped far from a road gives a drive 0.3 min slower with
    the hierarchy, not looked into;
  - near the ends, the search takes the hierarchy's edges down only into
    vertices near the start or towards the destination, which can make a
    drive slower, never wrong;
  - streets far from both ends are never used;
  - points snap to the nearest vertex, which can be across a river or on an
    elevated road.
- **Rounds on short drives.** Since the unpack documents were cut smaller,
  each depth of shortcuts is a round: 東京駅 → 横浜駅 takes 8 rounds where
  it took 4. Reading a shortcut's children's documents ahead would take
  most of them back.
- **Walks of 7 to 20 km.** Rounds grow with the area A* explores, to 28
  for 13 km. Walks over 20 km are refused (Decided, 6). A hierarchy over
  the walking graph, built later, would bound the rounds as it does for
  driving.
- **Instructions and points on the way** (Decided, 7), in the library and
  in the API.

### Serving

- **R2 and its cache.** [docs/internals.md](../docs/internals.md) says how
  Cloudflare caches the place files, and the same applies here:
  - The Worker reads R2 in 64 KiB chunks, and keeps each in its data
    center's cache.
  - A cacheable miss through a custom domain drops `Range`, and fetches the
    whole object or 1 MiB ranges. Files over 512 MB (below Enterprise) are
    not cached.
  - So for A, or to share chunks between data centers, each file would also
    be uploaded as its 64 KiB chunks, about 13,000 objects for the three
    files here.
  - A custom domain also makes everything in the bucket public.
- **Upload** the files beside the others, versioned by date as the bucket
  already is: `scripts/publish.py routing-jp-drive` and `routing-jp-walk`, to
  `routing/<date>/jp-drive/` and `routing/<date>/jp-walk/`, with
  `routing/<kind>-latest.json` naming the last. Not listed in
  `/v1/datasets`, though `/files` serves them to anyone who knows the key.
- **The endpoint** (with B): a route a request, with:
  - limits on distance and on rounds;
  - the files' attribution in the answer, as `/attribution` gives for the
    others.
- **Load.** Measure CPU and memory in the Worker on long drives, and the
  cost per million against the table in README.md.

### Documentation

- The datasets and their licenses in docs/datasets.md.
- The endpoint in docs/api.md.
- Building and refreshing in docs/operations.md.
- The credit to show with a route.

## An order

1. Write the credit into the answers and the docs (Decided, 2); the
   drive files and their readers carry it. Take the lines and names in
   fetch.py and prepare.py, with the connectors' OSM nodes and OSM's
   junction names, and measure what they add (Decided, 3 and 7): done for
   drives in 関東, Japan's to be measured with the rebuild below.
2. Rebuild the drive file from the seven boxes. Move the build into the
   pipeline, with kenro's check as a gate and a larger random sample of
   pairs: in the pipeline, with a gate of fixed samples (福江島 among them,
   which the four boxes cut off); kenro's check and the random pairs are
   still to do. The rebuild is the update's first run.
3. Make the routers a package with tests.
   - Close the rounds on short drives.
   - Instructions and points on the way.
4. Upload to R2 (update-jp-drive.yml, update-jp-walk.yml). Measure the cache, and
   the Worker if it searches.
5. The endpoint or the client library, then the documentation.
6. Refresh on a schedule: done (update-jp-drive.yml, update-jp-walk.yml).
7. Later: a hierarchy over the walking graph, walks for a wheelchair, and
   true alternative routes.
