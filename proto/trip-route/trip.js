// A trip in Tokyo's 23 wards: a walk to a station, the trains, and a walk
// from a station, or a walk the whole way if that is quicker. Runs in Node
// and in the page.
//
// The stations a trip may start at are the `near` closest within `radius`
// metres of the point, straight; the walks to all of them are one search on
// the walking graph (walkAmong), and so are those from the stations near the
// destination. The rail search then starts at every station near the start,
// each its walk (and BOARD minutes, for the gate and the wait) in, and ends at
// the first station near the destination whose walk (and ALIGHT minutes)
// makes the trip quickest: one search, not one per pair.
//
// Each leg has `path`, its points for a map: the walks along the paths, the
// rides from station to station.

const WALK_PER_MIN = 80; // metres a minute
const BOARD = 5; // minutes: through the gate, onto the platform, waiting for a train
const ALIGHT = 2; // minutes: off the platform, through the gate

const rad = Math.PI / 180;
function metres([lon1, lat1], [lon2, lat2]) {
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

/**
 * @param {import("../walk-route/route.js").WalkGraph} walk
 * @param {import("../rail-route/route.js").RailGraph} rail
 * @param {{ doc: number, code: string, name: string, point: [number, number] }[]} stations  rail.stations()
 */
export async function trip(walk, rail, stations, from, to, { near = 6, radius = 1500, transfer = 8, wheelchair = false } = {}) {
  const closest = (p) => stations
    .map((s) => ({ s, m: metres(p, s.point) }))
    .filter((x) => x.m <= radius)
    .sort((a, b) => a.m - b.m)
    .slice(0, near)
    .map((x) => x.s);
  const starts = closest(from);
  const ends = closest(to);
  const maxMetres = radius * 1.6;

  const [toStations, fromStations, direct] = await Promise.all([
    walk.walkAmong(from, starts.map((s) => s.point), { wheelchair, maxMetres }),
    walk.walkAmong(to, ends.map((s) => s.point), { wheelchair, maxMetres }),
    // The whole way on foot, up to 6 km of straight line.
    metres(from, to) <= 6000 ? walk.route(from, to, { wheelchair, prefetch: "ring" }) : null,
  ]);

  const options = [];
  if (direct?.found) {
    // Snapping included, as the walks to and from stations include it.
    const total = direct.metres + direct.snapped[0] + direct.snapped[1];
    options.push({ kind: "walk", minutes: total / WALK_PER_MIN, legs: [{ walk: true, metres: Math.round(total), path: direct.line }] });
  }
  const sources = starts.flatMap((s, i) => (toStations[i] ? [{ doc: s.doc, minutes: toStations[i].metres / WALK_PER_MIN + BOARD }] : []));
  const targets = ends.flatMap((s, i) => (fromStations[i] ? [{ doc: s.doc, minutes: fromStations[i].metres / WALK_PER_MIN + ALIGHT }] : []));
  let ride = null;
  if (sources.length && targets.length) {
    ride = await rail.routeAmong(sources, targets, { transfer });
    if (ride.found && ride.legs.some((l) => !l.walk)) {
      const i = starts.findIndex((s) => s.code === ride.boardAt.code && toStations[starts.indexOf(s)]);
      const j = ends.findIndex((s) => s.code === ride.leaveAt.code && fromStations[ends.indexOf(s)]);
      const access = toStations[i], egress = fromStations[j];
      options.push({
        kind: "rail",
        minutes: ride.minutesExact,
        transfers: ride.transfers,
        legs: [
          { walk: true, metres: access.metres, path: access.line, to: ride.boardAt.name },
          // A change between stations on foot is a straight line between them, as the rail graph has it.
          ...ride.legs.map((l) => (l.walk ? { walk: true, between: true, metres: l.metres, path: l.stations.map((s) => s.point), to: l.stations[l.stations.length - 1].name } : { ...l, path: l.stations.map((s) => s.point) })),
          // fromStations walked from the destination to the station: turned round.
          { walk: true, metres: egress.metres, path: [...egress.line].reverse(), from: ride.leaveAt.name },
        ],
      });
    }
  }
  options.sort((a, b) => a.minutes - b.minutes);
  return {
    found: options.length > 0,
    best: options[0] ?? null,
    options,
    stationsNear: { from: starts.map((s, i) => ({ name: s.name, metres: toStations[i]?.metres ?? null })), to: ends.map((s, i) => ({ name: s.name, metres: fromStations[i]?.metres ?? null })) },
    reads: { walk: { ...walk.stats, rounds: walk.rounds, cells: walk.cells.size }, rail: { ...rail.stats } },
  };
}
