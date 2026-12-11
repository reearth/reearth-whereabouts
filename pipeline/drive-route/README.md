# Driving routes

Drives across 関東 over Overture's roads, written as a mokuji file of cells
in three levels by road class and read over range requests: a drive reads
the streets and main roads near its two ends and the motorways and trunk
roads between, about 3 MB of the 77 MB file. One way streets and the turns
a car may not make are kept to, and a car does not turn round in the road.
A drive found comes with its line along the roads, the roads' names and
numbers, and the names of the junctions it passes, read in one more round
from a second file, drive-lines.mokuji (46 MB; see The line, the names and
the junctions). Built for all of Japan every week
(.github/workflows/update-jp-drive.yml) and searched by /v1/jp-route
(docs/operations.md, "Routing files"); the figures below are the
prototype's, in 関東 unless they say otherwise, and its page is in
proto/drive-route.

```sh
work/venv/bin/python -I pipeline/drive-route/fetch.py work/drive-route      # 2.5 min, 680 MB of parquet (--region japan for all of Japan)
work/venv/bin/python -I pipeline/drive-route/junctions.py work/osm/japan-latest.osm.pbf work/drive-route   # 7 s, OSM's junction names
work/venv/bin/python -I pipeline/drive-route/motorroads.py work/osm/japan-latest.osm.pbf work/drive-route  # 5 s, OSM's toll roads and 自動車専用道路
work/venv/bin/python -I pipeline/drive-route/prepare.py work/drive-route    # 45 s, 5.4 GB of memory
node --max-old-space-size=12288 pipeline/drive-route/build.ts work/drive-route work/drive-route/drive.mokuji   # 25 s, 2.4 GB; drive-lines.mokuji beside it
node --max-old-space-size=8192 pipeline/drive-route/cli.ts work/drive-route/drive.mokuji --delay=50   # seven drives, with and without the levels
node proto/drive-route/serve.ts work/drive-route/drive.mokuji           # the page, http://localhost:8790/ (127.0.0.1 only)
node --max-old-space-size=8192 pipeline/drive-route/ch.ts work/drive-route work/drive-route/drive.mokuji work/drive-route/drive-ch.mokuji   # 20 s, the hierarchy below
node --max-old-space-size=8192 pipeline/drive-route/ch.ts work/drive-route work/drive-route/drive.mokuji work/drive-route/drive-ch-local.mokuji --no-motorways   # its twin off motorways
node --max-old-space-size=12288 pipeline/drive-route/ch.ts work/drive-route work/drive-route/drive.mokuji work/drive-route/drive-ch2.mokuji 20000 --levels=2   # over levels 0 and 1 (and its twin with --no-motorways)
node --max-old-space-size=8192 pipeline/drive-route/cli-ch.ts work/drive-route/drive.mokuji work/drive-route/drive-ch.mokuji --delay=50   # nine drives, levels and hierarchy
```

## Why Overture here

Walking needed OSM's indoor corridors, which Overture leaves out; driving
does not, and Overture's segments carry what a car needs in a fixed shape:
one way streets as `access_restrictions` (`denied`, `heading: backward`),
`speed_limits`, and turn restrictions as `prohibited_transitions`. Its connectors say where roads meet, so there is no noding to do, and
DuckDB reads only the row groups in the box from the public bucket.

## The graph

- **Roads**: Overture release 2026-11-18.0, segments of class motorway to
  service in 138.35–140.95 E, 34.85–37.20 N (東京, 神奈川, 埼玉, 千葉, 茨城,
  栃木, 群馬): 2.88 million segments, 2.78 million less parking aisles and driveways.
  Connectors are those in the box, so a segment crossing its edge stops at
  its last connector inside.
- **Edges**: each segment cut at its connectors, a piece as long as its
  share of the segment (two connectors at one place joined by a piece of no
  length): 3,073,087 vertices and 3,970,724 edges. A direction is closed by
  an `access_restrictions` rule that denies it with no mode or a motor
  vehicle's and no time, vehicle size or other condition, unless another
  rule allows it to motor vehicles or to drive to a place there (`using:
  at_destination`). An exception reopens only the direction it names; one
  that names none says who may use the road, and reopens only a denial
  that named none, so a one-way street stays one-way. Timed and size rules
  are ignored. A rule applies to a piece it overlaps by more than a
  millionth of the segment.
- **Time**: tenths of a second, rounded up, at a class's speed in town
  (motorway 80 km/h, trunk 40, primary 35, secondary 30, tertiary 25,
  unclassified 20, residential 15, service and living streets 10), or the
  posted limit for cars in that direction where it is lower.
- **Turns**: a `prohibited_transitions` rule of one step, from a segment
  through a connector onto the next, for cars at any time, with the way it
  is driven on each (`heading`, `final_heading`): 6,504 (from, to) pairs at
  3,665 vertices, 971 of them a U-turn back along the segment the car came by.
  Rules of two or three steps (from a segment onto a second, along it, onto
  a third: a U-turn across a central reservation, mostly, and on trunk
  roads): 518 kept, the way each segment between is driven being from the
  connector it is entered at to the one it is left at. Of the 528 in the
  box, one is timed, one starts on a segment not kept, and 8 go through a
  connector not kept or not on the segments either side of it, a segment not
  kept, or a segment between that loops (passes one of its connectors twice,
  or is entered and left at one place).
- **Levels**: 0 motorways and trunk roads (and their links) in geohash-4
  cells, 103 of them; 1 primary and secondary in geohash-5, 2,184; 2 the
  rest in geohash-6, 54,896. A cell is a document keyed `<level><geohash>`,
  its own payload block; a vertex has a key at each level it has an edge of
  (`doc * 2^20 + its place`), and each cell lists its vertices' keys at the
  other levels. An edge carries its time, its length, and, if it comes into
  or goes out of a vertex with a turn not to make, its segment signed by the
  way it is driven (so does every edge of a segment between a rule's steps); a cell lists the turns and the steps of longer rules at its vertices, and marks the
  dead ends (a car can drive on to one vertex at most from there, at any
  level). Since `drive-route` 2, these are mokuji's own (graph-cells'
  links, transitions, sequences and `turn-back`: see The profiles, below),
  and mokuji's search keeps to them.

- **Lines and names**: each piece keeps the points of its segment's line
  between its two connectors, and the names it is known by:
  `names.primary` and the `routes` whose `between` covers it (name,
  network and ref; a route whose range overlaps the piece names all of it,
  and a route Overture lists twice is taken once): 6.73 million
  points, 17,917 roads. A vertex has the name of the OSM junction its
  connector came from (`sources[].record_id`, `n622324957@5`), from
  junctions.py: of Japan's 88,886 named junctions (73,176 signalled, 7,232
  motorway junctions, 8,478 others), 34,310 are vertices here.

`route.js` snaps each end to the nearest vertex of the main network (a
strongly connected piece of at least 1,000 vertices, one way streets kept
to) on a street or main road, and runs A* in
time over (vertex, level) states. The bound is the straight line at the
fastest edge's speed, less 1%: the line is on a sphere and the lengths on
the spheroid, up to 0.3% apart here. Streets are used within 3 km of the
points asked for and main roads within 10 km; elsewhere a state only climbs.
Those cells are known before the search starts, so they are read in the
first round with the ends' own; level-0 cells are read as the search reaches
them, with the eight around when reached from level 0. A drive not found is
searched again with the radii tripled. A search gives up after reading 3,000
cells beyond those. Keeping to the turns, the search is over the edges
driven rather than the vertices: a state is the key, the vertex the car came
from, and at a vertex with a turn not to make or a step of a longer rule the segment it came by. A move
onto a turn not to make is refused, and so is a move back to the vertex the
car came from unless it is a dead end: turning round in the road is how the
turns would otherwise be got round. For the longer rules, a state also
carries how far along each the car has got: a rule is started by its first
step, kept while the car stays on the segment it is on, moved on by its next
step and dropped by any other move (or by passing its next step's vertex
without making it), and its last step is refused. The seven drives below
expand 1.5 to 1.7 times the states they do ignoring turns.

## What a drive reads

50 ms a read (`cli.ts --delay=50`), each drive from a freshly opened file;
rounds are rounds of payload reads after the one that opens the file:

| Drive | Route | With the levels | Flat (no delay) |
|---|---|---|---|
| 渋谷駅 → 六本木駅 | 3.2 km, 6 min | 250 ms, 2 rounds, 2.3 MB | 8 rounds, 1.0 MB |
| 東京駅 → 横浜駅 | 34 km, 34 min | 453 ms, 3 rounds, 3.2 MB | 281 rounds, 5.6 MB |
| 新宿駅 → 八王子駅 | 38 km, 42 min | 480 ms, 3 rounds, 3.5 MB | 381 rounds, 7.4 MB |
| 東京駅 → 成田空港 | 72 km, 61 min | 544 ms, 5 rounds, 2.9 MB | 553 rounds, 8.1 MB |
| 東京駅 → 宇都宮駅 | 133 km, 117 min | 963 ms, 10 rounds, 3.6 MB | 3,791 rounds, 29 MB |
| 東京駅 → 前橋駅 | 117 km, 109 min | 820 ms, 8 rounds, 3.7 MB | 2,582 rounds, 26 MB |
| 横浜駅 → 水戸駅 | 150 km, 134 min | 753 ms, 8 rounds, 2.8 MB | 3,195 rounds, 29 MB |

Flat is A* with every radius infinite, every cell read as the search reaches
it, the way the walking prototype reads: at 50 ms a round, 東京 to 宇都宮
would wait three minutes. Driving needs the levels where walking did not,
because its bound is loose: the straight line at 80 km/h against streets at
15, so A* spreads in every direction. Most of a levelled drive's bytes are
the street and main-road cells around the ends, read whether the search
needs them or not.

## The line, the names and the junctions

A drive's result carries, besides `line` (its vertices joined straight, as
before):

- `geometry`, its line along the roads, [lon, lat] a point;
- `steps`, one for each edge driven: its keys, decimetres, the span of
  `geometry` it covers (`line`), and its road's `name` and `routes`
  ({name, network, ref});
- `roads`, the steps run together where the name and routes stay the same,
  with their km;
- `junctions`, the named junctions passed, each `name`, `kind` (`signals`,
  `motorway_junction` for an IC or JCT, or `junction`) and its place in
  `geometry` (`at`). The vertices of one junction are often each named (a
  divided road's): a name is given once where it repeats;
- `attribution` and `license`, the file's own, to be shown with the route.

`ch.js` gives the same. `route(…, { detail: false })` leaves out the first
four and reads nothing of the line file.

### Where they are

The search never reads them. They are in a file of their own,
drive-lines.mokuji, which build.ts writes beside drive.mokuji, so that each
file stays well under the 512 MB a file Cloudflare caches:

- **The line file** is bound to the drive file by mokuji's pairing (its
  source entry holds drive.mokuji's digest and length, as the hierarchy's
  does), and the package refuses a line file not built with the drive file it
  opened. It is opened on the first drive that wants a line, while the
  search runs (`DriveGraph.open(source, { lines })`; by default, for a URL,
  the drive file's name with "-lines", and none there means drives without
  their line), and its documents are read once the path is known, all in
  one round. It carries the drive file's `attribution` and `license` too.

- **Who has what.** Since `drive-lines` 2 the file follows mokuji's
  `graph-lines` profile: its document d is drive.mokuji's cell d, with an
  item for each edge of the cell's `e`, in its order, so that an edge's line
  is found by its cell and its place there, which a route over the drive
  file has and a route through a hierarchy has too (graph-ch's `places`).
  mokuji's `RoutingLines` reads it, the documents of the cells a path's
  edges start and end in, in one round.
- **What a document holds.** `l`, an item per edge: [its attribute, a place
  in `a` or -1, then the points strictly between the edge's ends, from its
  start, as lon and lat × 1e6, each a delta from the one before]; or, for
  the edge the other way of one whose line is held, n, its place in its
  end's cell plus 1 (never 0, which a reader resolves only with the drive
  file's cell, and a drive through a hierarchy reads few of those). `a`, the
  attributes: [road's name, the named junction at the edge's start, its
  kind, the one at its end, its kind, then each route's name, network and
  ref], strings or null. An edge with a named junction at an end has its own
  item either way, since its attribute says which end is which.
- **The hierarchy.** An original edge in an unpack document carries its
  place among the edges of its start's cell (`places`, since `drive-ch` 7),
  which ch.ts counts from edges.tsv as build.ts lays the cells out, and
  checks against a few of the drive file's cells. The hierarchy and the
  line file are each bound to the drive file, so the three are read
  together only if they were built together.
- **Before.** `drive-lines` 1 held the pieces in documents of 256 vertices
  of a run across the cells, each piece in its end's with the smaller key,
  to keep the payload offsets read at opening small: a document for each
  cell's vertices was 69,218 documents at 128 a document, 0.53 MB of
  offsets more. A document a cell (57,183 in 関東, about 0.46 MB of offsets) is
  what graph-lines has, so that a reader needs no numbers of the
  application's to find a line.

### What they add, in 関東

The figures in this section are of `drive-lines` 1 (documents of 256
vertices across the cells, below); `drive-lines` 2, a document a cell, has
not been measured yet. A level-0 cell's document holds the lines of every
motorway and trunk road in it, so a drive may read more of the line file
than these say.

| File | Before | After |
|---|---|---|
| drive.mokuji | 79.0 MB | 77.4 MB |
| drive-lines.mokuji | | 46.4 MB (107 MB of JSON, 6.73 million points) |
| drive-ch.mokuji | 10.6 MB | 10.4 MB |
| drive-ch-local.mokuji | 10.0 MB | 9.8 MB |
| drive-ch2.mokuji | 42.2 MB | 41.8 MB |
| drive-ch2-local.mokuji | 41.4 MB | 41.0 MB |

The drive file and the hierarchies were smaller than before, in spite of
`g` and the extra number they had then: the vertices' new order in the cells (Z-order,
not id order) makes their keys compress better.

50 ms a read, each drive from freshly opened files (cli.ts and cli-ch.ts,
the hierarchy over level 0 and over levels 0 and 1); rounds, then MB:
before / now without the line (`--no-detail`) / now with it:

| Drive | Levels | Hierarchy, level 0 | Hierarchy, levels 0 and 1 | Points / steps / junctions |
|---|---|---|---|---|
| 渋谷駅 → 六本木駅 | 2/2/3; 2.38/2.30/2.58 | 2/2/3; 3.71/3.59/3.87 | 3/3/4; 5.09/4.94/5.22 | 83 / 52 / 5 |
| 東京駅 → 横浜駅 | 3/3/4; 3.31/3.19/3.55 | 5/5/6; 4.45/4.30/4.66 | 5/5/6; 6.29/6.10/6.46 | 826 / 131 / 30 |
| 新宿駅 → 八王子駅 | 3/3/4; 3.64/3.50/3.82 | 8/8/9; 4.75/4.58/4.90 | 5/5/6; 6.27/6.08/6.40 | 733 / 146 / 25 |
| 東京駅 → 成田空港 | 5/5/6; 2.96/2.85/3.21 | 6/6/7; 3.80/3.68/4.04 | 5/5/6; 5.41/5.25/5.61 | 1,042 / 152 / 35 |
| 東京駅 → 宇都宮駅 | 10/10/11; 3.70/3.55/3.97 | 5/5/6; 4.22/4.09/4.51 | 6/6/7; 5.91/5.75/6.17 | 2,346 / 204 / 46 |
| 東京駅 → 前橋駅 | 8/8/9; 3.81/3.66/4.06 | 6/6/7; 4.39/4.24/4.64 | 6/6/7; 6.22/6.04/6.44 | 2,144 / 478 / 79 |
| 横浜駅 → 水戸駅 | 8/8/9; 2.90/2.79/3.26 | 6/6/7; 3.28/3.19/3.66 | 6/6/7; 4.54/4.43/4.90 | 2,342 / 195 / 71 |
| 銚子駅 → 軽井沢駅 | | 5/5/6; 1.95/1.92/2.38 | 7/7/8; 3.17/3.12/3.61 | 5,013 / 857 / 68 |
| 小田原駅 → 日光駅 | | 5/5/6; 2.02/1.99/2.45 | 5/5/6; 3.18/3.13/3.59 | 3,891 / 226 / 78 |

- **Without the line**, a drive reads less than before (0.03 to 0.19 MB),
  in the same rounds: the line file is not opened.
- **With it, one round more**: the documents of the whole path are read at
  once. Opening the line file costs no round, since it runs beside the
  search.
- **0.28 to 0.49 MB more than without.** The documents read are 34 to
  246 KB (8 to 46 of them). Opening the line file reads 0.25 MB, mokuji's
  reader asking for the first 256 KiB of a file whatever its offsets need
  (0.10 MB here).
- **Names.** On the seven drives, 92 to 100% of the km has a name or a
  route number. The streets between are mostly nameless, as on the ground.

東京駅 → 横浜駅 by motorway (`cli-ch.ts --names`; roads of 0.3 km or more):

- roads: 丸の内室町線 0.33 km → 鍛冶橋通り 0.46 km → 銀座桜通り 0.38 km →
  Anillo central C1 / 首都高速都心環状線 0.71 km → 首都高速都心環状線 1.3 km →
  首都高速1号羽田線 1.61 km → (no name) 0.31 km → 首都高速道路 0.3 km →
  首都高速1号羽田線 10.18 km → (no name) 0.62 km → 首都高速神奈川1号横羽線 /
  首都高速1号羽田線 0.86 km → 首都高速神奈川1号横羽線 13.49 km →
  首都高速神奈川2号三ツ沢線 0.64 km → (no name) 0.58 km → 環状1号 0.3 km →
  (no name) 0.47 km
- junctions (30): 東京駅南口, 東京国際フォーラム東, 鍛冶橋, 京橋, 銀座通り口,
  新京橋, 銀座, 浜崎橋JCT, 芝浦JCT, 芝浦, 港栄橋, 鈴ケ森, 平和島, 空港西出入口,
  羽田出口, 羽田入口, 大師, 浜川崎, 汐入, 生麦JCT, 守屋町出口, 子安出入口,
  東神奈川出入口, 金港JCT, 横浜駅西口出入口, 北楠橋入口, 西口ランプ入口,
  福祉会館前, 鶴屋町3丁目, 横浜駅西口

On a motorway, every IC passed is named, not only the one left by:
instructions would pick those out. Overture's `names.primary` is now and
then another language's (Anillo central C1, Koshu-kaido Avenue).

**Checked.** check.py checks every drive with a `geometry` (cli.ts and
cli-ch.ts write them with `--json`) against Overture's own lines in
segments.parquet: the line starts and ends at the drive's ends; there is a
step for each edge driven, and the steps cover the line end to end; every
piece was found in its document; each step's points run from one of its
vertices to the other, both points of its segment's line, and those
between are the points of the line between the two, in order and none left
out but within a metre of an end; and the line is as long as the steps,
within 1% or 2 m (the seven: 0.0 to 0.13% apart). The nine drives with
both hierarchies, on and off motorways, and the twenty turn cases and
twenty longer rules over level 0 and over levels 0 and 1, all pass, with
the same times against kenro as before.

**All of Japan**, estimated from 関東's (Japan has 3.48 times its edges,
13.83 million): drive.mokuji about 307 MB (313 MB built, 2% smaller as in
関東), and drive-lines.mokuji about 160 MB, both well under 512 MB. The line
file would have some 44,000 documents, 0.36 MB of offsets read when it is
opened; a drive with its line reads one more round and about 0.4 to 0.6 MB
more, the documents growing with its length. The hierarchies' unpack
documents grow by one number an original edge, which 関東's did not show. The Japan build runs on GitHub's runner,
not measured here.

## Checked against kenro

`check.py` loads `edges.tsv` (one way streets as a negative cost, pgRouting's
convention) into SQLite with kenro's loadable extension and asks
`kenro_dijkstra_cost`, exact over all 3,970,724 edges, for the same pairs. It
also checks each path is made of edges that exist at their level, the right
way along one way streets, sums to the time route.js gave, makes no turn
turns.tsv lists, makes no rule of multiturns.tsv to its last step (its own
reading of the rules, over the path's moves), does not turn round in the road, and carries the segment of
every edge at a vertex with a turn not to make or a step of a longer rule,
and of every edge of a segment between a rule's steps. A drive with a line
along the roads has it checked too (see The line, the names and the
junctions). kenro knows nothing of turns: a drive ignoring them should
be as quick as kenro's, and one keeping to them no quicker.

```sh
node --max-old-space-size=8192 pipeline/drive-route/cli.ts work/drive-route/drive.mokuji --delay=0 --json --no-flat > work/drive-route/drives.json
work/venv/bin/python -I pipeline/drive-route/check.py work/drive-route work/drive-route/drives.json <libkenro_ext>
```

All seven levelled drives are the quickest, to the tenth of a second: the
levels cost nothing here, and the quickest way of none of the seven makes a
turn it may not or turns round in the road (the searches refuse 90 to 514
turn moves and 5,500 to 45,000 U-turn moves on the way). kenro takes 3 to 4 s
a pair.

For the turns themselves, `turncases.py` picks twenty at random and drives
from the far end of the piece a car comes by to the far end of the piece it
would turn onto:

```sh
work/venv/bin/python -I pipeline/drive-route/turncases.py work/drive-route 20 > work/drive-route/turncases.json
node --max-old-space-size=8192 pipeline/drive-route/cli.ts work/drive-route/drive.mokuji --delay=0 --json --samples=work/drive-route/turncases.json > work/drive-route/turndrives.json
work/venv/bin/python -I pipeline/drive-route/check.py work/drive-route work/drive-route/turndrives.json <libkenro_ext>
```

Ignoring turns, all twenty are kenro's quickest. Keeping to them, none makes
a turn it may not or turns round in the road, and seventeen are slower: from
4% (a parallel segment that may turn) to 20 minutes where kenro's is 0.8
(turn 15, found with the radii tripled). Fourteen of them pass the turn's
vertex by another way, and three (turns 10, 17 and 20) keep away from it.
The three that are not slower (turns 2, 8 and 16) do not pass it either way:
turncases.py picks drives without asking whether the quickest goes through
the turn.

With `--multi`, it picks twenty of the longer rules, from the first
segment's far end to the last's, off the trunk roads at both ends:

```sh
work/venv/bin/python -I pipeline/drive-route/turncases.py work/drive-route 20 --multi > work/drive-route/multicases.json
node --max-old-space-size=8192 pipeline/drive-route/cli.ts work/drive-route/drive.mokuji --delay=0 --json --samples=work/drive-route/multicases.json > work/drive-route/multidrives.json
work/venv/bin/python -I pipeline/drive-route/check.py work/drive-route work/drive-route/multidrives.json <libkenro_ext>
```

Ignoring turns, all twenty are kenro's quickest, and sixteen of those make
every step of their rule. Keeping to them, none does: the sixteen take 7%
to 24 times as long (2 seconds to 2.4 minutes more, short as the drives are), five of
them making the rule's first step and then going another way, eleven not. The
other four (turns 5, 12, 14 and 20) are not slower; their quickest does not
make the rule.

## Off motorways

A drive may keep off motorways (`route(from, to, { motorways: false })`, the
page's 下道だけ, `cli.ts --no-motorways`): ordinary roads, national roads
(trunk) included, and toll roads and 自動車専用道路 only where it must
(below). prepare.py marks each piece of a class-motorway segment, its links
included (首都高 too), and build.ts lists them in each cell as `h`, by their
place in `e`; the search does not drive them. A hierarchy is built for one
or the other, since the shortcuts differ: ch.ts `--no-motorways` writes the
twin, and the package refuses a drive the hierarchy is not for. check.py
checks a drive off motorways against kenro over the edges off them, weighed
as below, and fails it if it drives a motorway.

prepare.py marks a piece of any other class that came from an OSM way with
`motorroad=yes` (自動車専用道路) or `toll=yes` (有料道路) too. Overture has
neither tag, but a segment's `sources` name the OSM ways it came from and
where along it each lies (`w31888638@18`, `between`); motorroads.py lists
the ways from the OSM extract junctions.py reads, and a piece that a listed
way overlaps by more than a millionth of its segment is marked. Japan's
extract (2026-12-02) has 2,900 such ways outside the motorway classes:
小田原厚木道路 and 横浜新道 (trunk), 関門トンネル (国道2号), 安芸灘大橋,
伊豆スカイライン, 有峰林道, and 338 service roads.

The marks are bits, kept apart: edges.tsv's `motorway` column is 1 for
class motorway, 2 for 自動車専用道路, 4 for a toll road (小田原厚木道路 is
6), and a cell lists them beside `h` as `hb` (left out where every one is
1). A drive off motorways does with them what the package's `OFF_MOTORWAYS`
says, as a car navigation's 一般道優先 does: it keeps off bit 1, and weighs
an edge with bit 2 or 4 at 5 times its time (`penalty`), so that it takes
a toll road only where the ordinary roads would take more than five times
as long as it, or where there are none. ch.ts `--no-motorways` builds the
hierarchy the same way and writes the three into it as attrs
`avoid-bits`, `penalty-bits` and `penalty`; the package refuses a
hierarchy for drives off motorways with others, since its search near the
ends weighs the drive file's edges by `OFF_MOTORWAYS`. A drive's `seconds`
are the time driven, each edge's cost in the drive file, which the
hierarchy's unpack documents keep for each of its original edges whatever
it weighed them; `costExact` is the search's cost, the weights in it. Where a car
may start (flag bit 4) is in a large piece of the edges off bit 1. The
package's own search, gone since (drive files before graph-cells), bounded
A* by the fastest of them at its time driven, which a weighed edge is
slower than; mokuji's, over the levels and through every hierarchy, by the
file's `cost-per-km`, motorways included, which holds as well but expands
more.

5 is enough for both: on a small extract around 小田原厚木道路 and 関門,
伊勢原駅 → 小田原駅 by ordinary roads alone takes 45.7 min, and with
小田原厚木道路 unweighed 40.8 (15.6 km of it), so it is kept off at any
weight over 1.2; 下関駅 → 門司港駅 has no other road and takes
関門トンネル, 18.1 min (its weight 42.7). At 5, a 1 km toll bridge (1.5 min)
is taken to save a detour of more than 6 min. A drive on motorways is not
changed. Separate switches (tolls alone, 自動車専用道路 alone) would be
hierarchies built with other `--avoid-bits`, `--penalise-bits` and
`--penalty`, with no new drive.mokuji, and a search and an API option that
choose them. The drives off motorways measured in this file are from
before the weights.

Off motorways in 関東, 50 ms a read, levels / hierarchy rounds:

| Drive | Route | Levels | Hierarchy |
|---|---|---|---|
| 東京駅 → 横浜駅 | 30 km, 47 min (34 by motorway) | 3 | 1 |
| 東京駅 → 宇都宮駅 | 107 km, 164 min (117) | 11 | 2 |
| 銚子駅 → 軽井沢駅 | 243 km, 369 min (268) | 27 | 3 |
| 小田原駅 → 日光駅 | 219 km, 333 min (191) | 23 | 4 |

All nine drives off motorways pass check.py, with the levels and with the
hierarchy alike, and seven are kenro's quickest off motorways. Two are
slower:

- 横浜駅 → 水戸駅, by 5.0%;
- 小田原駅 → 日光駅, by 0.66%.

Both searches are slower by the same, so it is the levels' limit. Off
motorways, level 0 is the trunk roads alone, which leave more of a long
drive to main roads and streets beyond the radii.

## Contraction hierarchies over level 0

Without precomputation, a drive's rounds grow as A* creeps along the
motorways a cell at a time: 銚子 → 軽井沢 (278 km) takes 20. `ch.ts` writes a
second file, `drive-ch.mokuji` (7.6 MB, 11.2 MB since its edges carry their
level for two-level hierarchies and it has unpack documents), with
contraction hierarchies over level 0, naming vertices by drive.mokuji's own
level-0 keys. It is bound to the drive.mokuji it was built against (see Over
levels 0 and 1), so a rebuilt drive.mokuji needs a rebuilt drive-ch.mokuji.
The page does not use the hierarchy; `cli-ch.ts` does. The figures in this
section are from before the two fixes to prepare.py in All of Japan.

### The profiles

All three files follow mokuji's profiles (its PROFILES.md), as their
metadata says: drive.mokuji is a `graph-cells` file, a hierarchy over the
drive file's own costs or, off motorways, over their weights a `graph-ch`
file (the one off motorways with `costs: weighed`), and drive-lines.mokuji
a `graph-lines` file. Since `drive-route` 2 and `drive-ch` 7 the turn rules
are the profiles' too:

- **drive.mokuji** has `edge-link` 4: an edge's segment, signed by the way
  it is driven, is its link, 0 where no rule is about it (above). A cell's `t` lists the turns not to make as
  transitions, [vertex, from segment, to segment, -1], and `q` the steps of
  the longer rules as sequences, [vertex, rule, step, from segment, to
  segment, -1 at the last step and -2 at the others]. `turn-back` [2, 2]:
  a car turns round only at a vertex whose flags (its third number) have
  bit 2, a dead end.
- **A hierarchy** has `ends` (an edge's numbers after its six are the
  segments it leaves and arrives by and the vertices after its start and
  before its end, the hierarchy's names of them), `turn-back` [3, 2] over
  `p`, and `places` (an original edge's place among the edges of its
  start's cell, last in `o`). Its core's `t` and `q` are as drive.mokuji's.

So any reader of the profiles, mokuji/routing alone, keeps to the turns and
to no U-turn but at a dead end as the package does, and draws and names a
drive: on motorways, snapping as the package does, it finds the drives the
package finds (packages/whereabouts/README.md has an example). What
is still the package's is after the profile's fields: the motorway bits a
drive off motorways keeps off or weighs (`h`, `hb`), and which vertices a
car may start at (bits 1 and 4 of a vertex's flags). A reader without them
may snap an end elsewhere, and searches the hierarchy off motorways only
with rules weighing the streets near the ends alike (drive-rules.ts). The
package reads `drive-route` 2, `drive-lines` 2 and `drive-ch` 7 only, and
refuses a file from before with an error to build it again: the files and
the Worker that reads them go out together. Through a hierarchy, a drive
keeps to the turns always (ch.ts's witnesses keep to them, so a search that
ignored them would miss drives); one that ignores them searches the levels.

### The hierarchy

- **Contraction.** Level 0's 95,877 vertices are contracted, least important
  first (edge difference, contracted neighbours, depth), until 8,000 are
  left.
- **The core.** Those 8,000 are the core. They include the 1,525 vertices a
  turn rule is about, which are never contracted:
  - the vertex of a one-step ban;
  - a step of a longer ban;
  - an end of a piece of a segment between a longer ban's steps.
- **No rule inside a shortcut.** A shortcut stands for a path through
  contracted vertices only, so no rule is about any vertex inside it, and it
  does not turn round in the road at its middle vertex unless that is a dead
  end. A core vertex has loops: a shortcut back to itself, by which a drive
  can get round a turn not to make there. A shortcut records what a turn
  rule or U-turn needs at its two ends:
  - the segment it leaves by and the one it arrives by;
  - the vertex after its start and the one before its end.
- **Witnesses.** A path proves a shortcut needless only if:
  - it leaves and arrives by the same segments where an end is core (ch.ts
    tells edges apart by their segments while it contracts; the file has
    their links, 0 where no rule is about them, as graph-ch asks);
  - it passes core vertices only by moves no rule is about there (not a
    banned turn, not a step, not along a segment between steps, not a
    U-turn).

  At a vertex outside the core, a witness does not check U-turns, nor which
  way the car came to its start. A witness that only exists by turning
  round there could leave out a shortcut a drive needs. None of the drives
  below hit one, but nothing rules it out.
- **Why the core is 8,000.** Contracting every vertex but the 1,525 joined
  nearly every pair of them by a shortcut: 410,000 core edges. With 8,000
  left, the core has 15,195 edges and 137,277 shortcuts, and its document is
  1.7 MB of JSON, read whole.
- **Documents.** One a geohash-5 cell of the other vertices (1,580, the
  largest 165 KB of JSON), and the core. An edge names the document of its
  far vertex, so it is followed without the dictionary. What only
  unpacking needs is in unpack documents of about 250 edges each (see What
  a long drive reads).

### The search

`ch.js` runs one search forwards (over two levels, read level 0 below as
the hierarchy's levels, and 10 km as 3 km: see Over levels 0 and 1):

- **Near the ends**, it is route.js's, but for level 0: within 10 km of an
  end the search takes the hierarchy's edges up and down whatever its
  phase, where it took drive.mokuji's level-0 edges at first.
- **Up.** From any level-0 vertex, the search goes up, to a vertex ranked
  higher, by an edge or a shortcut, and across the core.
- **Down.** Far from the ends it goes down only towards the destination:
  into the vertices from which the level-0 vertices within 10 km of the
  destination are reached going up. Those are found before the search
  starts, by climbing from them. Near the start, it may also go down into
  the level-0 vertices within 10 km of the start.
- **Turn rules.** They are kept to as route.js keeps them: the state is the
  same, plus whether it has gone down yet (reset when it leaves level 0, so
  that it may go up again when it comes back). At a shortcut's ends, the
  search uses the segments and vertices the shortcut records.
- **Radii.** They have to be finite: there is no flat search here.

### What is read

- **The first round** reads route.js's cells near the ends but level 0's,
  the hierarchy's cells within 10 km of them, and the core. (It read
  drive.mokuji's level-0 cells too at first.)
- **The climb** has found everything it needs in those, on all nine drives,
  so it has read nothing more.
- **The search** needed nothing more on all nine either. That was measured,
  not guaranteed:
  - an edge up to a vertex whose cell was not read costs a round;
  - a level-0 vertex reached by a drive edge, whose cell the hierarchy does
    not know, costs a second round in the same step, and a read of its
    level-0 drive cell (geohash-4, large).
- **Unpacking** a path's edges costs a round for their unpack documents,
  then a round for each depth of shortcuts. The time is known before it, and the line after.

The table is of the first version, before the unpack documents and before
the two fixes to prepare.py. 50 ms a read:

| Drive | Levels: rounds, MB | Hierarchy: rounds (of them unpacking), MB (of them the hierarchy's) | Same time |
|---|---|---|---|
| 渋谷駅 → 六本木駅 | 2, 2.3 | 1 (0), 4.4 (1.5) | yes |
| 東京駅 → 横浜駅 | 3, 3.2 | 1 (0), 5.2 (1.7) | yes |
| 新宿駅 → 八王子駅 | 3, 3.5 | 1 (0), 5.4 (1.7) | yes |
| 東京駅 → 成田空港 | 5, 2.9 | 4 (3), 4.6 (1.7) | yes |
| 東京駅 → 宇都宮駅 | 10, 3.6 | 5 (4), 5.1 (1.8) | yes |
| 東京駅 → 前橋駅 | 8, 3.7 | 4 (3), 5.3 (1.8) | yes |
| 横浜駅 → 水戸駅 | 8, 2.8 | 4 (3), 4.2 (1.7) | yes |
| 銚子駅 → 軽井沢駅 | 20, 2.5 | 4 (3), 2.3 (1.2) | yes |
| 小田原駅 → 日光駅 | 15, 2.3 | 5 (4), 2.5 (1.3) | yes |

**What it costs.** The hierarchy saves rounds on long drives, and costs
bytes on short ones: up to 2 MB more. Most of the extra is:

- drive.mokuji's level-0 cells near the ends (geohash-4, up to 356 KB of
  JSON), for level 0's own edges and the keys at other levels;
- the core.

The first has since gone: the hierarchy's cells hold the keys, and its
edges stand for level 0's near the ends (see What a long drive reads). The milliseconds are left out: the machine was busy when they
were measured, and they varied by more than the differences.

**Checked.** For the nine drives, the twenty one-step turn cases and the
twenty longer ones:

- `cli-ch.ts` drives each both ways and exits 1 if the hierarchy's is not
  as quick as the levels'. All 49 are as quick.
- `check.py` checks both drives of each, as it checks route.js's: every
  edge exists, turn rules and U-turns are kept, segments are carried. Its
  labels say route.js for both.
- The seven samples are kenro's quickest.

```sh
node --max-old-space-size=8192 pipeline/drive-route/cli-ch.ts work/drive-route/drive.mokuji work/drive-route/drive-ch.mokuji --delay=0 --json [--samples=work/drive-route/turncases.json] > work/drive-route/ch-drives.json
work/venv/bin/python -I pipeline/drive-route/check.py work/drive-route work/drive-route/ch-drives.json <libkenro_ext>
```

Two drives are slower than kenro, by 2.1% (銚子 → 軽井沢) and 0.15%
(小田原 → 日光). route.js's levels are slower by the same, so it is the levels' limit,
most likely a way off the main roads away from both ends (not looked into). Turn 15, which
route.js finds only with the radii tripled, ch.js finds the same way.

## All of Japan

`fetch.py --region japan` takes boxes around Japan, and the same steps
build all of Japan (Overture 2026-11-18.0). The build below was fetched with
four boxes, since made seven: those four cut off 福江島 west of 128.9° and
took in Korea's 鬱陵島 and the Russian-held 国後島, each a piece of its own
that no drive reaches.

| Step | Time | Memory at most | Output |
|---|---|---|---|
| fetch.py | 3 h 13 min (the download; 21 min of CPU) | | 1.03 GB of segments, 683 MB of connectors |
| prepare.py | 166 s | 8.3 GB | 10.64 M vertices, 13.83 M edges, 22,318 turns, 2,337 longer rules |
| build.ts | 91 s | 5.7 GB | drive.mokuji, 313.4 MB, 380,863 cells (827 / 15,914 / 364,122) |
| ch.ts | 48 s | 2.6 GB | drive-ch.mokuji, 56.3 MB, over level 0 (433,455 vertices) |
| ch.ts --no-motorways | 39 s | 2.5 GB | drive-ch-local.mokuji, 52.3 MB |
| ch.ts 20000 --levels=2 | 131 s | 6.3 GB | drive-ch2.mokuji, 193.1 MB, over levels 0 and 1 (1,423,265 vertices) |
| ch.ts 20000 --levels=2 --no-motorways | 105 s | 6.8 GB | drive-ch2-local.mokuji, 188.7 MB |

(Times and memory are of the build before the unpack documents were cut
smaller.)

Building it found what 関東 had not:

- **Compression.** mokuji 0.3's builder compressed every payload block at
  once, a `CompressionStream` each, and for 380,863 blocks that ran past
  60 GB. mokuji 0.4.0 compresses 16 at a time.
- **Where a car may start.** The flag was a piece of 1,000 vertices or more
  with one way streets taken both ways. 札幌駅 and 大通 snapped to the end
  of a one way street with no way out, and every drive from there found
  none. The flag is now a strongly connected piece of 1,000 or more: Japan
  has 28 (関東, one). Turns not to make are still not counted in it. Off
  motorways a second flag (bit 4) is the same over the edges off them, so
  that a drive off motorways does not start in a service area, and its A*
  bound is the fastest edge off motorways.
- **Bans with no way out.** On 道央道 at 豊浦, coming one way, Overture
  bans going straight on and taking the link, and the U-turn: a car there
  cannot go on. 札幌駅 → 函館駅 left the motorway for 19 minutes of national
  road to keep to it. A car may not turn round at a junction, so where a
  vertex's bans leave a car coming in by one segment no way on but back,
  prepare.py drops those bans, for that way in: 153 in Japan, 55 in 関東.
- **Short minor pieces between main roads.** 14 m of street joins two
  trunk roads at 大沼, 18.7 km from 函館. The levels use streets only within
  3 km of an end, and went round it. prepare.py lifts a piece of 100 m or
  less to the level of the roads at both its ends: 47,434 in Japan, 13,344
  in 関東.

The drives (`work/drive-jp/long.json`), 50 ms a read, the hierarchy over
level 0 / over levels 0 and 1:

| Drive | Route | Rounds | Read |
|---|---|---|---|
| 東京駅 → 横浜駅 | 34 km, 34 min | 6 / 8 | 7.7 / 10.6 MB |
| 東京駅 → 名古屋駅 | 347 km, 280 min | 10 / 7 | 8.7 / 11.5 MB |
| 東京駅 → 新大阪駅 | 494 km, 386 min | 12 / 10 | 8.7 / 12.0 MB |
| 東京駅 → 博多駅 | 1,090 km, 830 min | 14 / 8 | 7.9 / 11.0 MB |
| 東京駅 → 仙台駅 | 369 km, 289 min | 12 / 7 | 7.7 / 10.5 MB |
| 青森駅 → 鹿児島中央駅 | 1,909 km, 1,547 min | 23 / 12 | 6.4 / 9.0 MB |
| 札幌駅 → 函館駅 | 315 km, 267 min | 20 / 8 | 5.9 / 8.2 MB |

Off motorways:

| Drive | Route (levels 0 and 1) | Rounds | Read |
|---|---|---|---|
| 東京駅 → 博多駅 | 1,114 km, 1,715 min | 12 / 11 | 7.6 / 12.3 MB |
| 青森駅 → 鹿児島中央駅 | 1,849 km, 2,822 min | 16 / 13 | 6.2 / 10.2 MB |
| 広島駅 → 高知駅 | none: every road bridge to 四国 is a motorway | | |

Without a hierarchy, the levels took 114 rounds for 東京駅 → 博多駅 and 214
for 青森駅 → 鹿児島中央駅 (before the two fixes to prepare.py).

kenro is quicker by:

| Drive | Level 0, by motorway | Level 0, off motorways | Levels 0 and 1, by motorway | Levels 0 and 1, off motorways |
|---|---|---|---|---|
| 東京駅 → 名古屋駅 | 0 | 5.5% | 0 | 0.67% |
| 東京駅 → 新大阪駅 | 0 | 4.4% | 0 | 0.67% |
| 東京駅 → 博多駅 | 0 | 10.6% | 0 | 0.55% |
| 東京駅 → 仙台駅 | 0 | 0.06% | 0 | 0.06% |
| 新潟駅 → 金沢駅 | 0 | 0.21% | 0 | 0.21% |
| 青森駅 → 鹿児島中央駅 | 1.7% | 2.9% | 0.31% | 0.14% |
| 札幌駅 → 函館駅 | 0 | 0.97% | 0 | 0.34% |

What it shows:

- **Rounds stay between 6 and 23 whatever the distance.** Over level 0
  the hierarchy and the levels find the same drive every time.
- **Every drive passes check.py**, both ways, with all four hierarchies,
  and the 関東 drives (the nine, the turn cases and the longer rules) pass it
  again on the rebuilt files.
- **Over levels 0 and 1, the levels' limit almost goes.** Over level 0
  alone, the search uses main roads only within 10 km of an end, which off
  motorways (where level 0 is national roads alone) left 東京駅 → 博多駅
  10.6% slower. kenro ignores turns, so some of what is left may be turns.
- **It reads a third to two-thirds as much again.** Of the 17 drives found each way,
  over levels 0 and 1 a drive reads 7.7 to 12.3 MB, against 5.5 to 8.7 MB
  over level 0 (see What a long drive reads).
- **Opening the file reads 3 MB more than 関東's.** The payload offsets
  are 8 bytes a block, read whole at opening.
- **check.py held only the edges the drives touch.** kenro takes 21 to
  24 s a pair over 13.8 million edges, and check.py peaked at 13 GB, most
  of it SQLite's.

### What a long drive reads

東京駅 → 博多駅 by motorway, by when it is read (MB here and in the tables
above are cli-ch.ts's, 2^20 bytes):

| | Levels 0 and 1: drive file | hierarchy | Level 0: drive file | hierarchy |
|---|---|---|---|---|
| Opening (the payload offsets, mostly) | 3.12 | 0.40 | 3.12 | 0.26 |
| The first round, the climb and the search | 1.45 | 5.13 (2.95 the core) | 1.94 | 2.05 (1.08 the core) |
| Unpacking | | 0.91 | | 0.50 |
| All | 11.01 | | 7.87 | |

Three changes took 16.7 MB down to 11.0 (and over level 0, 10.2 to 7.9).
The 36 drives across Japan have the same times as when kenro checked them,
and the 関東 drives, turn cases and longer rules pass check.py again:

- **Unpack documents.** What only unpacking needs (a shortcut's children,
  an original's level, keys at that level, point and segment) is in a
  document of its own beside each cell, read only for the path. The search's
  cells and the core no longer carry it: the core went from 14 to 9.3 MB of
  JSON. The files are larger, as the unpack documents hold every edge.
- **Smaller unpack documents.** A cell's unpack document held all its edges,
  tens of thousands in a city, of which a path uses a few: 東京駅 → 博多駅 read
  284,930 records to use 926. They are now cut into documents of about 250
  edges (a cell's last one fewer), by the vertex that owns them (never one
  vertex's in two), ordered along a Z-curve over the vertices' points, and a
  cell's vertices say which is theirs: unpacking went from 3.23 to 0.91 MB,
  and over level 0 from 0.97 to 0.50. Over levels 0 and 1 there are 33,175
  unpack documents where there were 17,860: 0.11 MB more at opening. It
  costs rounds on short drives: a document often held the shortcuts'
  children's children too, and now each depth is a round, so 東京駅 → 横浜駅 takes
  8 rounds where it took 4 (over level 0, 6 where 4). Documents of 1,000
  took 2 rounds off it, 1 off 東京駅 → 博多駅 and none off the others, for up to
  1.2 MB more.
- **No level-0 cells of the drive file.** The first round read drive.mokuji's
  level-0 cells near the ends (geohash-4, large) for level 0's edges and the
  vertices' keys at other levels. The hierarchy's cells now hold those keys,
  and near the ends the search takes the hierarchy's edges up and down
  whatever its phase. That is narrower than the drive file's level-0 edges
  were: an edge down is taken only into a vertex near the start, or towards
  the destination, so a drive can be slower (not wrong) where one leaving
  the 10 km would have been quicker. None of the drives measured was.

What is left, and what was tried:

- **The payload offsets** (3 MB at opening) are mokuji's to change: read
  in chunks of 4,096 blocks they would be 0.2 to 0.5 MB a drive, for one
  more round (measured for mokuji's proposal, in mokuji's tmp/). Putting 4
  or 16 cells in a block instead made 関東's seven drives read more, 3.0 to
  6.2 MB and 4.7 to 10.5 MB against 2.4 to 3.8 MB on the same file
  (cli.ts): a block is read whole.
- **Unpacking** takes a round for each depth of shortcuts, up to 11.
- **The core** is read whole: 2.95 MB over levels 0 and 1, 1.08 MB over
  level 0.
- **Rounds** went up with the unpack documents: 東京駅 → 横浜駅 over
  level 0 takes 6 rounds where it took 1 before them.

## Over levels 0 and 1

`ch.ts --levels=2` builds the hierarchy over levels 0 and 1, main roads
too. A vertex is in it once, by its level-0 key, or its level-1 key where it
has none; an original edge keeps its level and its ends' keys at that level,
so an unpacked path names its vertices as the drive file does, with a
change of level between where the two differ. ch.js reads the level count
from the file's attrs, and uses the drive file's main roads only within
3 km of an end, as streets: further out the hierarchy has them.

- **The core has to be larger.** Over levels 0 and 1 in Japan, 10,290
  vertices are about a turn rule, more than the 8,000 left over level 0.
  Contracting every other vertex joined them by 1.03 million core edges
  (126 MB of JSON), and with motorways the contraction had not finished in
  66 minutes. With 20,000 left, the core has 102,631 edges and was 14 MB of
  JSON (9.3 MB once unpacking's fields moved to their own documents); with
  40,000, 144,883 edges and 18.8 MB. The core is read whole by every long
  drive.
- **関東** (core 20,000): the nine drives are kenro's quickest but 銚子駅 →
  軽井沢駅 (0.82%, from 2.07% over level 0) by motorway, and 横浜駅 → 水戸駅
  (0.07%, from 0.09%) off them.
- **An end far from a road.** Over two levels, the drive file's main roads
  are used only within 3 km of an end, and an end can snap to a road further
  off; a drive not found is tried again with main roads within 30 km. Of
  ten points in 群馬 and 栃木 that snap 3.2 to 7.5 km away, all were found
  the first time, and one (138.6, 36.8 to 東京駅) is 0.3 min slower than the
  levels' drive (not looked into; the witnesses' U-turn gap above may be
  why).
- **cli-ch.ts** exits 1 only if the hierarchy is slower than the levels:
  over two levels it may be quicker.

The hierarchy pins drive.mokuji by mokuji's pairing (SPEC §6.1, mokuji
0.4.0): ch.ts writes drive.mokuji's digest and length in its source entry,
and ch.js refuses a drive.mokuji the hierarchy was not built against
(`boundTo`), at no read. Both levels of hierarchy do.

## What it gets wrong

- Off motorways, a vertex whose only other way on is a motorway is not a
  dead end, so a drive kept off motorways may not turn round there.
- Off motorways, a toll road or 自動車専用道路 is weighed at a fixed 5
  times its time, not by its toll or the detour a driver would accept. A
  piece is marked whole if any of it is on such a way, and a way OSM does
  not tag is not marked. The page's route.js keeps off every marked edge, as
  before the weights, and may start at a place a toll road alone reaches
  (the file's start flag now leaves out bit 1 alone), then find no drive;
  ch.js, which nothing uses now, would count a weighed edge's weight as its
  time on the new hierarchies.
- With the hierarchy, a U-turn onto a parallel edge of another level can
  go unseen where a shortcut's last vertex but one lies beyond the
  hierarchy's cells read near the end: check.py would catch it. None of the
  drives hit it.
- Turning costs nothing, and timed turn restrictions are ignored. A U-turn is made only at a dead end: one at a junction
  where it is allowed is not considered.
- Times are a class's speed, not traffic, lights or time of day; tolls are
  not counted.
- Timed closures (`during`) and size limits are ignored: roads closed at
  night or to lorries are open. A road open only to reach a place there is
  open to drive through.
- The levels are not exact. A drive that would leave level 0 far from both
  ends (main roads or streets in the middle) is not found that way. Across
  Japan that cost up to 10.6% off motorways. The hierarchy over levels 0 and
  1 brings the drives measured within 0.82%; streets in the middle are still
  missed (see All of Japan).
- Turn bans that leave a car no way on are dropped for that way in, and
  short minor pieces between main roads are lifted to their level (see All
  of Japan). Both are heuristics over Overture's data.
- Points are snapped to the nearest vertex in the street and main-road cells
  around them, which can be across a river, on the other side of an elevated
  road, or a main road several km off when no street is near.
- Junction names are OSM's on the node Overture's connector came from. A
  signal on each approach of a large junction, off the connector, is not
  found; every IC a motorway passes is named.
- A piece's points are cut from its segment's line by their place along it
  on a sphere, against Overture's connectors' places on the spheroid. On a
  long segment that turns, the two can drift a few metres apart, and a point
  near a connector could land on the wrong piece. check.py found none on
  the drives measured.
