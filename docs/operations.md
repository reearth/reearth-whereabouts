# Running and publishing

Running the Worker locally, the data in the bucket and how a collection is
rebuilt and published, deploying, and publishing @reearth/whereabouts to
npm. How each dataset is built from its
sources is in [datasets.md](datasets.md).

## Running locally

```sh
pnpm install
pnpm seed:local        # test fixtures into the local bucket, under fixtures/
pnpm dev --var PLACES_MANIFEST:fixtures/manifest.json --var WARM_SECRET:dev
curl 'http://localhost:8787/v1/autocomplete?q=lon&limit=3'
```

To serve the real shards locally, point `SHARDS` at a directory holding them
(the mokuji repository's `tmp/shards`); this puts `data/v0/manifest.json` and
every shard it names, and `JP.mokuji`, under `v0/` in the local bucket:

```sh
SHARDS=../mokuji/tmp/shards pnpm seed:local
pnpm dev
```

To serve a build from `pipeline/build.py` instead, point `BUILD` at it; this
puts its `manifest.json` and every segment in it under `v1/` (the directory's
name):

```sh
BUILD=build/v1 pnpm seed:local
pnpm dev --var PLACES_MANIFEST:v1/manifest.json
```

`pnpm dev` runs both Workers, the Worker and the route Worker
(`route/wrangler.jsonc`, below), the second reached by the first's `ROUTE`
binding as in production. `/v1/jp-route` reads `routing/<kind>-latest.json`
in the local bucket: put a build's files under `routing/<label>/<kind>/`
and its manifest with its paths under `<label>/<kind>/`, as
`scripts/publish.py` uploads them (`pnpm exec wrangler r2 object put
reearth-places/<key> --local --file <file>`).

`pnpm test` runs the tests in the Workers runtime
(`@cloudflare/vitest-plugin`) against two small shards in
`test/fixtures`, which `test/fixtures/build.sh` rebuilds with the mokuji CLI
`pipeline/tools.json` pins (`python3 pipeline/mokuji.py` prints its path); CI
checks that they are what it makes. The route Worker runs in the tests'
own isolate as the `ROUTE` binding (`test/route-files.ts`): it is given
only its own bindings, but shares the Worker's module state and cache,
which in production it does not.

The Worker, `packages/whereabouts` and the scripts are TypeScript, run as they
are: wrangler and vitest bundle them, and Node 24 or later strips the types
of `node scripts/<name>.ts`. Imports name the `.ts` files and only syntax
that erases is used (`tsconfig.base.json`). `pnpm typecheck` checks them
(`tsconfig.json` for the Worker, the package and the tests against the
Workers runtime, `scripts/tsconfig.json` for the scripts); `pnpm types`
rewrites `worker-configuration.d.ts` after a change to `wrangler.jsonc`.

## Data

The bucket holds mokuji files and one manifest per dataset version:

```
places/manifest.json       the collection PLACES_MANIFEST names: segments, places_codes, places_planet, places_countries and places_near in one dated folder, with build_inputs (since 2026-11-24)
places/<date>/planet.mokuji          every shard in one file, for queries without countries=, 546 MiB
places/<date>/AF.mokuji … SA.mokuji  seven continent shards, each with a region
places/<date>/iata.mokuji            airport codes, listed under places_codes
places/2026-10-01/JP.mokuji          Japan alone, for measurement with file= (copied by hand; publish.py uploads only what the manifest lists)
places/<date>/countries/XX.mokuji    one file per country, for prefer=
places/<date>/near.mokuji            the populated places by geohash cell, for /v1/places/near
places/<date>/sources.lock.json, attribution.json  what the build read, and its credits
jp-pois/manifest.json      Japan's POIs, JP_POIS_MANIFEST (/v1/jp-pois, and types=poi): its segment and near index in one dated folder, the stations' source under pois_stations, and what the build was made from under pois_inputs (pois/, deleted, until 2026-11-24)
jp-pois/<date>/JP.mokuji      Overture Places, 国土数値情報's stations, schools and offices, and 厚生労働省's restaurant permits in Japan, 333 MiB, with JP as its region
jp-pois/<date>/JP.near.mokuji the near index for near=, 410 MiB
jp-pois/<date>/manifest.json  the build's own manifest; previous-manifest.json, the one it replaced
jp-pois/<date>/sources.lock.json, attribution.json  what the build read, and its credits
jp-postal/manifest.json    the postal codes JP_POSTAL_MANIFEST names (/v1/jp-postal), into one dated folder, with build_inputs (since 2026-11-20)
jp-postal/<date>/postal.mokuji  Japan Post's table (2026-10-30 in the first), 2.2 MB
jp-address/manifest.json   the addresses JP_ADDRESS_MANIFEST names (/v1/jp-address), with the fuzzy file under jp_address_fuzzy (since 2026-11-20)
jp-address/<date>/town.mokuji   the Address Base Registry's towns and municipalities (2026-11-20 in the first), 4.7 MB; 10.0 MB with each town's census areas
jp-address/<date>/fuzzy.mokuji  the same as bigrams, for the fuzzy search, 17.6 MB
jp-reverse/manifest.json   the 町丁目 boundaries JP_REVERSE_MANIFEST names (/v1/jp-reverse), into one dated folder (since 2026-11-24), the municipalities under jp_reverse_municipalities
jp-reverse/<date>/chome.mokuji  the census's 2020 small areas with the registry's names, 93.3 MB; 95.3 MB keyed by their codes too, with their counts
jp-reverse/<date>/municipality.mokuji  the municipalities and prefectures, each the union of its areas, 10.2 MB
routing/<date>/jp-drive/, routing/<date>/jp-walk/  the routing files /v1/jp-route reads, by routing/<kind>-latest.json (Routing files, below)
_private/osm-japan/japan-latest.osm.pbf, fetch.lock.json  OSM's Japan extract the walk and drive updates read, kept up to date with Geofabrik's diffs (sources/osm-japan/README.md); not served
```

Builds are no longer numbered: each collection's manifest points into a
dated folder, and the bucket keeps the folder served and the ones before
it (three for the weekly collections; above), so rolling back is
rewriting the manifest. The numbered versions before that (`v0` to `v3`,
`pois-v1` to `-v6`, `jp-postal-v1`, `jp-address-v1` and `-v2`,
`jp-reverse-v1` and `-v2`) were deleted by 2026-11-24.

A build whose files a Worker cannot read waits for that Worker: deploy it
first, then publish. The POI payload's eleventh column (`lines`, since the
stations), the compact ids and `pois_near`, `pois_stations` and `cover`
in the manifest are each read by the Workers since the commit that added
them, and a Worker reads the builds before them as it did; so are the
address payload's census areas (`town-payload` in its metadata), the area
and municipality keys of `jp-reverse`, its payload's `MUNICIPALITY_CODE`,
`POPULATION` and `HOUSEHOLDS`, and `jp_reverse_municipalities`. A build whose
new column a Worker before ignores (`wikidata`, v4 and pois-v7) waits too:
the answer cache keys an answer by the manifest's ETag, not by the Worker
(`answerKey`), so what the Worker before answered from the new files, with
no `wikidata`, the new one would serve for up to seven days. The weekly POI
update rebuilds on its own when `pipeline/pois.py` or `policy.py` changes
(`--changed`), so the deploy of the commit that adds such a column has to
land before the next Monday's run.

Every collection is uploaded by `scripts/publish.py <collection>` (above,
"Monthly POIs, postal codes and addresses"): with rclone, through R2's S3
API, which takes files over Wrangler's 300 MiB (the planet is 546 MiB, the
POIs' near file 370), the files first and the manifest last (MANIFEST.md
§6: a manifest that names a missing file fails every query that opens
it). `rclone.conf.example` is the remote, `r2`, without keys; with
1Password, copy `.env.rclone.example` to `.env.rclone`, which git ignores,
point it at the item holding an R2 API token's keys, and run under
`op run`:

```sh
op run --env-file=.env.rclone -- python3 scripts/publish.py places --build build/places --label "$(date -u +%F)"
```

Without it, copy `rclone.conf.example` to `rclone.conf` and fill in the keys.

A version that no one relies on yet can be rebuilt in place: its files
uploaded again under their keys, and its manifest last, which lists their
new hashes. The Worker reads a file by its hash in the manifest (How it
reads), so it moves to the new files when it next reads the manifest,
within two minutes. Until then the old build is answered from the chunks
cached under its hashes, and a read that misses them fails rather than
mixing two builds, the old manifest's sizes being no longer the files'. A version that is relied on goes under new keys, with a new
manifest, so that a reader holding the old one is not broken, and so does a
change of what a version lists (adding the planet, say).

### Monthly POIs, postal codes and addresses

The POIs are no longer versioned by hand. `.github/workflows/update-jp-pois.yml`
runs every Monday (and by hand), and rebuilds them when what they are made
from has changed since the build served (`scripts/publish.py jp-pois
--changed`: Overture's latest release, the month of 厚生労働省's permits, the
国土数値情報 files `source.json` names, the tree of `pipeline/`, `sources/`
and `indexes/jp-pois.json`). It fetches and normalizes every source of
`jp-pois` and GeoNames for the anchors, builds, and then:

1. `scripts/check-pois.ts` asks the build the queries of
   `scripts/pois-expect.json` (東京タワ, 新宿駅, 岡本駅, 開成高等学校,
   たらこスパ...) and stops if a first result is not the one expected;
2. `scripts/publish.py jp-pois` uploads the files to `jp-pois/<date>/`, never to be
   rewritten, stops if a file is more than 15% larger or smaller than the
   one served, then replaces `jp-pois/manifest.json`, the one object the Worker
   re-reads (within two minutes), with the build's manifest pointed at that
   folder, keeping the old one as `jp-pois/<date>/previous-manifest.json`;
3. two and a half minutes later, `scripts/smoke.ts` asks production, and if
   it fails the previous manifest is put back;
4. dated folders beyond the three newest are deleted.

The folder is the UTC date the run published on. A second run that day
writes the same folder again, so a build found broken can be replaced the
same day; the switch is as safe as to a new folder (files are read by their
hashes), and the rollback is to the day before's build.

A failure opens an issue. Rolling back by hand is copying a
`previous-manifest.json`, or another folder's `manifest.json` with its paths
prefixed by the folder, to `jp-pois/manifest.json`; no deploy is needed.

The workflow runs in the `production` environment and needs its secrets
`R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (an R2 token with Object Read &
Write on reearth-places alone, which rclone reads as
`RCLONE_CONFIG_R2_*`). The mokuji CLI is not compiled there:
`pipeline/mokuji.py` downloads the binary of the release `pipeline/tools.json`
pins from reearth/mokuji's GitHub releases, and checks it against the hash in
`tools.json`. A new pin is the release's version, the commit its tag names,
and the hashes from its checksums file:

```sh
V=0.4.0
gh release download v$V -R reearth/mokuji -p "mokuji_${V}_checksums.txt" -O -   # the tarballs' sha256, into tools.json
gh api repos/reearth/mokuji/commits/v$V -q .sha                              # into tools.json
```

A changed `tools.json` is a change to the POI, postal and address builds'
code (`scripts/publish.py`), so the next Monday's updates rebuild and publish
those with the new CLI. The places collection and jp-reverse are rebuilt by
hand, and serve files from the CLI before until they are; the Worker reads
both (a test reads `test/fixtures/legacy/east.mokuji`, from before 0.1.0).
Before the first Monday after a new pin, a `force` run of the POI update shows
whether its build still fits the runner's memory.

The same publish runs from a working copy:

```sh
op run --env-file=.env.rclone -- python3 scripts/publish.py jp-pois --build build/jp-pois --label "$(date -u +%F)"
```

`.github/workflows/update-jp.yml` does the same for the postal codes and
the addresses on Mondays: when Japan Post's table or the Address Base
Registry's town master has a new Last-Modified, or when `pipeline/jp.py`,
`mokuji.py`, `tools.json` or the source's folder changed, it fetches the
source, builds with `pipeline/jp.py`, asks the build a few known queries
(`scripts/check-jp.py`), and publishes with `scripts/publish.py <dataset>`
under `<dataset>/<date>/`, switching its manifest (JP_POSTAL_MANIFEST,
JP_ADDRESS_MANIFEST). The address build links each town to its census
areas again with every registry, so it fetches the census boundaries too
(`sources/jp-estat-boundaries`, with GDAL). The census boundaries of
`/v1/jp-reverse` change every five years and are built by hand.

#### The relay in Tokyo

The registry's CloudFront distribution refuses every request from outside
Japan (403, "configured to block access from your country"), the HEAD that
asks its Last-Modified too, and GitHub's runners are in the United States.
The address job asks it, and e-Stat, through `whereabouts-fetch-jp`
(`relay/`), a Worker placed near AWS Tokyo
(`placement.region = "aws:ap-northeast-1"`) that fetches what it is asked
for from three hosts (redirects too, to those hosts alone) and answers
its status, body and the headers the fetch scripts read. The fetch scripts and
`publish.py`'s change check go through it when `JP_RELAY` is set
(`pipeline/relay.py`); unset, as from Japan, they ask the sources
themselves.

- `JP_RELAY`: the production environment's variable,
  `https://whereabouts-fetch-jp.reearth.workers.dev`.
- `JP_RELAY_TOKEN`: the production environment's secret, the same as the
  relay's `RELAY_TOKEN` (`wrangler secret put RELAY_TOKEN -c relay/wrangler.jsonc`).
  A new token goes to both.
- The relay is deployed with the Worker (`deploy.yml`). A placement hint
  applies to fetch handlers only, so the runners ask it; a cron trigger in
  the relay would run anywhere.

A 403 from the registry through the relay means the registry took it for
a request from outside Japan: the change check and the fetch print the
refusal's headers, CloudFront's POP (`X-Amz-Cf-Pop`) among them. The relay
answers 502 with the reason when it cannot reach a source.

### Japan

The postal code, address and 町丁目 files are built here by
`pipeline/jp.py`, each from its sources' corpus scripts (copied from
mokuji's demos at a0df2ff and 51b710c, whose corpora they reproduce byte
for byte), with JP as the manifest's region; each file records the hashes,
URLs and dates of the tables it was built from (`mokuji info`).

| Collection | Built by | From | Rebuilt |
|---|---|---|---|
| `jp-postal` | `pipeline/jp.py postal` | `sources/jp-postal` (Japan Post's table) | weekly by `update-jp.yml` |
| `jp-address` | `pipeline/jp.py address` | `sources/jp-abr` (the registry's 町字), linked to `sources/jp-estat-boundaries` | weekly by `update-jp.yml`, through the relay |
| `jp-reverse` | `pipeline/jp.py reverse` | `sources/jp-estat-boundaries` (the 2020 census's small areas) and `sources/jp-abr` | by hand |

`jp-reverse` needs GDAL (`ogr2ogr`) to fetch and to unite the
municipalities, and takes about ten minutes on a laptop (47 prefectures'
coverings at once, then two and a half for the municipalities). By hand:

```sh
python3 sources/jp-abr/fetch.py --out work/jp-abr
python3 sources/jp-estat-boundaries/fetch.py --out work/jp-estat-boundaries
python3 pipeline/jp.py reverse --work work --out build/jp-reverse
python3 scripts/check-jp.py reverse build/jp-reverse
op run --env-file=.env.rclone -- python3 scripts/publish.py jp-reverse --build build/jp-reverse --label "$(date -u +%F)"
```

The addresses by hand, from Japan (or anywhere with `JP_RELAY` and
`JP_RELAY_TOKEN` set) and from a committed tree (`publish.py` refuses a
build of uncommitted changes):

```sh
python3 scripts/publish.py jp-address --changed   # exit 0: rebuild
python3 sources/jp-abr/fetch.py --out work/jp-abr
python3 sources/jp-estat-boundaries/fetch.py --out work/jp-estat-boundaries
python3 pipeline/jp.py address --work work --out build/jp-address
python3 scripts/check-jp.py address build/jp-address
op run --env-file=.env.rclone -- python3 scripts/publish.py jp-address --build build/jp-address --label "$(date -u +%F)"
```

A build meant to be larger or smaller than the one served by more than 15%
(the address file with its census areas, twice the one before) is
published by hand with `--resized`, which skips that check.

The place names are rebuilt from the day's GeoNames and published by
`.github/workflows/update-places.yml`, run by hand (Actions, "Update place
names", Run workflow): it fetches and normalizes GeoNames, builds
`indexes/places-world.json`, checks the build with `scripts/check-places.ts`,
and publishes it with `scripts/publish.py places`, which puts the previous
manifest back if production then fails `scripts/smoke.ts`. Its job has the
`production` environment's R2 keys, as the POI update's does. `resized`
publishes a build more than 15% larger or smaller than the one served
(`--resized`). A run that fails after its build keeps the build as its
artifact `places-build` for 7 days; `build_run`, that run's id, publishes it
without fetching and building again, in a folder of the day it is published
(the manifest's `build_inputs` keeps the GeoNames version and commit it was
built from). Nothing watches GeoNames, so nothing
runs it on a schedule.

### Routing files

The drive and walk files of pipeline/drive-route and pipeline/walk-route are
built for all of Japan and uploaded. `/v1/jp-route` (docs/api.md) reads
the last upload of each kind, by the manifest `ROUTE_DRIVE_MANIFEST` and
`ROUTE_WALK_MANIFEST` name (`routing/jp-drive-latest.json`,
`routing/jp-walk-latest.json`; src/route.ts), re-checked every minute as the
collections' manifests are. They are not a collection, but `/v1/datasets`
lists them after the collections, as `jp-drive` and `jp-walk`, by the same
manifests (src/catalog.ts, ROUTINGS), so the landing page and `/attribution`
show them, and `scripts/download.sh` fetches them by
`/files/routing/<id>/SHA256SUMS`, which the Worker makes from the manifest
(src/catalog.ts, routingSha256sums). `/files` serves every key outside
`_private/`, so anyone who knows a file's key can read them.

An upload is therefore served within two minutes, with no smoke test and
no switch back: a build the gate passed but that answers wrongly is put
right by uploading a fixed one, or the build before it again, under a label
not used yet (`--label`). A second publish under the same label rewrites
the files in place, which isolates still on the old manifest may read, and
cache under the old hashes, for up to two minutes.

| Kind | Files | From | Built by | Rebuilt |
|---|---|---|---|---|
| jp-drive | drive.mokuji, drive-lines.mokuji, and the four hierarchies drive-ch, -ch-local, -ch2 and -ch2-local | `sources/overture-transportation` (Overture's roads), with junction names, toll roads and 自動車専用道路 from `sources/osm-japan` | `.github/workflows/update-jp-drive.yml` | asked every Tuesday: built when Overture has released (monthly) or the code changed |
| jp-walk | walk.mokuji, walk-lines.mokuji | `sources/osm-japan` (Geofabrik's extract) | `.github/workflows/update-jp-walk.yml` | every Wednesday, when the extract (daily) or the code changed |

The files follow mokuji's routing profiles: drive.mokuji and walk.mokuji
`graph-cells` (the drive file with the turn rules as its transitions and
`turn-back`), the hierarchies `graph-ch` (with `ends`, `turn-back` and
`places`), and the two line files `graph-lines`, so that mokuji/routing
alone routes over them (packages/whereabouts/README.md, "With
mokuji/routing alone"). The route Worker reads one version of each:
`drive-route` 2, `drive-ch` 7, `drive-lines` 2 and `walk-lines` 2 (attrs in
each file's metadata). A file of another version is refused, with an error
to build it again, and the route answers 503 for that mode until the files
are rebuilt and uploaded: a change of version is a deploy and a rebuild
of both kinds together (the workflows below see the code changed), and the
upload's size check (below) may need the workflows' `resized` where a
file's size moved.

The bucket:

```
routing/<date>/jp-drive/*.mokuji   the files, with manifest.json (each file's size and sha256, and the sources' credits),
routing/<date>/jp-walk/*.mokuji    sources.lock.json (what was read, and the commit) and attribution.json
routing/jp-drive-latest.json       the manifest of the last upload, its paths under <date>/,
routing/jp-walk-latest.json        and build_inputs: what the next run compares with
```

The scripts are in pipeline/drive-route and pipeline/walk-route (in proto/
while the routers were prototypes); `pipeline/routing.py` is what the
pipeline adds around them, with `pipeline/routing.json` for what each kind
is made of:

1. `licenses`: every source under ODbL (the `odbl` family), as the files
   say they are, apart from the `permissive` ones; `scripts/validate.py`
   checks `pipeline/routing.json` in CI the same way.
2. The sources' `fetch.py` (each writes `fetch.lock.json`), then the
   build steps in the order the trial on GitHub's runner proved
   (proto/TOWARD-RELEASE.md, Building): for the drives fetch, junctions
   and motorroads, prepare, build, and `ch.ts` four times, a job each; for the walks
   prepare and build. One heavy step runs at a time on each runner, with
   12 GB of swap made first.
3. `gate`: the drives of `pipeline/routing.json` (関東, 名古屋, 仙台,
   新潟 to 金沢, 札幌 to 函館, 四国, 九州, 福江島, 沖縄), by motorway and off
   them, with the levels and with each hierarchy, and the walks of
   pipeline/walk-route/cli.ts. Each must be found and credited to every source
   under ODbL. A drive must snap within 1 km of its ends, be no shorter than
   the straight line less that, at most 2.5 times it, and average 8 to
   100 km/h; where routing.json gives km and minutes (four drives by
   motorway) or km (the walks), within 15% of them. A hierarchy's drive is
   no slower than the levels', and over level 0 exactly as quick. kenro's exact check (pipeline/*-route/check.py) is not run: it needs
   kenro's loadable extension built, and peaked at 13 GB.
4. `assemble`: manifest.json, sources.lock.json and attribution.json beside
   the files.
5. `scripts/publish.py routing-jp-drive` (or `routing-jp-walk`): the files to
   `routing/<date>/<kind>/`, their sizes checked in the bucket and held to
   within 15% of the last upload's (`--resized` skips that), then
   `routing/<kind>-latest.json`; the kind's folders beyond the three newest
   are deleted. A one-off migration, to be removed once each kind has had
   a jp- upload: the kind's objects from before the jp- rename,
   `routing/<date>/drive/` (or `walk/`) for every date and
   `routing/drive-latest.json` (or `walk-latest.json`), are then deleted
   too (never a folder the new `jp-<kind>-latest.json` names, which only
   names its `jp-<kind>/` folder); with
   `--dry-run`, listed. Until that upload, `jp-<kind>-latest.json` may be a
   copy of the old manifest naming the old folders: the size check matches
   files by name, `--changed` reads only `build_inputs`, and the pruning
   above counts only `jp-<kind>/` folders.

   If the upload fails, the files it was given are kept as the run's
   artifact `jp-drive-build` (or `jp-walk-build`) for 7 days. The workflow
   run by hand with `build_run`, that run's id (and `resized`, after the
   size check), uploads them again without building or asking `--changed`,
   from any branch: it fetches the commit they were built from, whose code
   the upload records.

Each workflow first asks `scripts/publish.py routing-<kind> --changed`
whether Overture's latest release (drives) or Geofabrik's extract (walks),
or the code that builds the files, differs from the last upload's, and runs
by hand with `force` to build anyway. Both use the `production`
environment's R2 keys, as the other updates do. A failure opens an issue.

## Deploying

A push to `main` deploys (`.github/workflows/deploy.yml`): the tests, then
`wrangler deploy` of the route Worker and then of the Worker (`pnpm run
deploy`) in the `production` environment with the organization's
`CLOUDFLARE_API_TOKEN`, then `scripts/smoke.ts`, which asks every endpoint
one question with a known answer and reads the first bytes of every file
`/v1/datasets` lists. A red smoke test leaves the new version serving; roll
back with `git revert`, or `pnpm exec wrangler rollback` for the version
before. `workflow_dispatch` deploys `main` again by hand. Pull requests run
the tests and `wrangler deploy --dry-run` (`.github/workflows/ci.yml`).

By hand, from a committed tree:

```sh
pnpm exec wrangler secret put WARM_SECRET   # only to turn warming on
pnpm run deploy
pnpm run smoke
```

For up to five minutes after a deploy, a URL asked before it can still be
answered by the version before: the edge keeps an API answer for as long
as its `Cache-Control` says (`max-age=300`), whatever the request's own
`Cache-Control` asks. The smoke test asks under URLs of its own.

Data is not deployed by either: files go up to the bucket as
[Data](#data) says, and a manifest is switched in `wrangler.jsonc`, which
the push then deploys.

The Worker needs the R2 bucket `reearth-places` (binding `reearth_places`), the
Analytics Engine dataset `places_query_demand_1` (binding `query_demand`,
created on the first write), and the custom domains `whereabouts.reearth.land`
and `places.reearth.land`, the former name, kept for the links and scripts
already out with it. The Cache API does not work on workers.dev, so the
custom domains are the only routes.

The route Worker, `whereabouts-jp-route` (`route/wrangler.jsonc`,
`src/route-worker.ts`), answers `/v1/jp-route`: the Worker forwards it there
through its `ROUTE` service binding, and passes its answer on, keeping a
200 in its answer cache for a day (docs/api.md, `/v1/jp-route`). A walk
with a leg over 20 km is searched along a drive, and reads the drive files
too (drive.mokuji and drive-ch2-local.mokuji). The key names the routing
manifest's ETag (for such a walk, the drive manifest's as well) but not the code: after a deploy that
changes what a route answers, a route asked before it is answered as it
was until its day is up, or new files are uploaded. A route
search holds tens of MB, and an isolate that goes over 128 MB is killed
with every request in it, so routes are searched in isolates of their own,
one drive, one walk with a leg over 20 km, or up to three other walks at a
time in each (`src/admit.ts`), the others waiting in line; a request that
finds no room within 5 s is answered 503 with `Retry-After`. It has no
routes of its own and no workers.dev name, reads the same bucket with the same code (the chunk
cache of `src/read.ts`, in a cache of its own), and is deployed first,
since the Worker's binding names it. To roll back, roll back each Worker
(`pnpm exec wrangler rollback`, and `-c route/wrangler.jsonc` for the
route Worker); the Worker of the version before this one did not forward
routes and needs no route Worker. Whether the Cache API keeps its chunks when
it is reached only through a service binding is not documented: after its
first deploy, ask the same route twice with `Cache-Control: no-cache` (or
the second would be the Worker's kept answer) and check the second answer's
`Server-Timing` for `chunk_miss;desc="0"`. If it is not 0, every read is
an R2 read, and the route Worker needs a route of its own on the custom
domain (or `/v1/jp-route` back in the Worker).

## Publishing @reearth/whereabouts

`packages/whereabouts` goes to npm from a tag
(`.github/workflows/publish-whereabouts.yml`), by trusted publishing: npm
trusts that workflow, so no npm token is kept in the repository. The
workflow refuses a tag that is not on `main`, a tag that is not
`whereabouts/v` and the package's version, and a private package; it
installs the package's own dependencies, packs it with pnpm (only pnpm puts
`publishConfig.exports`, the built `dist/`, in place of `exports`; the
build checks the types, and pnpm adds the repository's LICENSE) and
publishes the tarball with provenance. It does not run the tests: CI ran
them on `main`.

1. Set `version` in `packages/whereabouts/package.json` on `main`, and let
   CI pass on that commit.
2. Tag it and push the tag:

   ```sh
   git tag whereabouts/v0.2.0 && git push origin whereabouts/v0.2.0
   ```

mokuji is a peer dependency (`^0.8.0`): a mokuji of another minor version
needs that range raised with it.

**Before the first.** npm sets a trusted publisher only on a package that
exists, so the first version is published by hand, logged in to npm
(`npm login`) as someone who can publish under `@reearth`, from a clean
checkout of the commit to be tagged:

```sh
pnpm install --frozen-lockfile
cd packages/whereabouts && pnpm pack --pack-destination "$TMPDIR"
npm publish "$TMPDIR/reearth-whereabouts-0.1.0.tgz" --access public
```

Then:

- In the package's settings on npm, *Trusted Publisher*: GitHub Actions,
  organization `reearth`, repository `reearth-whereabouts`, workflow
  `publish-whereabouts.yml`, environment `npm`. Once a version has gone out
  that way, *Publishing access*: require two-factor authentication and
  disallow tokens.
- In the repository's settings, the environment `npm`, its deployments
  limited to tags `whereabouts/v*`. npm trusts the workflow only in that
  environment, and a workflow that names an environment that does not exist
  makes one with no limits.
- Tag the commit published by hand `whereabouts/v0.1.0` too, so that a tag
  names every version published: its run fails at publishing, since npm
  already has 0.1.0, and publishes nothing.
