# Trips on foot and by train (prototype)

A trip in Tokyo's 23 wards: a walk to a station, the trains, a walk from a
station, or a walk the whole way if that is quicker. It puts the walking
prototype ([proto/walk-route](../walk-route)) and the rail prototype
([proto/rail-route](../rail-route)) together, reading the walking cells over
range requests and the rail graph whole (387 KB, every station needed to
find those near a point). Not part of the API or the pipeline.

```sh
# with work/walk-route/walk.mokuji and work/rail-route/rail.mokuji built as their READMEs say,
# the walk file of walk-route 2: route.js refuses the 3 that build.ts writes now
node proto/trip-route/cli.ts work/walk-route/walk.mokuji work/rail-route/rail.mokuji --delay=50   # six trips
node proto/trip-route/serve.ts work/walk-route/walk.mokuji work/rail-route/rail.mokuji            # the page, http://localhost:8791/ (127.0.0.1 only)
```

## How a trip is found

1. The stations a trip may start at are the six closest within 1.5 km of
   the start, in a straight line, and the same for the destination.
2. The walks to all six are one Dijkstra on the walking graph from the start
   (`WalkGraph.walkAmong`), keeping those of 2.4 km or less (snapping
   included); the walks from the six near the destination are another, from
   the destination, since a walk is the same both ways. Each station is reached at the street-level vertex
   nearest its point, which is the middle of its platforms, not an entrance.
3. The rail search (`RailGraph.routeAmong`) starts at every station near the
   start at once, each its walk and 5 minutes (the gate and the wait) in,
   and ends when a station near the destination, with its walk and 2 minutes
   (the gate) added, is the quickest it can be: one A* towards the nearest
   of them, not one search per pair. A trip leaves the trains only after a
   ride, so a station near both ends is no "trip by train" without one.
4. Up to 6 km, the whole way on foot is searched too, and the quicker wins.

The three walking searches run at once on one reader, which reads a cell
once however many of them want it.

Walking is 80 m a minute; the trains are the rail prototype's estimate (an
average speed by kind of line, 8 minutes a change), with no timetable.

## What a trip reads

50 ms a read on the walking graph; the rail graph is in memory. Reads are
the payload reads of the three walking searches together, which overlap in
time:

| Trip | Quickest | Walking graph |
|---|---|---|
| 新宿駅西口 → 都庁 | on foot, 11 min (by train 15) | 2 reads, 572 KB |
| 東京大学 → 六本木ヒルズ | 丸ノ内線, 日比谷線: 51 min | 4 reads, 1.0 MB |
| 浅草寺 → 渋谷スクランブル交差点 | 銀座線: 51 min | 5 reads, 991 KB |
| 早稲田大学 → 東京タワー | 東西線, 三田線: 50 min | 2 reads, 766 KB |
| 戸越銀座 → 上野公園 | 池上線, 山手線, then 新幹線 品川 → 東京 → 上野: 53 min | 3 reads, 842 KB |
| 練馬区役所 → 葛西臨海公園 | 西武池袋線, 丸ノ内線, a walk at 東京, 京葉線: 85 min | 3 reads, 465 KB |

Each takes 110 to 210 ms with the delay. The walks to and from the stations
read the cells within about 2 km of each end; the trains read nothing.

## What it gets wrong

- A station is its platforms' middle, so the walks to it are to the nearest
  street there, not to an entrance, and a walk inside a large station is
  missed.
- Five minutes to board is a guess for the gate and the wait; with no
  timetable, a line with a train an hour is no slower to board than the
  山手線.
- What the rail prototype gets wrong, it gets wrong here: JR's lines change
  name where the trains run on, there are no rapid or express trains, and
  the 新幹線 is a train like any other at 200 km/h, so 戸越銀座 → 上野 takes
  it from 品川 to 上野, two stops, with no fare counted.
- Only the 23 wards have a walking graph.
