# Walking routes

Walks across Japan over OpenStreetMap's paths, written as a mokuji file of
geohash cells and read a cell at a time over range requests: a walk reads
the cells its search reaches, not the 319 MB file, and then the line and the
names of the path it found, from a second file. Built for all of Japan every
week (.github/workflows/update-jp-walk.yml) and searched by /v1/jp-route
(docs/operations.md, "Routing files"); the figures below are the
prototype's, and its page is in proto/walk-route.

```sh
curl -fsSLo work/osm/japan-latest.osm.pbf https://download.geofabrik.de/asia/japan/japan-latest.osm.pbf   # 2.6 GB
work/venv/bin/python -m pip install osmium numpy
work/venv/bin/python -I pipeline/walk-route/prepare.py work/osm/japan-latest.osm.pbf work/walk-jp     # 9.3 min, 11.4 GB
node --max-old-space-size=12288 pipeline/walk-route/build.ts work/walk-jp work/walk-jp/walk.mokuji   # 37 s, 6.0 GB
node pipeline/walk-route/cli.ts work/walk-jp/walk.mokuji --delay=50   # the walks three ways, 50 ms a read
```

The 23 wards alone, the file the sections below measure first and the one
trip-route reads:

```sh
curl -fsSLo work/osm/kanto-latest.osm.pbf https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf   # 527 MB
work/venv/bin/python -I pipeline/walk-route/prepare.py work/osm/kanto-latest.osm.pbf work/walk-route --bbox=139.56,35.52,139.92,35.82   # 1.3 min, 4.1 GB
node pipeline/walk-route/build.ts work/walk-route work/walk-route/walk.mokuji                         # 2 s, and walk-lines.mokuji
node pipeline/walk-route/cli.ts work/walk-route/walk.mokuji --delay=50   # the walks three ways, 50 ms a read (the seven outside Tokyo find no path near their points)
node proto/walk-route/serve.ts work/walk-route/walk.mokuji            # the page, http://localhost:8789/ (127.0.0.1 only), over a walk file of walk-route 2
```

## Why OpenStreetMap and not Overture

Around 新宿駅 (2 km by 1.8 km) both have about 239 km of walkable lines and
600 to 650 flights of steps, but Overture's transportation theme has no
`highway=corridor`, the indoor passages of stations and underground malls.
Without them, steps from platforms and concourses reach nothing: 131 of
Overture's steps there are off the main network against 74 of OSM's, and
taking corridors (and the two `highway=elevator` ways) out of OSM cuts off 62
more steps, the same ones. OSM also has `wheelchair` and `incline`.

## The graph

- **Ways**: every way (with `--bbox`, every way with a node inside it; for
  the 23 wards 139.56–139.92 E, 35.52–35.82 N) whose `highway` is one a
  person walks on (footway to trunk, steps,
  corridor, platform, not motorways) or that is a platform, without
  `foot=no` or `foot=use_sidepath`, `access=no`/`private` or
  `motorroad=yes` (自動車専用道路) unless `foot` allows it. 386,510 ways.
- **Edges**: each way split at its ends and every node another kept way
  shares, as kenro's routing bench does: 665,118 vertices, 941,746 edges,
  walkable both ways, with their length along the way rounded up to the
  decimetre, and flags: steps; not for wheelchairs (`wheelchair=no`, or steps
  without `ramp:wheelchair=yes` or `wheelchair=yes`); indoor or underground
  (`highway=corridor`, `indoor`, a `tunnel` other than `building_passage`, a
  negative `level` or `layer`); platform.
- **Cells**: the file follows mokuji's `graph-cells` profile (one level,
  `walk-route` 3), so that mokuji/routing searches it. Geohash precision 6
  (1.0 km by 0.6 km here), each a document keyed by `0` and its cell and a
  payload block of its own, at most 2,224 vertices; but where a precision-5
  cell (4 by 8 of them) has at most 2,000 vertices, that cell is the
  document, one of the profile's coarse cells: 1,589 cells in the 23 wards. A cell's payload
  has its vertices, every edge at one of them, and the documents of the
  cells around it (8 around a precision-6 cell, up to 28 around a
  precision-5 one). A vertex is
  `doc * 65536 + its place in the cell`, so an edge into another cell names
  the document to read, and the dictionary (resident) is asked only for the
  cells around the two points.
- **Where a walk may start**: a vertex with an outdoor edge, in a piece of
  the network of at least 500 vertices (not a footway in a park joined to
  nothing); for a wheelchair, the same within the edges a wheelchair can
  take (not a footbridge).

- **Lines and names**: each edge's points between its ends (the way's nodes
  that are not vertices) and its way's `name` and `ref`, in a line document
  a cell, in a second file, read only once a path is found (see
  [The line and the names](#the-line-and-the-names)).

`route.js` reads the 3 × 3 cells around both points in one round, snaps each
to the nearest vertex a walk may start at, and runs A* in metres: steps cost
half as much again, and with `wheelchair` the edges not for wheelchairs are
not taken. The bound is the great-circle distance less half a metre (lengths
are rounded up, points to 1e-6°). The package searches the same way with
mokuji/routing, in decimetres: an edge's cost in the file is its length, or
where its ends as written (to 1e-6°) are further apart, their distance
rounded up, and steps half as much again, so that the profile's bound
(`cost-per-km`) holds edge by edge; what the cost adds to the length is kept
with the edge, and the metres a walk is said to be are the lengths'. Over
the 23 wards, 120 walks (60 pairs, with and without a wheelchair) found by
route.js's search and by mokuji's agree on which were found and on their
metres; 10 took another path of the same length, and 4 pairs' metres came
out a metre longer, where route.js's sum of decimetres was a hair under the
half metre. route.js reads the files of `walk-route` 2, before the profile,
and the package 3 only: the files of 3 and the Worker that reads them go out
together, as the drive's do. This Worker refuses a file of 2 with an error;
a Worker of before finds no path near any point in a file of 3, whose terms
it does not look up. A cell is read when an edge into it would
improve on the best known; with `prefetch: "ring"`, the eight cells around
the current one come in the same round. A search that has read 400 cells
gives up, so points the paths do not join cost a quarter of the file at most.

## What a walk reads

50 ms a read (`cli.ts --delay=50`), each walk from a freshly opened file;
rounds are rounds of payload reads after the one that opens the file:

| Walk | Length | Cells only | With the ring |
|---|---|---|---|
| 新宿駅西口 → 都庁 | 0.82 km | 101 ms, 1 round, 429 KB | 68 ms, 1 round, 429 KB |
| 新宿駅 → 渋谷駅 | 3.94 km | 413 ms, 7 rounds, 594 KB | 257 ms, 4 rounds, 652 KB |
| 東京駅 → 浅草寺 | 5.31 km | 654 ms, 11 rounds, 861 KB | 265 ms, 4 rounds, 905 KB |
| 渋谷駅 → 東京駅 | 7.16 km | 1,378 ms, 25 rounds, 831 KB | 704 ms, 12 rounds, 891 KB |
| 池袋駅 → 品川駅 | 13.18 km | 4,167 ms, 76 rounds, 1.4 MB | 1,700 ms, 28 rounds, 1.5 MB |
| 練馬駅 → 葛西駅 | 23.04 km | 9,519 ms, 173 rounds, 2.7 MB | 4,481 ms, 74 rounds, 2.9 MB |

The whole file is 14.0 MB, as `graph-cells` (`walk-route` 3) (and the line
file, below, 3.4 MB); 256 KiB of each walk's bytes is the read that opens it.
Each edge holds a fifth number, what its cost adds to its length, nearly
always 0, which makes the file 1.5% larger than walk-route 2's 13.8 MB: each
walk above reads the same cells in the same rounds as it did over that file,
and 0.4 to 1.5% more bytes (`cli.ts --no-lines`, 2026-12-11).
With the ring, a walk across a city (up to 7 km) costs under a second and
under 1 MB; past that, rounds grow with the area A* explores, and a long walk
needs precomputation (contraction hierarchies over the cells) rather than
more prefetching. For a wheelchair the walks are 0 to 0.3 km longer and cost
about the same.

Walks over 20 km were not offered at first, so the prototype's route.js
(proto/walk-route) refuses two points more than 20 km apart in a straight
line (`maxKm`) before it reads anything; 練馬駅 → 葛西駅, 21.4 km apart, was
measured above before that. The package's search goes to 40 km, and
/v1/jp-route searches a leg over 20 km along a drive (docs/internals.md,
Routes).

## The line and the names

A walk's result has, besides its length and its vertices' keys:

- `line`, the path along the ways, from the vertex it starts at to the one
  it ends at: the vertices and every way node between them, at 1e-6°;
- `edges`, a step for each edge: its metres, flags, its way's `name` and
  `ref` (null where the way has none), and where it starts in `line`;
- `attribution` and `license`, the walk file's ("© OpenStreetMap
  contributors", ODbL-1.0), to be shown with the walk. page.js shows them in
  the panel and in the map's credit, which it keeps open: OSMF's guidelines
  ask for the credit near the map, seen without a click.

prepare.py writes the points and names beside nodes.tsv and edges.tsv, which
stay the same byte for byte: `pieces.u32` (per edge, its number of points,
name and ref), `points.i32` (the points, 1e-7°) and `names.txt`. They are kept
in arrays, as the way nodes are, and a name once a way, so the prepare peaks
where it did (4.1 GB for the 23 wards, both before and after, on this Mac).

build.ts writes them to a second file beside the walk file, walk-lines.mokuji
beside walk.mokuji, so that the walk file stayed as it was (byte for byte, in
the 23 wards, when the line file was added). The line file has a document for each cell, of the same
number as the cell's, and the same credit and license. It is bound to the
walk file (mokuji's `bound` source: the walk file's digest, and its length
where the reader knows it), and the package refuses a line file not built
against the walk file it opened, or of `walk-lines` 1. build.ts warns of a line file left from
another build when it writes none.

A line document has an item for each edge in the cell's `e`, in its order.
Since `walk-lines` 2 the file follows mokuji's `graph-lines` profile, which
was written down from it, so that mokuji/routing's `RoutingLines` reads it
(and the package reads it with that). The edge from the end prepare.py gave
first (a) has the item `[attribute, dx, dy, …]`: the attribute a place in
the document's `a`, whose entries are `[name, ref]` (null for none; each
pair once a document), or -1 for neither, and the points as integers (lon
and lat × 1e6), each the step from the one before, the first from a. The
same edge from b is a number. A pointer to a's item cost 1.9 MB in the 23
wards, so it is 0 for "the first edge from a to b in a's cell", which a
reader finds there (graph-lines' rule for 0), and 1 + the place only for
the edges that are not that first one (two ways between the same two
vertices, one after the other in edges.tsv). The numbers for the edges from
b then take 0.2 MB in all. (`walk-lines` 1 had `[name, ref, …]` as places
in a list of names, `[]` for an edge with neither and no points, and took 0
for the first edge from a to b of the same decimetres and flags, a rule of
its own.)

route.js opens the line file only for a walk that asks for its line
(`lines`, the default), while the search runs, so that opening it costs no
round; `lines: false` reads nothing of it. For a URL it looks for the line
file at the same URL with "-lines.mokuji", and where that is not found (404)
gives straight lines and no names: trip-route's page, which serves no line
file, and its cli, which opens a Source, draw a walk as they did. For a Blob
or a Source it takes `lines` as given. `follow(keys, via)` reads
the line documents of the cells the path's vertices are in, in one round;
route.js's walkAmong (trip-route's) gives `keys` and `via` for it, and keeps
its straight `line`, so that walks to many targets read no more; the
package has no walkAmong.

In the 23 wards: 308,556 of the 941,746 edges have points between their
ends, 695,435 in all; 97,773 have a name and 50,006 a ref (22,625 names and
refs). walk.mokuji is 13,818,850 bytes, as before; walk-lines.mokuji is
3,391,591: 2.9 MB of it the points, about 4.2 bytes a point, and 0.5 MB the
items and names.

The walks, 50 ms a read, each from a freshly opened file, without the line
(`cli.ts --no-lines`, the same as before the lines) and with it:

| Walk | Points | Cells only: without → with | With the ring: without → with |
|---|---|---|---|
| 新宿駅西口 → 都庁 | 39 → 62 | 1 → 2 rounds, 426 → 693 KB | 1 → 2 rounds, 426 → 693 KB |
| 新宿駅 → 渋谷駅 | 110 → 208 | 7 → 8 rounds, 588 → 882 KB | 4 → 5 rounds, 645 → 939 KB |
| 東京駅 → 浅草寺 | 219 → 289 | 11 → 12 rounds, 852 → 1,144 KB | 4 → 5 rounds, 895 → 1,187 KB |
| 渋谷駅 → 東京駅 | 199 → 335 | 25 → 26 rounds, 821 → 1,126 KB | 12 → 13 rounds, 880 → 1,185 KB |
| 池袋駅 → 品川駅 | 368 → 600 | 76 → 77 rounds, 1,369 → 1,695 KB | 28 → 29 rounds, 1,498 → 1,824 KB |

The search reads the same either way. The line is one round more, of 11 to
70 KB of line documents, and 256 KiB more for opening the line file: mokuji
reads a file's first 256 KiB to open it, whatever it needs of them. In one
file the line documents cost no opening read, but doubled the walk file's
documents and so the offsets read in opening it, for every walk.

Most paths are nameless: 東京駅 → 浅草寺 is

> — 107 m, 東京駅(改札外) 39 m, — 963 m, 江戸通り (407) 314 m, 江戸通り
> (4;6;14) 250 m, — 1357 m, 江戸通り (6) 1557 m, 並木通り 152 m, — 174 m,
> 仲見世通り 294 m, — 108 m

where "—" is a way without a name: here mostly the pavements of 江戸通り,
mapped as footways of their own. Names are as mapped, `ref` too: "4;6;14"
is three 国道 on one road, and corridors in stations are named
"JR新宿駅;2階;南口改札".

**For all of Japan**, not built:

- **walk.mokuji** stays as built, 319.2 MB, and its opening read 626 KiB.
- **walk-lines.mokuji**: Japan's 88.6 million way nodes in 10.57 million
  ways and 20.11 million edges leave about 58 million points between edges'
  ends (way nodes − ways − edges, which gives 706,196 for the 23 wards
  against the 695,435 there are), 2.9 an edge against 0.74 in Tokyo. At 4.2
  to 5.5 bytes a point (the points are further apart in the countryside,
  their steps longer) that is 240 to 320 MB, and the items and names 10 to
  20 MB: 250 to 340 MB in all. Both files are under the 512 MB Cloudflare
  caches below Enterprise (proto/TOWARD-RELEASE.md).
- **Opening the line file** reads what opening the walk file does, as it
  has as many documents: about 0.6 MB, most of it the offsets of its 76,643
  documents, more for a walk with its line besides its line documents. If
  that is more than the first 256 KiB, it is a second read, which a walk of
  one round would wait for. A smaller opening read, or offsets read in
  chunks, is mokuji's to decide (proto/TOWARD-RELEASE.md, Payload offsets).
- **prepare.py** writes 241 MB of pieces.u32 and 464 MB of points.i32, and
  holds a few arrays of a byte a way node while it writes them, after the
  largest array (8 bytes a way node) is freed, so its peak should not rise
  (estimated, not measured). **build.ts** holds both files (0.7 GB), the line
  documents as it writes them and the line file, perhaps 1.5 GB more in all
  (estimated); it writes the walk file first, and keeps it in hand.
- **Fewer points**, not done: dropping the points within 1 m of the line
  through their neighbours (Douglas–Peucker) keeps 45% of the 23 wards'
  points (62% at 0.5 m, 28% at 2 m), which would bring the line file to
  about 120 to 160 MB.

## All of Japan

prepare.py keeps 10,568,887 ways: 14,789,527 vertices and 20,109,508 edges.
build.ts writes 76,643 cells, at most 2,636 vertices in one, 319.2 MB.

- **Precision 6 alone would be 485,045 cells**, half of them with 6
  vertices or fewer. Opening the file read about 4 MB then, most of it the
  payload offsets (8 bytes a block, read whole). With the precision-5 cells
  it reads 626 KiB. A walk in Tokyo reads the same cells from either file.
- **prepare.py had to change**: the 23 wards' version kept a dictionary
  entry a node, which for Japan's 88.6 million way nodes does not fit in
  16 GB. It now holds them in arrays, and reads the nodes' points in a
  second pass over the extract. For the 23 wards it writes the same files
  byte for byte. It still peaks at 11.4 GB for Japan.

The walks, 50 ms a read, with the ring (`cli.ts`):

| Walk | Length | Rounds | Read |
|---|---|---|---|
| 新宿駅西口 → 都庁 | 0.82 km | 1 | 798 KB |
| 渋谷駅 → 東京駅 | 7.16 km | 12 | 1.2 MB |
| 練馬駅 → 葛西駅 | 23.04 km | 74 | 3.3 MB |
| 札幌駅 → 大通公園 | 1.24 km | 1 | 824 KB |
| 名古屋駅 → 栄 | 2.95 km | 1 | 911 KB |
| 京都駅 → 清水寺 | 3.25 km | 3 | 849 KB |
| 大阪駅 → なんば駅 | 4.42 km | 5 | 1.1 MB |
| 博多駅 → 天神駅 | 2.37 km | 1 | 805 KB |
| 県庁前駅 → 首里城 | 4.60 km | 4 | 970 KB |
| 妻籠宿 → 馬籠宿 | 7.33 km | 2 | 737 KB |

The walks in Tokyo take the rounds they take on the 23 wards' file, and read
370 KiB more, at opening. In the countryside a cell covers about 4.0 km by
4.9 km, so 妻籠宿 → 馬籠宿 reads 9 cells in 2 rounds.

## Checked against kenro

`check.py` loads `edges.tsv` into SQLite with kenro's loadable extension
and asks `kenro_dijkstra_cost` (golden-tested against pgRouting) for the same
pairs, over the edges within 5 km of the box around each walk's ends (all of
Japan's would not fit in memory), with steps at 1.5 times their length and, for a
wheelchair, the edges not for wheelchairs closed. It also checks that each
path is made of edges that exist and sums to the length route.js gave, and
that a walk route.js finds no route for has none in kenro either. With
prepare.py's pieces.u32, points.i32 and names.txt beside them, it checks each
walk's line as well: that it starts and ends at the path's ends and passes
through each vertex, that the points between two vertices are those of an
edge joining them in edges.tsv (in its way's order or the reverse), that each
step's name and ref are that edge's, and that the line's length is within a
decimetre an edge (and half a metre) of the edges' summed lengths.

```sh
node pipeline/walk-route/cli.ts work/walk-route/walk.mokuji --delay=0 --json > work/walk-route/walks.json
work/venv/bin/python -I pipeline/walk-route/check.py work/walk-route work/walk-route/walks.json <libkenro_ext>
```

All 26 (thirteen walks, with and without a wheelchair) agree to the
centimetre on the file for Japan, and the twelve in the 23 wards on theirs.
On the 23 wards' file with lines, the ten walks found have their lines
right: 817.5 m of line against 819.5 m of edges for 新宿駅西口 → 都庁,
13,160 m against 13,180 m for 池袋駅 → 品川駅 (lengths are rounded up).
kenro takes 0.6 s a pair over the 1.37 million edges near the walks.

## What it gets wrong

- Roads without a mapped pavement are walked along their centre line, and a
  road with pavements mapped on both sides is walkable three ways.
- Crossings are wherever ways share a node: a road is crossed where the map
  joins it, not only at crossings, and `crossing` tags are not read.
- Elevators are mostly nodes in OSM and are not read: a wheelchair takes a
  corridor joined to an elevator node as any corridor. The wheelchair walk
  relies on `wheelchair` tags that are often missing.
- A closed way, such as a plaza or a platform drawn as an area, is walked
  around its outline, not across.
- The line runs from the vertex a walk starts at to the one it ends at, not
  to the points asked for. walkAmong's lines (trip-route's walks to and from
  stations) still join vertices straight unless `follow` is asked.
- With `--bbox`, ways that cross the box keep their nodes outside it, so a
  walk near its edge can leave it and come back, but not go far.
- A walk does not start or end in a piece of the network of fewer than 500
  vertices: on a small island, it snaps to nothing, or to the mainland's
  paths across the water if they are in the 3 × 3 precision-6 cells around
  the point (in a precision-5 cell too, a point snaps only within those).
