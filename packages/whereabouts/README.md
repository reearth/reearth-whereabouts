# @reearth/whereabouts

Re:Earth Whereabouts' files asked as its API asks them, in a browser, a
worker or Node, over HTTP range requests or from files on disk. Only the
parts of a file a query needs are read, with
[mokuji](https://www.npmjs.com/package/mokuji). The Worker runs this same
library.

```sh
npm install @reearth/whereabouts
```

```js
import { connect } from "@reearth/whereabouts";

const whereabouts = await connect("https://whereabouts.reearth.land");
await whereabouts.autocomplete("jp-pois", "東京タワ");
await whereabouts.address("東京都千代田区丸の内1-9-1");
await whereabouts.reverse(35.6586, 139.7454);   // the 町丁目 a point is in
await whereabouts.near(35.6586, 139.7454);   // the populated places nearest it
```

Offline, it reads a copy `download.sh` made instead: see
[Offline](https://github.com/reearth/reearth-whereabouts#offline). mokuji
is a peer dependency, installed with it: the files the functions take are
opened with the app's own mokuji, so there is one copy of it.

| Import | What it has |
|---|---|
| `@reearth/whereabouts` | `connect()`: a catalog and its collections, online or from a copy on disk; and under it, a collection opened from its manifest (`openManifest()`) and asked with `complete()`, `nearby()`, `postal()`, `address()`, `reverse()` and `reverseArea()` |
| `@reearth/whereabouts/route` | walking and driving routes |

What the files hold, which this package reads, is in
[docs/files.md](https://github.com/reearth/reearth-whereabouts/blob/main/docs/files.md): it refuses files of a format, or a
major version of one, it does not read. The API and its answers are in
[docs/api.md](https://github.com/reearth/reearth-whereabouts/blob/main/docs/api.md); connecting
to the files is in the [README](https://github.com/reearth/reearth-whereabouts#the-files-from-a-browser).

## Under connect()

A collection opened from its manifest, with mokuji opening each file it
names, is asked with the functions `connect()` asks with:

```js
import { MokujiIndex } from "mokuji";
import { address, complete, credits, openManifest, poiCredits } from "@reearth/whereabouts";

const open = async (id) => {
  const url = `https://whereabouts.reearth.land/files/${id}/manifest.json`;
  return openManifest(await (await fetch(url)).json(), (path) => MokujiIndex.open(new URL(path, url).href));
};
const pois = await open("jp-pois");
const { places } = await complete(pois, "東京タワ", 10, { exactRatio: 0.8, spreadStations: true });   // POIs, as /v1/autocomplete ranks them
poiCredits(pois, places);
const towns = await open("jp-address");
await address(towns.collection.segments[0], towns.fuzzy?.(), "東京都千代田区丸の内1-9-1", 10);
credits(towns);
```

`postal`, `address`, `reverse` and `reverseArea` take the collection's
file, `collection.segments[0]`; `address` also its fuzzy file
(`fuzzy?.()`) and `reverseArea` its municipality file
(`await municipalities?.()`). `nearby` takes `await places.nearby()`.

## Routes

`@reearth/whereabouts/route` finds walks and drives in Japan from the
routing files, read cell by cell as the search reaches them. The Worker's
`/v1/jp-route` is this, over the files uploaded under `routing/`
(docs/operations.md, "Routing files"). The files are built by
`pipeline/drive-route` and `pipeline/walk-route`, whose READMEs say how the
files hold the graphs and what each search reads. The files follow
mokuji's routing profiles, and the searches are mokuji/routing's, with this
package's rules where it has them (see With mokuji/routing alone).

| File | Built by | Profile | What it holds |
|---|---|---|---|
| `drive.mokuji` | `drive-route/build.ts` | `graph-cells` | Overture's roads in three levels of cells: motorways and trunk roads, main roads, streets; one-way streets, turn bans, speeds |
| `drive-lines.mokuji` | `drive-route/build.ts`, beside it | `graph-lines` | the roads' lines, names and route numbers, and OSM's junction names |
| `drive-ch.mokuji`, `drive-ch2.mokuji` | `drive-route/ch.ts` | `graph-ch` | a contraction hierarchy over level 0, or levels 0 and 1, for long drives |
| `drive-ch-local.mokuji`, `drive-ch2-local.mokuji` | `drive-route/ch.ts --no-motorways` | `graph-ch` | the same, for drives off motorways |
| `walk.mokuji` | `walk-route/build.ts` | `graph-cells` | OSM's footways, paths and streets, steps and what a wheelchair can take |
| `walk-lines.mokuji` | `walk-route/build.ts`, beside it | `graph-lines` | the ways' lines, names and refs |

A line file and a hierarchy are bound to their drive or walk file by its
digest (mokuji 0.4.0's pairing): built from another, they are refused, with
an error, rather than read into wrong routes.

### Drives

```js
import { openDrive } from "@reearth/whereabouts/route";

const base = "https://example.test/routing";
const drive = await openDrive(`${base}/drive.mokuji`, {
  hierarchies: [`${base}/drive-ch2.mokuji`, `${base}/drive-ch2-local.mokuji`],
});
const r = await drive.route([[139.7671, 35.6812], [139.6223, 35.4658]]);   // 東京駅 → 横浜駅
if (r.found) console.log(r.seconds, r.metres, r.instructions, r.attribution);
await drive.route([[139.7671, 35.6812], [139.7454, 35.6586], [139.6223, 35.4658]]);   // through 東京タワー
await drive.route([[139.7671, 35.6812], [139.6223, 35.4658]], { motorways: false });   // by ordinary roads
```

- `openDrive(source, { lines, hierarchies, ...mokuji's OpenOptions })`.
  `source` is a URL, a Blob (Node's `openAsBlob`, a file the user picked) or
  a mokuji Source. `lines` is the line file; for a URL it defaults to the
  same URL with `-lines` before `.mokuji`, and none there (404) is a drive
  without detail. A Blob or Source has to be given its line file. `null`
  reads none. `hierarchies` are at most one for drives on motorways and one
  for drives off them; a drive with none of its kind searches the drive
  file's levels, which reads far more on a long drive.
- `drive.route(points, { motorways = true, detail = true, hierarchy = true })`:
  the quickest drive through two points or more, `[lon, lat]` each.
  `motorways: false` keeps off motorways and their links, and off toll
  roads and 自動車専用道路 where it can (weighed at 5
  times their time, so taken only where the ordinary roads take far longer
  or there are none, as 関門トンネル between 本州 and 九州); `seconds` is
  the time driven. `detail: false`
  reads nothing of the line file: the route is its vertices joined
  straight, without names. `hierarchy: false` searches the levels.

The line file is opened on the first drive that wants it, while its search
runs, and only the documents of the cells the edges driven start and end
in are read from it, in one more round.

### Walks

```js
import { openWalk } from "@reearth/whereabouts/route";

const walk = await openWalk("https://example.test/routing/walk.mokuji");
await walk.route([[139.6989, 35.6915], [139.6917, 35.6896]]);   // 新宿駅西口 → 都庁
await walk.route([[139.765, 35.6812], [139.7967, 35.7148]], { wheelchair: true });
```

- `openWalk(source, { lines, drive, ...mokuji's OpenOptions })`, as
  `openDrive`. `drive`: a drive opened with its hierarchy for drives off
  motorways (`drive-ch2-local.mokuji`), for long walks (below).
- `walk.route(points, { wheelchair = false, detail = true, maxKm = 100 })`:
  the shortest walk through two points or more. Steps count half their
  length again; `wheelchair` keeps off steps without a ramp and ways tagged
  `wheelchair=no`. A leg whose two points are more than `maxKm` apart in a
  straight line is refused before anything is read (`reason: "too-far"`):
  walks over 100 km are not offered, and a larger `maxKm` is taken as 100.
  `wheelchair` is only as good as OSM's `wheelchair` tags, which are often
  missing.

A walk reads the eight cells around each cell it needs as well, as the
prototype's page does: more bytes, fewer rounds. A leg over 20 km with a
`drive` given is searched along a drive off motorways
between its points, a drive that keeps to the turn rules: the walk file's cells within 2 km of the drive are read
at once, and the walk is the shortest within them: about ten rounds, the
drive's included, instead of hundreds, but not always the shortest of all
(`walk-corridor.ts`).
Without a `drive`, it is searched as other legs are, and gives up past
1,200 cells, which a leg over 40 km usually reaches.

### Points on the way

A route through A, B and C is the routes A → B and B → C, searched at once,
and joined: `legs` has one for each, with its time, metres and span of the
line, and `instructions` a `waypoint` where each point on the way is
reached. Each leg starts afresh, so a car may turn round at a point on the
way: TOWARD-RELEASE left that open, and this is the simplest answer. Legs
share their reader, and with it the cells a search may read before it gives
up: 3,000 for a drive, 400 for a walk, and 1,200 for a walk with a leg over
20 km, its corridors included.

### What a route gives

```ts
interface Route {
  found: true;
  mode: "drive" | "walk";
  seconds: number;             // drives: by the file's speeds; walks: at 80 m a minute
  metres: number;
  geometry: [number, number][];   // [lon, lat], along the roads with detail
  legs: { from; to; seconds; metres; line: [start, end]; snapped: [m, m] }[];
  steps: { line; metres; name; routes; stairs? }[];   // an edge each
  roads: { name; routes; metres; line }[];            // steps on one road, run together
  junctions: { name; kind; at }[];                    // drives: named junctions passed
  instructions: Instruction[];
  detail: boolean;             // the line file was read
  attribution: string | null;  // to be shown with the route
  license: string | null;
  stats: { rounds; requests; bytes; phases };   // phases: milliseconds by phase (RouteStats)
}
```

`line` and `at` are indices into `geometry`. A road's `routes` are its
route numbers: 国道1号 is `{ name: "国道1号", network: "JP:national", ref:
"1" }`, a 都道府県道 has network `JP:prefectural:<code>`; a walk's way with
an OSM `ref` has it as a route of a ref alone.

No route is `{ found: false, reason, message, leg }`, with `reason` one of
`too-far` (walks), `no-road-near` (no road or path a route may start at near
a point, as on an island the network does not reach), `not-connected` (as
off motorways where every bridge is a motorway) and `gave-up` (the search
read the cells it may), and `leg` the leg without one.

### Turn-by-turn instructions

Each instruction has a `type`, `depart`, `turn`, `keep`, `continue`,
`waypoint` or `arrive`, and for the three in between a `direction`
(`straight`, `slight left`, `left`, `sharp left`, `uturn` and the same to
the right) and its `angle` in degrees. With them: `at` and `point`, where;
`name` and `routes`, the road taken from there; `junction`, the named
junction there (交差点名, an IC or JCT); and `metres` to the next.

They are made from the path found, and read nothing more. One is given where
a step starts on another road (another name or other numbers), or where the
line turns by 45° or more, whatever the names: most streets and paths have
none. The direction is the change of bearing over the 20 m of line either
side of the vertex. Without detail, instructions have no names and turn at
the vertices. `instructions(geometry, legs, junctions)` makes them for any
line and steps: it is mokuji/routing's `instructions`, with a road named by
its route numbers too.

Joining and leaving a motorway are turns onto and off its name: a result
does not tell a motorway's link from the motorway yet. Signposts (○○方面) are not in
the files.

### With mokuji/routing alone

The files can be routed over without this package, with mokuji's own
reader (`mokuji/routing`): the turns a car may not make, the longer rules
(a U-turn across a central reservation) and no turning round in the road
but at a dead end are in the drive file as graph-cells' transitions and
`turn-back`, which its search keeps to, over the levels and through a
hierarchy alike; and the line files are graph-lines, which it reads for a
route found.

```js
import { RoutingGraph, RoutingHierarchy, RoutingLines } from "mokuji/routing";

const graph = await RoutingGraph.open(`${base}/drive.mokuji`);
const ch = await RoutingHierarchy.open(`${base}/drive-ch2.mokuji`, graph);
const lines = await RoutingLines.open(`${base}/drive-lines.mokuji`, graph);
// A car starts and ends on a street or main road (levels 1 and 2), at a
// vertex whose flags have bit 1; the streets within 3 km of the ends.
const snapTo = (v) => (v.number(2) & 1) !== 0;
const route = await ch.route([139.7671, 35.6812], [139.6223, 35.4658], { snapLevels: [1, 2], snapTo, radius: [Infinity, Infinity, 3000] });
// route.cost: tenths of a second; route.edges: drive.mokuji's edges, extra [decimetres, segment]
const { line, edges } = await lines.follow(route.edges);
// line: [[lon, lat], …] along the roads; edges[i].attributes:
// [road's name, junction at the start, its kind, junction at the end, its kind, then route name, network, ref for each route]
```

That is the quickest drive on motorways, its line and its roads' names, the
same as the package's but where an end is far from its road: the package
reads streets and main roads only in the cells around the points asked for,
and, where the ends are not connected within them, searches wider ones
(mokuji's `routeThrough`, with options for each leg and each attempt,
searches so). Instructions are mokuji's too, from the line and edges
`follow` gives: `instructions(line, [stepsOf(line, edges, road)])`, with
`road` giving an edge's name and its routes from its attributes; their
metres are measured along the line, where the package's are the file's
decimetres. What it
does not give is this package's: a drive off motorways, which keeps off the
edges the drive file marks (`h`, `hb`) and weighs toll roads (its
hierarchy, `drive-ch2-local`, needs the same weights on the streets near
the ends: `drive-rules.ts`); the time and length in seconds and metres,
the roads run together, and the junctions named in instructions. A walk
is the same over `walk.mokuji` and `walk-lines.mokuji` (no hierarchy, no
turn rules; a wheelchair's rule is this package's), with
`edges[i].attributes` [name, ref].

### Credit

The routing files are under the
[Open Database License](https://opendatacommons.org/licenses/odbl/1-0/)
(`license: "ODbL-1.0"`). A route shown or returned is a Produced Work of the
database (ODbL 4.3), and has to carry a notice that it was made from it,
where its users see it, near the map, without a click: every result has the
file's `attribution` and `license` for that.

- Drives are made from Overture Maps' transportation theme, itself from
  OpenStreetMap and TomTom, with OSM's junction names. Overture's attribution
  page asks for "© OpenStreetMap contributors. Available under the Open
  Database License." and "Data from TomTom.", and its citation is "Overture
  Maps Foundation, overturemaps.org". The drive files' `attribution` is
  those, and the junction names' credit: "© OpenStreetMap contributors.
  Available under the Open Database License. Data from TomTom. Overture
  Maps Foundation, overturemaps.org. Junction names © OpenStreetMap
  contributors, ODbL."
- Walks are made from OpenStreetMap: "© OpenStreetMap contributors".

Show `attribution` as it is, with a link to
<https://www.openstreetmap.org/copyright> where it can be a link.

### What it gets wrong

The searches are the prototypes', with their gaps, written down in their
READMEs: drives keep to a class's speed (no traffic, lights, tolls or time
of day), ignore timed closures, size limits and timed turn bans, and snap a
point to the nearest vertex, which can be across a river or on an elevated
road; a drive that would use streets far from both ends is not found that
way. Walks go down the middle of roads without mapped
pavements, and cross wherever ways meet.

A Drive or Walk keeps every cell it reads, so later routes near earlier ones
read less, and its memory grows with the area it has covered: open a new
one to start afresh. A server that keeps the files open opens them once
(MokujiIndex.open, openHierarchy) and searches each request with
`driveOver({ drive, lines, hierarchies })` or `walkOver({ walk, lines, drive })`
(`drive`, for legs over 20 km: `() => driveOver({ … }).offMotorways`, over
the hierarchy for drives off motorways), a
Drive or Walk of its own over them that has read nothing, as the Worker
does: what a search reads is freed with it, and requests at once share no
search (the files' own byte counts, in `stats`, are still shared). Legs searched at once share one reader, and `stats`
counts the rounds of every leg. Every search over a hierarchy reads its
core whole in its first round (3 MB stored and 9.5 MB of JSON for Japan's
`drive-ch2.mokuji`): a server can read it once with
`readCore(file)` and give it to each drive,
`driveOver({ drive, lines, hierarchies, cores })`, which then reads it
neither from the file nor from its JSON, and finds the same routes in the
same rounds. Nothing changes a core, so drives at once can share it; it
holds 15 MB for Japan's `drive-ch2.mokuji`, 13 MB for
`drive-ch2-local.mokuji`, measured in Node.

### Tests

`test/route.test.ts`, over the fixtures in `test/fixtures/route`: a
made-up town that `make.py` writes as the prototypes' prepare.py would, and
`build.sh` builds with the prototypes' scripts (`PROTO` names their
folder).

## In this repository

The package is read as its `.ts` files; `pnpm --filter @reearth/whereabouts
build` writes `dist/`, the `.js` and `.d.ts` that `pnpm pack` puts in the
package. A published copy has the two imports above; the Worker, the tests
and `scripts/` read every module whole, as
`@reearth/whereabouts/internal/*`, which is not published. Publishing is in
[docs/operations.md](https://github.com/reearth/reearth-whereabouts/blob/main/docs/operations.md#publishing-reearthwhereabouts).
