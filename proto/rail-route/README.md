# Rail routes (prototype)

Station-to-station routes over Japan's railways, from 国土数値情報 鉄道データ
(N02) alone, written as a mokuji file and searched in the page. Stations are
found with the live `/v1/jp-pois`: a station of N02 there has `source`
`jp-ksj-n02:<group code>`, and the group code is the file's key. Not part of
the API or the pipeline.

```sh
node proto/rail-route/build.ts work/jp-ksj-n02/N02-25_GML.zip work/rail-route/rail.mokuji
node proto/rail-route/cli.ts work/rail-route/rail.mokuji --samples   # eleven pairs, names looked up in /v1/jp-pois
node proto/rail-route/serve.ts work/rail-route/rail.mokuji           # the page, on http://localhost:8788/ (127.0.0.1 only)
```

`work/jp-ksj-n02/N02-25_GML.zip` is what `sources/jp-ksj-n02/fetch.py`
downloads. The graph has to be built from the same N02 edition as the
`jp-pois` being asked, since group codes are renumbered every edition.

## The graph

- **Stations** are N02's groups (グループコード, same-named stations within
  300 m), 9,046 of them, at the mean of their platforms' midpoints, as
  `sources/jp-ksj-n02/normalize.py` places them.
- **Lines** are an operator's route name (運営会社 and 路線名), 597 of them.
- **Rides.** N02 draws every station as one of its line's track sections,
  so a line is a graph of section ends, and two stations are neighbours on a
  line when its track joins them without passing a third (19,300 edges).
- **Walks** join groups within 500 m (2,600 edges): 新宿 and 西武新宿 are
  two groups.
- **Minutes** are a guess, with no timetable: an average speed by kind of
  line (新幹線 200 km/h, 在来線 50, subways 33, trams 15, cable cars 10,
  monorails and AGT 30, 札幌市's rubber-tyred subway 33) and half a minute a stop. A change of line costs 8
  minutes (30 when fewer changes are wanted), a walk 80 m a minute over 1.25
  times the straight line, plus the change.

The file (387 KB) has a document per group in Hilbert order of its point,
keyed by its code, with a JSON payload: its code, name and point, `e` as
`[line, neighbour doc, metres, tenths of a minute]` and `w` as
`[neighbour doc, metres]`. Neighbours are documents, so following an edge
reads a payload block without the dictionary. `attrs.lines` lists the lines
as `[operator, name, km/h]`. `route.js` runs A* over (group, line) states
with a straight-line bound at 320 km/h (a lower bound because every ride also costs half a minute and every walk the change, while a group's point can be off its platforms), reading payload blocks as it needs
them, all of a node's neighbours' blocks in one round.

## Reading it over range requests does not pay

With every response of the graph file held 50 ms (`serve.ts --delay=50`):

| Route | Range requests | Whole file, one request |
|---|---|---|
| 新宿 → 東京 | 552 ms, 10 requests, 304 KB | 71 ms |
| 渋谷 → 浅草 | 857 ms, 16 requests, 319 KB | 79 ms |
| 東京 → 博多 | 5,175 ms, 104 requests, 529 KB | 213 ms |

Opening the file reads its first 256 KiB, two thirds of it, and A* then
needs a round per state it expands whose neighbours are not read yet. At
this size the file is fetched whole and searched as a Blob, which is the
page's default. Range requests start to pay for a graph much larger than
what one route touches, such as roads, and then only with precomputation
(contraction hierarchies, transfer patterns) that bounds the rounds.

## What it gets wrong

- No timetables, rapid or limited express services, or through running:
  札幌 → 函館 is 6 hours at a local's speed, and 梅田 → 三宮 goes by
  新幹線, since 阪急 and 阪神 are at 50 km/h.
- A change of route name is a change of train: JR's lines meet at junctions
  where trains run on (東北線 into 高崎線 at 大宮), and 東海道線 is two lines
  at 熱海, JR East's and JR Central's.
- Walks are straight lines between group points, and stations more than 500 m
  apart under different names (a long underground passage) are not joined.
- The map draws straight lines between stations, not the track.

## What it would take

Rail was left out of the first release of routes (TOWARD-RELEASE.md) for
the first of these. Each is a step of its own:

- **Timetables.** The minutes above stand in for them, and no amount of
  tuning the speeds makes up for rapid and limited express services, a
  train an hour against the 山手線, or through running. Which operators
  publish theirs openly (as GTFS, or through 公共交通オープンデータセンター,
  ODPT), under what terms, and which do not, is not yet surveyed.
- **A search over the timetables,** such as RAPTOR, from a departure time.
  This prototype's A* over a graph without times would not carry over.
- **Lines as the trains run,** not as N02 names them, so that a change of
  route name where the trains run on (大宮, 熱海) is not a change of train.
- **Station entrances,** for the walks to and from a station
  ([trip-route](../trip-route)).
