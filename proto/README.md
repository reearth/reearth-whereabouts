# Routing prototypes

Four prototypes of routing over mokuji files read with range requests, the
way Whereabouts reads its place files. The drive and walk files are built by
pipeline/drive-route and pipeline/walk-route now, whose READMEs say how they
hold the graphs, and searched by packages/whereabouts (/v1/jp-route); what
is left of those two here is their first searches and pages. Rail and the
trips on foot and by train are not part of the API or the pipeline.

| | Data | Area | File |
|---|---|---|---|
| [rail-route](rail-route) | 国土数値情報 N02 (CC BY 4.0) | all of Japan | 387 KB |
| [walk-route](walk-route) | OpenStreetMap (ODbL) | all of Japan | 319.2 MB |
| [drive-route](drive-route) | Overture transportation (ODbL) | 関東 | 77.7 MB (and 46.4 MB of lines and names beside it) |
| [trip-route](trip-route) | walk-route's and rail-route's files | Tokyo's 23 wards | none of its own |

What a release still needs is in [TOWARD-RELEASE.md](TOWARD-RELEASE.md).

This page brings together what was measured, how the three files hold their
graphs, and an estimate of what the same would take for all of Japan. The
READMEs of rail-route, trip-route, pipeline/drive-route and
pipeline/walk-route say how its figures were measured. Figures marked
"(counted for this page)" were counted from the built files or from Overture
for this page, and appear in no README. KB and MB are 2^10 and 2^20 bytes,
as in the READMEs.

## What was measured

Every read waited 50 ms to stand for the network, and each search started
from a freshly opened file. Reads come in rounds: the reads a search makes at
once, waiting for all of them before it goes on. The opening read (the file's
first 256 KiB) comes before the first round.

| Search | Time | What it read |
|---|---|---|
| Rail, 新宿 → 東京 / 東京 → 博多, range requests | 0.55 s / 5.2 s | 10 / 104 requests |
| Rail, the same, the whole file in one request | 71 ms / 213 ms | 387 KB |
| Walk, 0.8 to 7.2 km, with the ring | 73 to 698 ms, 1 to 12 rounds | 426 to 896 KB |
| Walk, 13 and 23 km, with the ring | 2.0 s and 4.2 s, 28 and 74 rounds | 1.5 and 2.9 MB |
| Drive, 3 to 150 km (7 samples), with the levels | 0.25 to 0.96 s, 2 to 10 rounds | 2.3 to 3.7 MB, 43 to 98 requests |
| Drive, the same, one level ("flat"), no delay | 8 to 3,791 rounds | up to 29 MB |
| Trip on foot and by train, 23 wards (6 samples) | 0.11 to 0.21 s, 2 to 5 rounds | 0.5 to 1.0 MB of walking cells |

Notes on the table:

- **Walks** read the eight cells around the current one in the same round
  ("the ring"). Without it, the same walks take 0.15 to 1.4 s.
- **Flat drives** are A* with every level everywhere. At 50 ms a round,
  東京 → 宇都宮's 3,791 rounds would wait over three minutes. That is
  worked out, not measured.
- **Re-running the drives** after the bans over two or three segments went
  in gave times within 5% of the table's.

Checked against kenro's exact Dijkstra over the same edges (pgRouting's
algorithm, in SQLite):

- **Walks**: the six walks, each with and without a wheelchair, are equal
  to the centimetre.
- **Drives**: the seven drives are equal to the tenth of a second.

Drives keep to these rules on where a car may go:

- one-way streets;
- one-step turn bans: 6,504 at 3,665 vertices;
- bans over two or three segments: 518, mostly U-turns across a central
  reservation;
- no turning round in the road, except at a dead end.

Three sets of test drives were checked against kenro. The 20 one-step and
20 multi-step drives were picked near a ban at random, without asking
whether the quickest way goes through it.

| Test drives | Ignoring the bans | Keeping to the bans |
|---|---|---|
| 20 near a one-step ban | All 20 equal kenro's quickest. | None makes a banned turn; 17 are slower. |
| 20 near a ban of two or three segments | All 20 equal kenro's quickest, and 16 of them make every step of the ban. | None makes every step; those 16 are slower. |
| The 7 sample drives | — | Still kenro's quickest. |

Keeping to the bans, the seven sample drives expand 1.5 to 1.7 times as many
states.

What held up:

- **Rail.** A graph this small is cheaper to read whole than piece by
  piece.
- **Walking.** Reading a cell at a time works for walks up to about 7 km,
  with the ring: under a second and under 1 MB. Longer walks need
  precomputed shortcuts.
- **Driving.** Reading a cell at a time works only with the levels, because
  A*'s bound is loose: the straight line at 80 km/h against streets at 15.
  - The levels: streets within 3 km of either end, main roads within 10 km,
    and motorways and trunk roads everywhere.
  - Because the radii are fixed, the street and main-road cells a drive may
    use are known before it starts, and are read in its first round.

## How the files hold the graphs

### Walking and driving

The walking and driving files are built the same way:

- **A geohash cell is a document**, and each document is a payload block of
  its own (`docsPerPayloadBlock: 1`). One range read fetches one cell and
  nothing else.
- **The dictionary is resident.** It maps a cell's key to its document, and
  is asked only for the cells around the two ends.
- **A vertex's key names its document.**
  - A key is `doc × 2^16 + place` for walking and `doc × 2^20 + place` for
    driving.
  - So an edge into another cell says which block to read next, without the
    dictionary.
- **The payload is JSON of flat number arrays.**
  - `n`: the vertices as `[lon×1e6, lat×1e6, flags]`.
  - `e`: the edges leaving them.
  - `r`: the documents of the eight cells around this one.
- **Walking has a second file of line documents**, a document a cell,
  bound to the walk file and read only for the path found, after the
  search: the points between each edge's ends and its way's `name` and
  `ref`. In the 23 wards it is 3.4 MB beside the 13.8, and a walk with its
  line reads one round more, of 11 to 70 KB, and 256 KiB to open it
  (pipeline/walk-route/README.md, The line and the names).
- **The vertex flags** say where a search may start. For walking, two bits:
  where a walk may start, and where a wheelchair walk may. For driving: where
  a car may start, and dead ends.

| | Cells | `e`, per edge | Other fields | Cost |
|---|---|---|---|---|
| Walk | 1,751, geohash-6 | `[from, to key, decimetres, flags]`: steps, not for wheelchairs, indoor, platform | `g`, the cell | metres; steps count 1.5 times |
| Drive | 103 geohash-4 (level 0), 2,184 geohash-5 (level 1), 54,896 geohash-6 (level 2) | `[from, to key, tenths of a second, decimetres, segment]` | `u`, `t`, `m`, `g` | tenths of a second, at a class's speed, or the posted limit where that is lower |

The driving file has a few more fields:

- **Levels.** A cell holds the edges of its own level only.
- **`u`.** A vertex on roads of several levels has a key at each level, and
  `u` lists its keys at the other levels. Moving between levels costs
  nothing.
- **`t`** lists the one-step turn bans at a cell's vertices.
- **`m`** lists the steps of the bans over two or three segments.
- **Segment numbers.** An edge carries its segment only where a turn rule
  needs it, and 0 elsewhere.
- **`g` and the line file.** The lines along the roads, the roads' names
  and numbers and the junctions' names are in a second file,
  drive-lines.mokuji, bound to drive.mokuji: 12,921 documents of 256
  vertices each, read in one round once a drive is found; `g` says which a
  cell's vertices are in (pipeline/drive-route/README.md, The line, the names and
  the junctions).

The levels take up very different amounts of space (JSON before
compression, counted for this page):

| Level | Roads | Cells | Payload | Average cell |
|---|---|---|---|---|
| 0 | motorways and trunk roads | 103 | 6.2 MB | 61.6 KB |
| 1 | primary and secondary | 2,184 | 18.9 MB | 8.8 KB |
| 2 | everything else | 54,896 | 232 MB | 4.3 KB |

Compressed, the whole file is 77.7 MB (77.4 MB rebuilt with `g`), and the
line file beside it 46.4 MB (107 MB of JSON), of which a drive reads 34 to
246 KB. Of a
drive's 2.3 to 3.7 MB, nearly
all is the level-1 and level-2 cells around the two ends, so a drive parses
roughly 10 MB of JSON.

### Rail

The rail file is different:

- **A document is a group of stations** (same-named stations within 300 m),
  keyed by its group code. The page finds the codes through `/v1/jp-pois`.
- **Documents are in Hilbert order** of their points, and groups near each
  other share a payload block.
- **The payload** is `{c, n, p, e, w}`:
  - `c`: the group's code;
  - `n`: its name;
  - `p`: its point;
  - `e`: rides, as `[line, neighbour doc, metres, tenths of a minute]`;
  - `w`: walks to groups within 500 m, as `[neighbour doc, metres]`.
- **Neighbours are documents**, so following an edge needs no dictionary.
- **Minutes are estimates**: an average speed by kind of line, half a
  minute a stop, 8 minutes a change, and walks at 80 m a minute.

## All of Japan

### How much bigger

Road segments in Overture release 2026-11-18.0 (counted for this page with
DuckDB):

- **The count used**: the classes the drive prototype keeps, less parking
  aisles and driveways.
- **The area**: boxes covering Japan, without Korea or Russia.
- **The counts**:
  - Japan has 10.50 million segments.
  - 関東's box has 2.78 million, the 2.88 million in `segments.parquet`
    less parking aisles and driveways.
  - So Japan is 3.78 times 関東.
- **Motorways and trunk roads**: 323,000 against 66,000, or 4.9 times. The
  rest of Japan has fewer streets per main road.

### The files

The drive and walk files for all of Japan have been built (see
[pipeline/drive-route/README.md](../pipeline/drive-route/README.md#all-of-japan) and
[pipeline/walk-route/README.md](../pipeline/walk-route/README.md#all-of-japan)):

| | Built | Japan | How |
|---|---|---|---|
| Rail | 387 KB | 387 KB | already all of Japan |
| Drive | 77.7 MB, 3.07 M vertices, 3.97 M edges (関東), and its line file 46.4 MB | **built**: 313.4 MB, 10.64 M vertices, 13.83 M edges, 380,863 cells (without the lines and names) | estimated at about 290 MB, × 3.78 by segments; its line file about 160 MB (× 3.48 by edges) |
| Drive, hierarchy | 11.1 MB over level 0 (関東) | **built**: over level 0, 56.3 MB, and 52.3 MB off motorways; over levels 0 and 1, 193.1 MB and 188.7 MB | |
| Walk | 13.8 MB, 665,118 vertices (23 wards) | **built**: 319.2 MB, 14.79 M vertices, 20.11 M edges, 76,643 cells | estimated at 240 to 350 MB, as below |

The walking estimate, made before the file was built (it has 1.39 times
the driving graph's vertices, and 21.6 bytes a vertex):

- **In the 23 wards**, the walking graph has 1.44 times the vertices the
  driving graph has there: 665,118 against 461,559 (counted for this page).
- **Elsewhere**, the ratio should be lower, with fewer footways and station
  corridors.
- **So for all of Japan**, the walking graph is taken as 1.0 to 1.44 times
  the driving graph's 11.6 million vertices (estimated before it was built;
  it has 10.64 million). At the 23 wards' 20.8 bytes a vertex, that is 240
  to 350 MB.

Altogether, all of Japan is 0.74 to 1.01 GB: the drive file with two
hierarchies (422 MB over level 0, 695 MB over levels 0 and 1), and the
walk.
The drive's line file adds about 160 MB to that (estimated from 関東's,
not yet built).

### A search

Measured on the drive file for all of Japan:

- **Within a region**, a drive reads what it does on 関東's file, plus
  3 MB more at opening. That is the payload offsets, 8 bytes for each of
  380,863 cells, read whole. 東京駅 → 横浜駅 reads 6.0 MB against 3.3 MB.
- **A long drive** takes 6 to 23 rounds with a hierarchy, at any
  distance. Without one, rounds grow with the distance: 東京駅 → 博多駅
  took 114 rounds and 8.6 s at 50 ms a read, and 青森駅 → 鹿児島中央駅 214.
- **Over level 0 alone, the levels are further from the quickest drive.**
  Off motorways, 東京駅 → 博多駅 is 10.6% slower than kenro's quickest: it
  misses main roads in the middle, which the search uses only near the
  ends. A hierarchy over levels 0 and 1 brings the drives measured within
  0.82%, and reads 7.7 to 12.3 MB a drive against 5.5 to 8.7 MB over level
  0 alone (MB of 2^20 bytes). 3.1 MB of either is drive.mokuji's payload
  offsets, read whole at opening.
- **Overture's data needed two fixes** (see pipeline/drive-route/README.md): turn bans
  that leave a car no way on, and short minor pieces between main roads.
- **CPU time**: a drive took 0.10 to 0.41 s, estimated by taking the waits
  (rounds plus the opening read, at 50 ms each) out of the 50 ms runs. New
  timings could not be taken on the day of writing, because the machine was
  busy.

### Hosting, a month

Three ways to serve the files. The per-drive figures are 3.5 MB and 100 range
requests, from the drives within 関東. Long drives cost more: with a
hierarchy, 5.7 to 14.3 MB and 73 to 566 range requests (cli-ch.ts's counts)
across Japan. Walks and
trips cost less.

| | 100 k drives | 1 M drives | 10 M drives |
|---|---|---|---|
| A. The page reads R2 over a custom domain: worst case, no cache hits | $0 | $32 | $356 |
| B. The Worker searches, reading R2 in cached 64 KiB chunks | $5 (the plan) | $6 to $13 | $24 to $86 |
| C. S3 behind CloudFront, egress only | $0 | about $290 | $3,000 to $4,000 |

How each figure was worked out:

- **Storage is free at this size.** About 0.65 to 1.0 GB of files, or a few GB with
  past versions kept, is within R2's 10 GB a month free, and R2 charges
  nothing for egress.
- **A** is R2's Class B reads, $0.36 a million after 10 million free, with
  every read reaching R2. Reads Cloudflare's cache answers cost nothing.
  - Two things here are unconfirmed:
    - how well Cloudflare caches range requests on R2 objects;
    - its per-file size limit (512 MB on plans below Enterprise, as far as
      I know). The drive file, at 313.5 MB, is within it, and so would be
      its line file, estimated at 160 MB.
  - The phone downloads the 3.5 MB.
- **B** is one Worker request a drive: $0.30 a million after the 10 million
  in the $5 plan, and $0.02 a million CPU-milliseconds after 30 million.
  - The cost is almost all CPU time, at the 0.10 to 0.41 s above.
  - The Worker already reads R2 this way for place files (see
    [docs/internals.md](../docs/internals.md)).
  - The client receives only the answer.
  - Not counted: R2 reads for chunks no data center has cached yet, the
    3 to 5 ms of each cache lookup for some 50 chunks a drive, and the
    Worker's 128 MB of memory. 関東's drives parse about 10 MB of JSON, so
    long drives need checking.
- **C** is CloudFront's egress in Japan, $0.114/GB after 1 TB free, from a
  third-party article. It needs checking against AWS's pricing page.
  CloudFront's per-request fee is not counted, and at 100 requests a drive
  it would add a good deal.

### Building

For all of Japan:

- **Overture's roads**: 3 hours 13 minutes on this connection (21 minutes
  of CPU), 1.7 GB of parquet. 関東 had taken 3 minutes.
- **prepare.py**: 166 s, 8.3 GB at most, with DuckDB doing the joins.
- **build.ts**: 91 s, 5.7 GB at most, with typed arrays and mokuji 0.4.0
  (0.3 ran out of memory compressing 380,863 blocks at once).
- **ch.ts**: 39 to 48 s and 2.6 GB for a hierarchy over level 0; 105 to
  131 s and 6.8 GB over levels 0 and 1.
- **Walking**: the OSM extract would be all of Japan rather than 関東's
  527 MB, and prepare.py and build.ts would run over all of it. Their times
  have not been estimated.
- **Checking with kenro**: 21 to 24 s a pair over 13.8 million edges, and
  13 GB at most.
