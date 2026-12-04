// A long walk searched within a corridor along a drive (Walk.route, for a
// leg over LONG_WALK_KM).
//
// WalkGraph.route reads cells as its search front grows, a round each time
// it reaches one it has not read: a 40 km walk takes some 340 rounds, and
// each is a cache or R2 read in a Worker. Here a drive off motorways between
// the two points is found first, with the off-motorway hierarchy, and only
// its line is used: the walk file's cells within `buffer` metres of it, and
// the eight around each end, are read in one round (the ends' while the
// drive is searched), and the walk is searched within them alone. The walk
// file already refuses what a person may not walk (motorways,
// motorroad=yes, foot=no), so where the drive takes a bypass or an
// underpass the walk has to find the street beside it, within the corridor.
// The walk found is the shortest within the corridor, which may be longer
// than the shortest of all: one the drive does not go near is not seen.
//
// The drive's line is its vertices joined straight (no line file is read),
// mostly tens of metres apart. A road with no junction for kilometres is one
// long gap, and can wind away from it: the corridor is wider there, a
// quarter of the gap either side where that is more than `buffer`.
//
// Not found within the corridor, it is widened (each buffer of `buffers` in
// turn, reading only the cells not read yet), and then, with `fallback`, the
// walk is searched as WalkGraph.route searches it. The graph holds at most
// `maxCells` cells in all: a corridor that would read more is not read, and
// the fallback reads what is left. Points with no path near one of them are
// said once the ends' cells are read and the drive has ended (it is not
// left running).

import type { DriveResult, DriveSearchOptions, DriveStats } from "./drive.ts";
import { cellSize, lap, metres } from "./shared.ts";
import type { LonLat } from "./shared.ts";
import type { WalkGraph, WalkResult } from "./walk.ts";

const rad = Math.PI / 180;

/** The cells of a geohash precision within `buffer` metres of a line, as
 * the [lon, lat] of their centres. A cell is taken when its centre is within
 * buffer plus half its diagonal of a segment: a few more than lie within it.
 * A segment longer than four buffers takes a quarter of its length instead. */
export function cellsAlong(line: LonLat[], buffer: number, precision: number): LonLat[] {
  const size = cellSize(precision);
  const seen = new Set<number>();
  const out: LonLat[] = [];
  const cols = Math.round(360 / size.lon);
  for (let i = 0; i < line.length; i++) {
    const a = line[i], b = line[i + 1] ?? line[i];
    // Metres a degree here, on a plane around the segment.
    const mx = 111320 * Math.cos(a[1] * rad), my = 110574;
    const dx = (b[0] - a[0]) * mx, dy = (b[1] - a[1]) * my, len2 = dx * dx + dy * dy;
    const half = Math.hypot(size.lon * mx, size.lat * my) / 2;
    const reach = Math.max(buffer, Math.sqrt(len2) / 4) + half;
    const x0 = Math.floor((Math.min(a[0], b[0]) - reach / mx + 180) / size.lon), x1 = Math.floor((Math.max(a[0], b[0]) + reach / mx + 180) / size.lon);
    const y0 = Math.floor((Math.min(a[1], b[1]) - reach / my + 90) / size.lat), y1 = Math.floor((Math.max(a[1], b[1]) + reach / my + 90) / size.lat);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const id = y * cols + x;
        if (seen.has(id)) continue;
        const cx = (x + 0.5) * size.lon - 180, cy = (y + 0.5) * size.lat - 90;
        const px = (cx - a[0]) * mx, py = (cy - a[1]) * my;
        const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
        if (Math.hypot(px - t * dx, py - t * dy) > reach) continue;
        seen.add(id);
        out.push([cx, cy]);
      }
    }
  }
  return out;
}

/** What walkAlong needs of a drive: a DriveCH over the hierarchy for drives
 * off motorways (drive-ch2-local), as Drive's offMotorways. */
export interface CorridorDrive {
  motorways: boolean;
  rounds: number;
  readonly stats: DriveStats;
  route(from: LonLat, to: LonLat, options?: Omit<DriveSearchOptions, "prefetch">): Promise<DriveResult>;
}

export interface WalkAlongOptions {
  wheelchair?: boolean;
  lines?: boolean;
  /** Metres either side of the drive's line, tried in turn. */
  buffers?: number[];
  /** The most cells the walk's graph may hold, those it holds already (as
   * other legs') included. */
  maxCells?: number;
  /** Not found within the corridors (or no drive found): search as
   * WalkGraph.route does, within what is left of maxCells. */
  fallback?: boolean;
  maxKm?: number;
  /** DriveCH.route's radii (from each end, the metres within which the
   * drive takes main roads and streets that are not in the hierarchy),
   * tried in turn while the drive is not connected. 1 km reads about 2 MB of
   * the drive file, at half the CPU of the hierarchy's default 3 km or less;
   * DriveCH retries it with 30 km and 3 km. An end in the hills may be
   * further from a main road: 30 km and 9 km, what DriveCH retries 3 km
   * with, found every drive of widen.ts's that 1 km did not. */
  driveRadius?: number[][];
}

/** What walkAlong did, beside the walk's result. */
export interface WalkAlongResult extends WalkResult {
  /** The drive's rounds and reads, and whether it found one: what the drive
   * read while it was searched, any other search of it included. */
  drive: { found: boolean; reason?: string; rounds: number; requests: number; bytes: number; metres?: number };
  /** The buffer the walk was found within; 0 for the search without a
   * corridor, or none. */
  buffer?: number;
  /** For each corridor read: its buffer, its cells, and how many were read. */
  corridors: { buffer: number; docs: number; read: number }[];
}

/**
 * The shortest walk between two points within a corridor along a drive off
 * motorways between them (see the top of this file). The drive keeps to no
 * turn rule, as a person walking need not.
 */
export async function walkAlong(
  walk: WalkGraph,
  drive: CorridorDrive,
  from: LonLat,
  to: LonLat,
  { wheelchair = false, lines = true, buffers = [2000], maxCells = Infinity, fallback = false, maxKm = 100, driveRadius = [[Infinity, 1000, 1000], [Infinity, 30000, 9000]] }: WalkAlongOptions = {},
): Promise<WalkAlongResult> {
  if (drive.motorways) throw new Error("walkAlong needs the hierarchy for drives off motorways");
  if (!buffers.length || !driveRadius.length) throw new Error("walkAlong needs a buffer or more, and a drive radius or more");
  const credit = { attribution: walk.attribution, license: walk.license };
  const corridors: WalkAlongResult["corridors"] = [];
  const now = () => ({ rounds: walk.rounds, cellsRead: walk.cells.size, stats: { ...walk.stats }, ...credit });
  if (metres(from[0], from[1], to[0], to[1]) > maxKm * 1000) {
    return { found: false, reason: `too far: over ${maxKm} km in a straight line`, ...now(), drive: { found: false, rounds: 0, requests: 0, bytes: 0 }, corridors };
  }
  const t0 = performance.now();
  const before = { rounds: drive.rounds, ...drive.stats };
  // The ends' cells are read while the drive is searched.
  const ending = Promise.all([walk.block(from[0], from[1]), walk.block(to[0], to[1])]).then(async ([ba, bb]) => {
    await walk.load([...ba, ...bb]);
    lap(walk.phases, "ends", t0);
    return [ba, bb];
  });
  const driving = (async () => {
    let r: DriveResult | undefined;
    // Not connected (DriveCH's own retry included): an end in the hills,
    // kilometres of streets from a main road.
    for (const radius of driveRadius) {
      r = await drive.route(from, to, { motorways: false, detail: false, turns: false, radius });
      if (r.found || r.reason !== "not connected") break;
    }
    return r!;
  })();
  const settled = driving.then(
    (r) => {
      lap(walk.phases, "corridor", t0);
      return r;
    },
    (e: unknown) => {
      lap(walk.phases, "corridor", t0);
      throw e;
    },
  );
  settled.catch(() => {}); // awaited below, or only waited for
  const driven = () => {
    const after = drive.stats;
    return { rounds: drive.rounds - before.rounds, requests: after.requests - before.requests, bytes: after.bytes - before.bytes };
  };
  let ends: (number | null)[][];
  try {
    ends = await ending;
  } catch (e) {
    await settled.catch(() => {});
    throw e;
  }
  const [ba, bb] = ends;
  const bit = wheelchair ? 2 : 1;
  if (!walk.nearest(from[0], from[1], ba, bit) || !walk.nearest(to[0], to[1], bb, bit)) {
    // An island the paths do not reach, where the drive may snap to a road
    // across the water: said without the drive, which is waited for so that
    // nothing of this walk runs after it.
    const r = await settled.catch(() => null);
    return { found: false, reason: "no path near a point", ...now(), drive: { found: r?.found ?? false, ...driven() }, corridors };
  }
  const r = await settled;
  const said = { found: r.found, ...(r.found ? { metres: r.metres } : { reason: r.reason }), ...driven() };
  const searchFree = async (reason: string): Promise<WalkAlongResult> => {
    const left = maxCells - walk.cells.size;
    if (fallback && left > 0) {
      const w = await walk.route(from, to, { wheelchair, lines, maxKm, maxCells: left, prefetch: "ring" });
      return { ...w, drive: said, buffer: w.found ? 0 : undefined, corridors };
    }
    return { found: false, reason, ...now(), drive: said, corridors };
  };
  if (!r.found) return searchFree(`gave up: no drive between the points to walk along (${r.reason})`);
  // The drive's line from the points themselves: it starts and ends at the vertices they snapped to.
  const line: LonLat[] = [from, ...r.line!, to];
  const within = new Set<number>();
  for (const d of [...ba, ...bb]) if (d !== null) within.add(d);
  let tried = 0;
  for (const buffer of buffers) {
    const t1 = performance.now();
    const asked = walk.index.stats.requests;
    const docs = await walk.docsOf(cellsAlong(line, buffer, walk.precision));
    // The index's lookups, when they read: a round of their own.
    if (walk.index.stats.requests !== asked) walk.rounds++;
    const wider = new Set(within);
    for (const d of docs) if (d !== null) wider.add(d);
    const fresh = [...wider].filter((d) => !walk.cells.has(d));
    // Counted with the cells other legs are reading now, so that legs at once keep to maxCells together.
    const pending = [...(walk.pending?.keys() ?? [])].filter((d) => !wider.has(d)).length;
    lap(walk.phases, "corridor", t1);
    if (walk.cells.size + pending + fresh.length > maxCells) break;
    for (const d of wider) within.add(d);
    corridors.push({ buffer, docs: within.size, read: fresh.length });
    // One round: every cell of the corridor at once.
    await walk.load(fresh);
    const w = await walk.route(from, to, { wheelchair, lines, maxKm, maxCells: Infinity, prefetch: "none", within });
    if (w.found) return { ...w, drive: said, buffer, corridors };
    tried = buffer;
  }
  return searchFree(tried ? `gave up: no walk within ${tried} m of a drive between the points` : `gave up: a corridor along the drive would read over ${maxCells} cells`);
}
