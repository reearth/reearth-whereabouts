# Re:Earth Whereabouts

[![Re:Earth Whereabouts — open search for places and routes](site/og-en.png)](https://whereabouts.reearth.land/)

Open search for places and routes, built from open data alone: place
names of the world, and Japan's addresses, postal codes, points of interest,
町丁目 and routes. Each dataset is a set of [Mokuji](https://github.com/reearth/mokuji)
files, published as they are: ask them through the free API, read them from
a browser with range requests, or download them and search offline.
<https://whereabouts.reearth.land>

## Datasets at a glance

Each is a collection of mokuji files under one manifest in the bucket
([Data](docs/operations.md#data)), described by [`/v1/datasets`](docs/api.md#get-v1datasets) and
answered at `/v1/<dataset>`. The files are the product: a page or an app
can read them itself, over range requests or from a copy on disk, with
[`@reearth/whereabouts`](packages/whereabouts), and the endpoints are that same
library run in the Worker.

| Dataset | Endpoint | Answers | Built from | Updated |
|---|---|---|---|---|
| `places` | `/v1/places`, `/v1/places/near` | Place names of the world (countries, cities, mountains, landmarks); the populated places (cities, towns, villages) nearest a point | [GeoNames](sources/geonames/README.md) | by hand |
| `jp-pois` | `/v1/jp-pois` | Japan's shops, restaurants, stations, schools, offices, airports, mountains, rivers, lakes; also near a point | [Overture](sources/overture-places/README.md), 国土数値情報 ([stations](sources/jp-ksj-n02/README.md), [schools and offices](sources/jp-ksj-facilities/README.md)), GeoNames' airports and natural features, named by [Wikidata](sources/wikidata-geonames/README.md), [厚生労働省's permits](sources/jp-mhlw-food/README.md) | weekly, when a source changes |
| `jp-postal` | `/v1/jp-postal` | Japan's postal codes, both ways | [Japan Post](sources/jp-postal/README.md) | weekly, when the table changes |
| `jp-address` | `/v1/jp-address` | Japan's addresses to the 町字, as typed or loosely written, with the census areas each is | [Address Base Registry](sources/jp-abr/README.md), linked to the [census small areas](sources/jp-estat-boundaries/README.md) | weekly, when the registry changes |
| `jp-reverse` | `/v1/jp-reverse` | The 町丁目 a point is in; the polygon of an address, an area code or a municipality | [census small areas](sources/jp-estat-boundaries/README.md), named by the registry | by hand, with each census |
| `jp-drive` | `/v1/jp-route?mode=drive` | Driving routes in Japan, with the roads' names and numbers and the named junctions | [Overture's roads](sources/overture-transportation/README.md), with [OSM](sources/osm-japan/README.md)'s junction names | monthly, with Overture's release |
| `jp-walk` | `/v1/jp-route?mode=walk` | Walking routes in Japan, up to 100 km | [OSM](sources/osm-japan/README.md)'s footways, paths and streets | weekly |

`places` is GeoNames' world; the `jp-` collections are Japan's own data.
`jp-drive` and `jp-walk` are the routing files, not a collection: one
endpoint, `/v1/jp-route`, reads both, and `download.sh` fetches them as it
does the collections ([Offline](#offline)).
`/v1/autocomplete` still answers place names and, with `types=poi`, POIs
ranked together, and [`/v1/search`](docs/api.md#get-v1searchqlimitdatasets) asks
several collections at once, a section each.

## The API

Free, with no key or sign-up. Each dataset answers at its own endpoint, and
`/v1/search` asks several at once, a section each:

```sh
curl -G https://whereabouts.reearth.land/v1/search --data-urlencode "q=東京タワー"
curl -G https://whereabouts.reearth.land/v1/jp-address --data-urlencode "q=東京都千代田区丸の内1-9-1"
curl "https://whereabouts.reearth.land/v1/jp-reverse?lat=35.6586&lon=139.7454"
curl -G https://whereabouts.reearth.land/v1/jp-reverse --data-urlencode "address=東京都渋谷区" -d geometry=geojson
curl "https://whereabouts.reearth.land/v1/jp-route?mode=drive&points=139.7671,35.6812;139.6223,35.4658"
```

| Endpoint | What it answers |
|---|---|
| `/v1/search?q=` | several datasets at once |
| `/v1/places?q=`, `/v1/jp-pois?q=` | names completed as typed; POIs also `near=` a point |
| `/v1/places/near?lat=&lon=` | the populated places nearest a point, anywhere |
| `/v1/jp-postal?q=` | a postal code to its addresses, an address to its codes |
| `/v1/jp-address?q=` | an address to its town, as typed or written loosely |
| `/v1/jp-reverse?lat=&lon=` | the 町丁目 a point is in |
| `/v1/jp-reverse?address=`, `?area_code=` | the polygons of an address, a census area, a municipality or a prefecture |
| `/v1/jp-route?mode=&points=` | a drive or a walk in Japan through two points or more, with its line, roads and turn-by-turn instructions |
| `/v1/datasets` | the catalog: each dataset's files, licenses and credits |
| `/files/<key>` | the files themselves, with range requests |

Every answer carries the credits of what it returns. A route is made from
OpenStreetMap and Overture Maps under the Open Database License, and has to
be shown with its `attribution` where its users see it, without a click
([docs/api.md](docs/api.md#credit)). The parameters, answers and ranking are
in [docs/api.md](docs/api.md), and the OpenAPI definition is at
<https://whereabouts.reearth.land/openapi.json> ([docs/openapi.json](docs/openapi.json)).

Operated by [Eukarya Inc.](https://eukarya.io/) as part of the
[Re:Earth](https://reearth.io/) ecosystem. This is a best-effort community
service: no SLA, no uptime guarantee, no support commitment. The endpoints
and the data may change or stop without notice; use it at your own risk,
and for production, keep a copy of your own ([Offline](#offline)).

## The files, from a browser

The catalog lists each dataset's files, and [mokuji](https://www.npmjs.com/package/mokuji)
reads them over range requests, fetching only the parts a query needs:

```js
import { MokujiIndex, lookupPrefix } from "mokuji";

const base = "https://whereabouts.reearth.land";
const { datasets } = await (await fetch(`${base}/v1/datasets`)).json();
const address = datasets.find((d) => d.id === "jp-address");
const town = await MokujiIndex.open(base + address.files.find((f) => f.role === "segment").url);
const q = town.normalize("東京都千代田区丸の内");
await lookupPrefix(town, q, 5, [q]);   // 丸の内1丁目, 2丁目, 3丁目
```

Each dataset's `query` in the catalog says how its files are asked.
[`@reearth/whereabouts`](packages/whereabouts/README.md) (on
[npm](https://www.npmjs.com/package/@reearth/whereabouts)) asks them as the API does, and is
what the Worker runs. Its
[`@reearth/whereabouts/route`](packages/whereabouts/README.md#routes) finds walks
and drives in Japan from the routing files, which `/v1/jp-route` reads too;
a route carries their credit (ODbL), to be shown with it.

## Offline

Every collection can be downloaded and searched with no server and no
network, and the routing files downloaded to find routes the same way:

```sh
curl -fsSL https://whereabouts.reearth.land/download.sh | sh -s -- jp-address jp-postal   # or: all (about 4 GB)
curl -fsSL https://whereabouts.reearth.land/download.sh | sh -s -- jp-walk   # 530 MB; jp-drive is 990 MB
```

`download.sh` (`scripts/download.sh`) needs only curl and `sha256sum` or
`shasum`. It saves each dataset's manifest and files under
`whereabouts-data/<id>/` as the bucket lays them out (the routing files as
`routing/` is, with one kind's files each: `jp-walk/jp-walk-latest.json`
and the dated folder it names), checks each against
[`SHA256SUMS`](docs/api.md#get-filesidsha256sums) before it replaces what was there,
and writes each one's credits beside it (`ATTRIBUTION.txt`, from
`/attribution/<id>.txt`) and `whereabouts-data/catalog.json`. Run again, it fetches only what
changed and removes the builds no longer served. How long a build is kept
here and how to tell a new one has been published, for a copy kept up to
date, are in [Keeping a copy](docs/api.md#keeping-a-copy). Without the script, the
same is `curl` for `SHA256SUMS` and each path it names, then `sha256sum -c
SHA256SUMS`. The copy is asked as the files online are, with mokuji and
each collection's `query`, with mokuji's libraries, or with
[`@reearth/whereabouts`](packages/whereabouts/README.md) (`npm install
@reearth/whereabouts`; the samples below are ES modules, run as `.mjs`
files):

```js
import { openAsBlob } from "node:fs";
import { connect } from "@reearth/whereabouts";

const whereabouts = await connect("whereabouts-data", { read: (p) => openAsBlob(`whereabouts-data/${p}`) });
await whereabouts.address("東京都千代田区丸の内1-9-1");   // the town, from disk
```

The routing files are routed over with
[`@reearth/whereabouts/route`](packages/whereabouts/README.md#routes). Each
kind's manifest names its files, under a dated folder; opened from Blobs,
the line file and the hierarchies are given as Blobs too:

```js
import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import { openDrive, openWalk } from "@reearth/whereabouts/route";

// A file of a kind's copy, by its name, where its manifest says it is.
async function routing(id) {
  const dir = `whereabouts-data/${id}`;
  const { files } = JSON.parse(await readFile(`${dir}/${id}-latest.json`, "utf8"));
  return (name) => openAsBlob(`${dir}/${files.find((f) => f.path.endsWith(`/${name}`)).path}`);
}

const walkFile = await routing("jp-walk");
const walk = await openWalk(await walkFile("walk.mokuji"), { lines: await walkFile("walk-lines.mokuji") });
await walk.route([[139.6989, 35.6915], [139.6917, 35.6896]]);   // 新宿駅西口 → 都庁

const driveFile = await routing("jp-drive");
const drive = await openDrive(await driveFile("drive.mokuji"), {
  lines: await driveFile("drive-lines.mokuji"),
  hierarchies: [await driveFile("drive-ch2.mokuji"), await driveFile("drive-ch2-local.mokuji")],
});
const r = await drive.route([[139.7671, 35.6812], [139.6223, 35.4658]]);   // 東京駅 → 横浜駅
if (r.found) console.log(r.seconds, r.metres, r.attribution);   // show the attribution with the route
```

With [mokuji](https://www.npmjs.com/package/mokuji) alone (`npm install
mokuji`), its `mokuji/routing` finds the same walk, its line, the paths'
names and its instructions (their metres along the line, where the
package's are the file's); a drive is in
[With mokuji/routing alone](packages/whereabouts/README.md#with-mokujirouting-alone):

```js
import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import { RoutingGraph, RoutingLines, instructions, stepsOf } from "mokuji/routing";

const dir = "whereabouts-data/jp-walk";
const { files, attribution } = JSON.parse(await readFile(`${dir}/jp-walk-latest.json`, "utf8"));
const file = (name) => openAsBlob(`${dir}/${files.find((f) => f.path.endsWith(`/${name}`)).path}`);

const graph = await RoutingGraph.open(await file("walk.mokuji"));
const lines = await RoutingLines.open(await file("walk-lines.mokuji"), graph);
// A walk starts and ends where a vertex's flags (its third number) have bit 1.
const route = await graph.route([139.6989, 35.6915], [139.6917, 35.6896], { snapTo: (v) => (v.number(2) & 1) !== 0 });
const { line, edges } = await lines.follow(route.edges);
// A way named by its name and its ref, as the package names it.
const told = instructions(line, [stepsOf(line, edges, (e) => ({ name: e.attributes?.[0] || null, routes: e.attributes?.[1] ? [e.attributes[1]] : [] }))]);
// route.cost: decimetres walked (steps weigh more); line: [[lon, lat], …]
// along the paths; edges[i].attributes: each path's [name, ref]; told: turn
// by turn, [{ type: "depart", name, metres }, { type: "turn", direction }, …];
// attribution: the credits to show with the route
```

## Credits

Each dataset is under its sources' licenses, and every one may be used
freely, commercially too, with its credits shown:
[/attribution](https://whereabouts.reearth.land/attribution) lists them, and
`/attribution/<id>.txt` gives a dataset's as text.

## Development

```sh
pnpm install
pnpm test        # the Worker in the Workers runtime, against test/fixtures
pnpm typecheck   # the Worker, packages/whereabouts and the scripts
pnpm dev         # the site, the Worker and the route Worker on localhost
```

A push to `main` deploys. Running with real data, the bucket's layout,
publishing and deploying are in [docs/operations.md](docs/operations.md).

## Documents

- [docs/api.md](docs/api.md): every endpoint, its parameters and answers,
  and how results are ranked.
- [docs/datasets.md](docs/datasets.md): how each dataset is built from its
  sources (`sources/`, `indexes/`, `pipeline/`), and the license policy.
- [docs/files.md](docs/files.md): what the files hold, how they are keyed
  and listed, and the versions of their formats.
- [docs/internals.md](docs/internals.md): how the Worker reads the files and
  caches them, latency, query demand and warming.
- [docs/operations.md](docs/operations.md): running locally, the data in the
  bucket, weekly rebuilds and publishing, deploying.
- [docs/query-demand.md](docs/query-demand.md): what is recorded of queries.
- [site/DESIGN.md](site/DESIGN.md): the landing page's rules.

## License

MIT
