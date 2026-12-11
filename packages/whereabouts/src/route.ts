// Walking and driving routes over Re:Earth Whereabouts' routing files, read
// over HTTP range requests or from files on disk, in a browser, a worker or
// Node: only the cells a search reaches are read.
//
//   import { openDrive, openWalk } from "@reearth/whereabouts/route";
//   const drive = await openDrive(`${base}/drive.mokuji`, { hierarchies: [`${base}/drive-ch2.mokuji`, `${base}/drive-ch2-local.mokuji`] });
//   const r = await drive.route([[139.7671, 35.6812], [139.6223, 35.4658]]);
//   // r.seconds, r.metres, r.geometry, r.instructions, r.attribution …
//   const walk = await openWalk(`${base}/walk.mokuji`);
//   await walk.route([[139.6989, 35.6915], [139.6917, 35.6896]]);
//
// The files are built by pipeline/drive-route and pipeline/walk-route, and
// follow mokuji's routing profiles (graph-cells with the turn rules,
// graph-ch, graph-lines): every search is mokuji/routing's, over the levels
// (drive.ts, walk.ts) or through a hierarchy (drive-ch.ts), with this
// package's own rules where it has them. What is new here is a route through points
// on the way (a leg between each two, searched at once), one shape of result
// for both, and turn-by-turn instructions (instructions.ts).
//
// Every result carries the files' credit and license (ODbL): a route shown or
// returned is a Produced Work of the database, and has to say so where its
// users see it (see the package's README).

import type { MokujiIndex, OpenOptions } from "mokuji";
import { DriveCH } from "./route/drive-ch.ts";
import type { CHCore } from "./route/drive-ch.ts";
import { DriveGraph } from "./route/drive.ts";
import type { DriveResult, Junction, RoadRoute } from "./route/drive.ts";
import { instructions } from "./route/instructions.ts";
import type { Instruction, InstructionStep } from "./route/instructions.ts";
import { lap, metres, phasesSince } from "./route/shared.ts";
import type { FileSource, LonLat, Phases, ReadStats } from "./route/shared.ts";
import { STEPS, WalkGraph } from "./route/walk.ts";
import type { WalkResult } from "./route/walk.ts";
import { walkAlong } from "./route/walk-corridor.ts";
import type { CorridorDrive } from "./route/walk-corridor.ts";

export { DriveGraph, DriveCH, WalkGraph, instructions, walkAlong };
export { directionOf, turnAngle, TURN_DEGREES } from "./route/instructions.ts";
export { OFF_MOTORWAYS } from "./route/drive.ts";
export type { Direction, Instruction, InstructionStep, InstructionType } from "./route/instructions.ts";
export type {
  DriveDetail, DriveGraphOpenOptions, DriveResult, DriveRoad, DriveSearchOptions, DriveStats, DriveStep, Junction, JunctionKind, OffMotorways, RoadRoute,
} from "./route/drive.ts";
export type { CHCore } from "./route/drive-ch.ts";
export type { WalkEdge, WalkGraphOpenOptions, WalkResult, WalkSearchOptions } from "./route/walk.ts";
export type { CorridorDrive, WalkAlongOptions, WalkAlongResult } from "./route/walk-corridor.ts";
export type { FileSource, LonLat, Phases, ReadStats } from "./route/shared.ts";

/** A piece of a route: an edge driven or walked, with its road or way. */
export interface RouteStep extends InstructionStep {
  /** The span of the route's `geometry` it covers, by index. */
  line: [number, number];
  metres: number;
  /** The road's or way's name. */
  name: string | null;
  /** Its route numbers: a drive's, from Overture (国道1号 is network
   * `JP:national`, ref `1`); a walk's way's OSM `ref`, as a route with only
   * a ref. */
  routes: RoadRoute[];
  /** Walks: the edge is steps. */
  stairs?: boolean;
}

/** Steps run together where the name and route numbers stay the same. */
export interface RouteRoad {
  name: string | null;
  routes: RoadRoute[];
  metres: number;
  line: [number, number];
}

/** The route between two of the points asked for. */
export interface RouteLeg {
  from: LonLat;
  to: LonLat;
  /** The time: a drive's by the file's speeds (no traffic, lights or
   * tolls), a walk's at WALK_METRES_PER_MINUTE. */
  seconds: number;
  metres: number;
  /** The span of the route's `geometry` it covers, by index. */
  line: [number, number];
  /** Metres from each point asked for to the vertex it was snapped to. */
  snapped: [number, number];
}

/** What a route read, as mokuji counts it, and in how many rounds of reads
 * after opening the files. Legs searched at once each count their rounds. */
export interface RouteStats extends ReadStats {
  rounds: number;
  /** Milliseconds by phase: `ends` (the cells around the points),
   * `search` (a hierarchy's shortcuts unpacked too), `detail` (the line file), `join` (the legs into
   * one route, with its `instructions`), and within them `io` (waiting
   * for the cells' reads: not the index lookups or the line file's) and
   * `parse` (reading the cells' JSON), a drive's only: a walk's cells are
   * read by mokuji/routing, which these do not time; each the sum over the
   * legs. See
   * Phases for what they measure in a Cloudflare Worker. Optional for a
   * RouteStats made elsewhere; a route searched here always has it. */
  phases?: Phases;
}

/** A route found. */
export interface Route {
  found: true;
  mode: "drive" | "walk";
  /** The time: a drive's by the file's speeds, a walk's at
   * WALK_METRES_PER_MINUTE. */
  seconds: number;
  metres: number;
  /** The line, [lon, lat] a point: along the roads with `detail`, else the
   * vertices joined straight. */
  geometry: LonLat[];
  legs: RouteLeg[];
  steps: RouteStep[];
  roads: RouteRoad[];
  /** Drives: the named junctions passed (none without `detail`). */
  junctions: Junction[];
  instructions: Instruction[];
  /** Whether the line follows the roads and names them: the line file was
   * read. Without it, steps are the vertices joined straight, nameless. */
  detail: boolean;
  /** The credit and license of the files, to be shown with the route. */
  attribution: string | null;
  license: string | null;
  stats: RouteStats;
}

/** Why no route was found:
 * - `too-far`: a walk's points are over `maxKm` apart in a straight line;
 *   nothing was read;
 * - `no-road-near`: no road (or path) a car (or a walk) may start at near a
 *   point, as on an island the network does not reach;
 * - `not-connected`: the roads do not join the points, as off motorways
 *   where every bridge is a motorway;
 * - `gave-up`: the search read as many cells as it may, or a walk's long
 *   leg found no walk near a drive between its points (or no drive). */
export type NoRouteReason = "too-far" | "no-road-near" | "not-connected" | "gave-up";

/** No route: why, and for which leg. */
export interface NoRoute {
  found: false;
  mode: "drive" | "walk";
  reason: NoRouteReason;
  /** The search's own words. */
  message: string;
  /** The leg (from points[leg] to points[leg + 1]) that has no route. */
  leg: number;
  attribution: string | null;
  license: string | null;
  stats: RouteStats;
}

function reasonOf(message: string): NoRouteReason {
  if (message.startsWith("too far")) return "too-far";
  if (message.startsWith("gave up")) return "gave-up";
  if (message.startsWith("no road") || message.startsWith("no path")) return "no-road-near";
  return "not-connected";
}

/** The points as [lon, lat] alone (a GeoJSON position may have a third
 * number, the height), or an error for what is not a point. */
function checkPoints(points: LonLat[]): LonLat[] {
  if (!Array.isArray(points) || points.length < 2) throw new Error("a route needs two points or more, each [lon, lat]");
  return points.map((p) => {
    if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) {
      throw new Error(`not a point [lon, lat]: ${JSON.stringify(p)}`);
    }
    return [p[0], p[1]];
  });
}

/** Steps from a line alone: one a pair of points, without a road. */
function stepsOfLine(line: LonLat[], base: number): RouteStep[] {
  const steps: RouteStep[] = [];
  for (let i = 1; i < line.length; i++) steps.push({ line: [base + i - 1, base + i], metres: metres(...line[i - 1], ...line[i]), name: null, routes: [] });
  return steps;
}

/** A leg's line and steps, from a search's result, to be joined into a route. */
interface LegPart {
  geometry: LonLat[];
  /** Steps with indices into the leg's own `geometry`. */
  steps: RouteStep[];
  junctions: Junction[];
  detail: boolean;
  seconds: number;
  metres: number;
  snapped: [number, number];
}

/** Legs joined into one route: one geometry, the steps and junctions moved
 * to their places in it, the roads run together within each leg. */
function join(
  mode: "drive" | "walk",
  points: LonLat[],
  parts: LegPart[],
  credit: { attribution: string | null; license: string | null },
  stats: RouteStats,
): Route {
  const t0 = performance.now();
  const geometry: LonLat[] = [];
  const legs: RouteLeg[] = [];
  const steps: RouteStep[] = [];
  const legSteps: RouteStep[][] = [];
  const roads: RouteRoad[] = [];
  const junctions: Junction[] = [];
  parts.forEach((part, i) => {
    // A leg starts where the one before ended, at the same vertex.
    const last = geometry[geometry.length - 1];
    const shared = last && part.geometry.length && last[0] === part.geometry[0][0] && last[1] === part.geometry[0][1];
    const base = shared ? geometry.length - 1 : geometry.length;
    geometry.push(...(shared ? part.geometry.slice(1) : part.geometry));
    const moved = part.steps.map((s): RouteStep => ({ ...s, line: [s.line[0] + base, s.line[1] + base] }));
    steps.push(...moved);
    legSteps.push(moved);
    for (const j of part.junctions) {
      // A junction at a point on the way ends one leg and starts the next: once.
      const prev = junctions[junctions.length - 1];
      if (!(prev && prev.at === j.at + base && prev.name === j.name)) junctions.push({ ...j, at: j.at + base });
    }
    for (const s of moved) {
      const run = roads[roads.length - 1];
      const same = run && run.line[1] === s.line[0] && moved[0] !== s && run.name === s.name && JSON.stringify(run.routes) === JSON.stringify(s.routes);
      if (same) {
        run.metres += s.metres;
        run.line[1] = s.line[1];
      } else roads.push({ name: s.name, routes: s.routes, metres: s.metres, line: [...s.line] });
    }
    legs.push({
      from: points[i],
      to: points[i + 1],
      seconds: part.seconds,
      metres: part.metres,
      line: [base, geometry.length - 1],
      snapped: part.snapped,
    });
  });
  for (const r of roads) r.metres = Math.round(r.metres * 10) / 10;
  const seconds = legs.reduce((t, l) => t + l.seconds, 0);
  const t1 = performance.now();
  const told = instructions(geometry, legSteps, junctions);
  stats.phases ??= {};
  lap(stats.phases, "instructions", t1);
  lap(stats.phases, "join", t0);
  return {
    found: true,
    mode,
    seconds,
    metres: legs.reduce((t, l) => t + l.metres, 0),
    geometry,
    legs,
    steps,
    roads,
    junctions,
    instructions: told,
    detail: parts.every((p) => p.detail),
    ...credit,
    stats,
  };
}

/** Options to open a drive file. */
export interface OpenDriveOptions extends OpenOptions {
  /** The line file (drive-lines.mokuji), read only for a route that wants
   * its `detail`. By default, for a URL ending in .mokuji, the same with
   * "-lines" before ".mokuji", and none there (404) is no detail; a Blob or
   * Source has to be given its line file. null reads none. */
  lines?: FileSource | null;
  /** Contraction hierarchies built against this drive file (drive-ch,
   * drive-ch2, and their off-motorway twins drive-ch-local,
   * drive-ch2-local): at most one for drives on motorways and one for drives
   * off them. A drive without the hierarchy of its kind searches the drive
   * file's levels alone, which reads far more on a long drive. */
  hierarchies?: FileSource[];
}

/** How a drive is searched. */
export interface DriveOptions {
  /** false: keep off motorways (and their links), and off toll roads and
   * 自動車専用道路 where an ordinary road is not much slower (OFF_MOTORWAYS).
   * Default true. */
  motorways?: boolean;
  /** false: read nothing of the line file; the route is its vertices joined
   * straight, without road names, junctions or names in its instructions.
   * Default true. */
  detail?: boolean;
  /** false: search the drive file's levels even where a hierarchy was given. */
  hierarchy?: boolean;
}

/** A drive file, with its line file and hierarchies, opened. Its readers
 * keep every cell they read, so later routes near earlier ones read less. */
export class Drive {
  graph: DriveGraph;
  /** The hierarchy for drives on motorways, and the one for drives off them. */
  onMotorways: DriveCH | null = null;
  offMotorways: DriveCH | null = null;

  /** `graph` searches the levels; each hierarchy has a DriveGraph of its own
   * over the same file, so that what one kind of search has read does not
   * change what another finds, as each prototype read alone. */
  constructor(graph: DriveGraph, hierarchies: DriveCH[] = []) {
    this.graph = graph;
    for (const h of hierarchies) {
      if (h.graph.index !== graph.index) throw new Error("a hierarchy opened over another drive file");
      if (h.motorways ? this.onMotorways : this.offMotorways) throw new Error(`two hierarchies for drives ${h.motorways ? "on" : "off"} motorways`);
      if (h.motorways) this.onMotorways = h;
      else this.offMotorways = h;
    }
  }

  get attribution(): string | null {
    return this.graph.attribution;
  }
  get license(): string | null {
    return this.graph.license;
  }

  /** The quickest drive through `points` ([lon, lat], two or more), in that
   * order: a leg between each two, searched at once. A car may turn round at
   * a point on the way, as each leg starts afresh. Legs share the reader,
   * and with it the cells each may read before it gives up. */
  async route(given: LonLat[], { motorways = true, detail = true, hierarchy = true }: DriveOptions = {}): Promise<Route | NoRoute> {
    const points = checkPoints(given);
    const ch = hierarchy ? (motorways ? this.onMotorways : this.offMotorways) : null;
    const reader = ch ?? this.graph;
    const before = { rounds: reader.rounds, ...reader.stats, phases: { ...reader.phases } };
    const legs = points.slice(1).map((to, i) => [points[i], to] as const);
    const results = await Promise.all(legs.map(([a, b]) => (ch ? ch.route(a, b, { motorways, detail }) : this.graph.route(a, b, { motorways, detail }))));
    const after = reader.stats;
    const stats = {
      rounds: reader.rounds - before.rounds,
      requests: after.requests - before.requests,
      bytes: after.bytes - before.bytes,
      phases: phasesSince(reader.phases, before.phases),
    };
    const credit = { attribution: this.attribution, license: this.license };
    const missed = results.findIndex((r) => !r.found);
    if (missed >= 0) {
      const message = results[missed].reason ?? "not connected";
      return { found: false, mode: "drive", reason: reasonOf(message), message, leg: missed, ...credit, stats };
    }
    return join("drive", points, results.map(driveLeg), credit, stats);
  }
}

function driveLeg(r: DriveResult): LegPart {
  const snapped = r.snapped ?? [0, 0];
  // A path of no edge (both points at one vertex) has no pieces to read: its line is its point.
  if (r.geometry?.length && r.steps) {
    return {
      geometry: r.geometry,
      steps: r.steps.map((s) => ({ line: s.line, metres: s.dm / 10, name: s.name, routes: s.routes })),
      junctions: r.junctions ?? [],
      detail: true,
      seconds: r.seconds!,
      metres: r.metres!,
      snapped,
    };
  }
  const line = r.line ?? [];
  return { geometry: line, steps: stepsOfLine(line, 0), junctions: [], detail: false, seconds: r.seconds!, metres: r.metres!, snapped };
}

/** Opens a drive file (drive.mokuji), and the hierarchies given, from a URL,
 * a Blob or a mokuji Source. The line file is opened on the first route that
 * wants its detail. */
export async function openDrive(source: FileSource, { lines, hierarchies = [], ...options }: OpenDriveOptions = {}): Promise<Drive> {
  const [graph, ...files] = await Promise.all([DriveGraph.open(source, { lines, ...options }), ...hierarchies.map((h) => DriveCH.openFile(h, options))]);
  return new Drive(graph, files.map((ch) => new DriveCH(new DriveGraph(graph.index, graph.linesSource), ch)));
}

/** A drive file, its line file and its hierarchies, opened already: the
 * drive file by MokujiIndex.open with `residentDictionary`, a hierarchy by
 * DriveCH.openFile, the line file by MokujiIndex.open; and the cores of
 * hierarchies among them read already (DriveCH.readCore). */
export interface OpenedDrive {
  drive: MokujiIndex;
  lines?: MokujiIndex | null;
  hierarchies?: MokujiIndex[];
  cores?: CHCore[];
}

/** A Drive over files opened already, which has read nothing yet: a server
 * keeps the files open for every request and searches each with a Drive of
 * its own, so that the cells one drive reads are freed when it ends, and
 * requests at once share no search. A hierarchy whose core is given does not
 * read it again: the core is the same for every search, and nothing changes
 * it. The line file and the hierarchies are checked as openDrive checks them. */
export function driveOver({ drive, lines = null, hierarchies = [], cores = [] }: OpenedDrive): Drive {
  const graph = new DriveGraph(drive, { source: lines });
  return new Drive(
    graph,
    hierarchies.map((file) => new DriveCH(new DriveGraph(drive, { source: lines }), file, cores.find((c) => c.file === file) ?? null)),
  );
}

/** A walk's pace: 80 m a minute (4.8 km/h), the pace Japan's rules for
 * property listings use for 徒歩○分. */
export const WALK_METRES_PER_MINUTE = 80;
/** The longest walk offered, in a straight line (20 in TOWARD-RELEASE,
 * Decided 6; 40 searched as other walks, then 100 along a drive). */
export const MAX_WALK_KM = 100;
/** A walk with a leg longer than this in a straight line is long: the leg
 * is searched within a corridor along a drive (walk-corridor.ts) where the
 * Walk has the drive's hierarchy, and the walk may read 1,200 cells rather
 * than 400. */
export const LONG_WALK_KM = 20;
/** A long leg up to this long, in a straight line, not found within its
 * corridor, is searched as other legs are, within the walk's 1,200 cells:
 * over Japan's files a 39 km leg read 866 of them. A longer one is not: it
 * would give up having read them all. */
export const FALLBACK_WALK_KM = 40;
/** Metres either side of a drive's line, the corridor a long leg is searched
 * within; then once wider, where that fits in the walk's 1,200 cells. Over
 * Japan's files 2 km found every walk tried (46, of 24 to 98 km), from
 * 東京駅 within 1% of the shortest but one (橋本, 6% longer). */
export const CORRIDOR_BUFFERS = [2000, 4000];

/** Whether a walk through `points` has a leg over LONG_WALK_KM, and none
 * over MAX_WALK_KM (a walk refused as too far reads nothing). */
export function longWalk(points: LonLat[], overKm = LONG_WALK_KM): boolean {
  let long = false;
  for (let i = 1; i < points.length; i++) {
    const m = metres(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
    if (m > MAX_WALK_KM * 1000) return false;
    if (m > overKm * 1000) long = true;
  }
  return long;
}

/** Options to open a walk file. */
export interface OpenWalkOptions extends OpenOptions {
  /** The line file (walk-lines.mokuji), as OpenDriveOptions' `lines`. */
  lines?: FileSource | null;
  /** A drive opened with its hierarchy for drives off motorways
   * (drive-ch2-local): legs over LONG_WALK_KM are searched along its drives. */
  drive?: Drive | null;
}

/** How a walk is searched. */
export interface WalkOptions {
  /** Keep to what a wheelchair can take: no steps without a ramp, nothing
   * tagged wheelchair=no. */
  wheelchair?: boolean;
  /** false: read nothing of the line file, as DriveOptions' `detail`. */
  detail?: boolean;
  /** A leg whose points are further apart than this in a straight line is
   * refused before anything is read. Default and most 100 (km), the longest
   * walk offered: a larger value is taken as 100. */
  maxKm?: number;
}

/** How a Walk searches its long legs: along a drive with `drive`, the
 * hierarchy for drives off motorways (Drive's offMotorways, over a drive
 * file of the same area), or what makes one for each long leg (a server's
 * driveOver, so that what one leg's drive read is freed before the next).
 * Without it a long leg is searched as other legs are. `overKm` and `fallbackKm` are LONG_WALK_KM's and FALLBACK_WALK_KM's
 * stand-ins, for files smaller than those distances (tests). */
export interface WalkCorridor {
  drive?: CorridorDrive | (() => CorridorDrive) | null;
  overKm?: number;
  fallbackKm?: number;
}

/** A walk file, with its line file, opened. */
export class Walk {
  graph: WalkGraph;
  corridor: Required<WalkCorridor>;

  constructor(graph: WalkGraph, { drive = null, overKm = LONG_WALK_KM, fallbackKm = FALLBACK_WALK_KM }: WalkCorridor = {}) {
    if (drive && typeof drive !== "function" && drive.motorways) throw new Error("a walk's corridor needs the hierarchy for drives off motorways");
    this.graph = graph;
    this.corridor = { drive, overKm, fallbackKm };
  }

  get attribution(): string | null {
    return this.graph.attribution;
  }
  get license(): string | null {
    return this.graph.license;
  }

  /** The shortest walk through `points` ([lon, lat], two or more), in that
   * order: a leg between each two, searched at once. Steps cost half their
   * length again. Each search reads the eight cells around one it needs
   * as well (the prototype page's `prefetch: "ring"`): more bytes, fewer
   * rounds. A leg over LONG_WALK_KM is searched within a corridor along a
   * drive, where the Walk has one (WalkCorridor, walk-corridor.ts), after
   * the other legs and one at a time; `stats` then counts the drive's
   * rounds and reads too. */
  async route(given: LonLat[], { wheelchair = false, detail = true, maxKm: asked = MAX_WALK_KM }: WalkOptions = {}): Promise<Route | NoRoute> {
    const points = checkPoints(given);
    const maxKm = Math.min(asked, MAX_WALK_KM);
    const g = this.graph;
    const { drive, overKm, fallbackKm } = this.corridor;
    const before = { rounds: g.rounds, ...g.stats, phases: { ...g.phases } };
    // What the drives read, leg by leg (walkAlong's `drive`).
    const driven = { rounds: 0, requests: 0, bytes: 0 };
    const statsNow = (): RouteStats => {
      const after = g.stats;
      const stats = { rounds: g.rounds - before.rounds, requests: after.requests - before.requests, bytes: after.bytes - before.bytes, phases: phasesSince(g.phases, before.phases) };
      stats.rounds += driven.rounds;
      stats.requests += driven.requests;
      stats.bytes += driven.bytes;
      return stats;
    };
    const credit = { attribution: this.attribution, license: this.license };
    // Every leg is measured before any is searched: nothing is read for a walk too long.
    const km = points.slice(1).map((p, i) => metres(points[i][0], points[i][1], p[0], p[1]) / 1000);
    const tooFar = km.findIndex((k) => k > maxKm);
    if (tooFar >= 0) {
      const message = `too far: over ${maxKm} km in a straight line`;
      return { found: false, mode: "walk", reason: "too-far", message, leg: tooFar, ...credit, stats: statsNow() };
    }
    const legs = points.slice(1).map((to, i) => [points[i], to] as const);
    // The legs share the cells read, and each counts them all against maxCells.
    const maxCells = longWalk(points, overKm) ? 1200 : 400;
    const along = (i: number) => drive !== null && km[i] > overKm;
    const results: WalkResult[] = new Array(legs.length);
    // The other legs at once, each waited for before anything is said, so
    // that none runs on after the walk has failed.
    const settled = await Promise.allSettled(
      legs.map(async ([a, b], i) => {
        if (!along(i)) results[i] = await g.route(a, b, { wheelchair, maxKm, maxCells, prefetch: "ring", lines: detail });
      }),
    );
    const failed = settled.find((s) => s.status === "rejected");
    if (failed) throw failed.reason;
    // Then the legs along a drive, one at a time and in order: they share
    // maxCells, so which of them a walk has room for does not depend on
    // which drive ends first, and one drive's search runs at a time. The
    // walk's credit is the walk file's alone, as nothing of the drive file
    // is in it: the drive only says which cells to read.
    for (const [i, [a, b]] of legs.entries()) {
      if (!along(i)) continue;
      const r = await walkAlong(g, typeof drive === "function" ? drive() : drive!, a, b, { wheelchair, lines: detail, maxKm, maxCells, buffers: CORRIDOR_BUFFERS, fallback: km[i] <= fallbackKm });
      driven.rounds += r.drive.rounds;
      driven.requests += r.drive.requests;
      driven.bytes += r.drive.bytes;
      results[i] = r;
    }
    // The line along the ways, if there is a line file (a failure to open it
    // has been reported by a leg with edges; with none, there was no line to read).
    const detailed = detail && (await g.openLines().catch(() => null)) !== null;
    const stats = statsNow();
    const missed = results.findIndex((r) => !r.found);
    if (missed >= 0) {
      const message = results[missed].reason ?? "not connected";
      return { found: false, mode: "walk", reason: reasonOf(message), message, leg: missed, ...credit, stats };
    }
    return join("walk", points, results.map((r) => walkLeg(r, detailed)), credit, stats);
  }
}

function walkLeg(r: WalkResult, detail: boolean): LegPart {
  const line = r.line ?? [];
  const snapped = r.snapped ?? [0, 0];
  const seconds = Math.round((r.metres! / WALK_METRES_PER_MINUTE) * 60);
  // Without a line file, follow() still gives the edges, nameless and straight.
  if (r.edges) {
    const edges = r.edges;
    const steps = edges.map((e, i): RouteStep => ({
      line: [e.at, i + 1 < edges.length ? edges[i + 1].at : line.length - 1],
      metres: e.metres,
      name: e.name,
      routes: e.ref ? [{ name: null, network: null, ref: e.ref }] : [],
      ...(e.flags & STEPS ? { stairs: true } : {}),
    }));
    return { geometry: line, steps, junctions: [], detail, seconds, metres: r.metres!, snapped };
  }
  return { geometry: line, steps: stepsOfLine(line, 0), junctions: [], detail: false, seconds, metres: r.metres!, snapped };
}

/** A Walk over a walk file and its line file opened already (MokujiIndex.open,
 * the walk file with `residentDictionary`), which has read nothing: as
 * driveOver, for a server. */
export function walkOver({ walk, lines = null, drive = null }: { walk: MokujiIndex; lines?: MokujiIndex | null; drive?: WalkCorridor["drive"] }): Walk {
  return new Walk(new WalkGraph(walk, { source: lines }), { drive });
}

/** Opens a walk file (walk.mokuji) from a URL, a Blob or a mokuji Source.
 * The line file is opened on the first walk that wants its detail. */
export async function openWalk(source: FileSource, { lines, drive = null, ...options }: OpenWalkOptions = {}): Promise<Walk> {
  if (drive && !drive.offMotorways) throw new Error("a walk's drive needs its hierarchy for drives off motorways");
  return new Walk(await WalkGraph.open(source, { lines, ...options }), { drive: drive?.offMotorways ?? null });
}
