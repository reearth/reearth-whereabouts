// Driving routes over the three levels pipeline/drive-route/build.ts writes,
// a file of mokuji's graph-cells profile searched by mokuji/routing, which
// reads a cell when the search first needs it; how the file holds the graph
// is in pipeline/drive-route/README.md and build.ts's header. A hierarchy over
// it is searched through drive-ch.ts, with this class's routeOver.
//
// A* in tenths of a second, bounded by the file's cost-per-km. Near the two
// ends every level is searched; farther out, the search keeps to the roads
// of higher levels: level 2 (streets) within `radius[2]` metres of an end,
// level 1 within `radius[1]`, level 0 everywhere. This is Valhalla's
// hierarchy, and like it, not exact: a route that would leave the main roads
// far from both ends is not found that way. Because the radii say where each
// level may be used, every street and main-road cell the search may need is
// known before it starts, and read in one round with the cells the ends snap
// in; only level 0 is read as the search reaches it (with the eight around
// it, when reached from level 0). If no route is found, the search runs again
// with the radii tripled.
//
// The turns a car may not make, the rules of two or three steps (a U-turn
// across a central reservation, mostly) and no turning round in the road but
// at a dead end are the file's own, as graph-cells has them (transitions and
// `turn-back`), and mokuji's search keeps to them; `turns: false` searches as
// if they were not there. What is this package's is in drive-rules.ts: the
// roads a drive off motorways keeps off or weighs (`h`, `hb`), and the
// streets and main roads only in the cells read for the ends. With
// `motorways: false`, the edges the file marks are driven as OFF_MOTORWAYS
// says: motorways not at all, 自動車専用道路 and toll roads at PENALTY times
// their time, so that a drive takes them only where no ordinary road is
// nearly as quick. Its `seconds` are the time driven, not the time so
// weighed (`costExact`).
//
// Once a drive is found, its line along the roads, the names of the roads
// and the junctions it passes are read from the line file
// (drive-lines.mokuji, of mokuji's graph-lines), by mokuji's RoutingLines, in
// one round, for the documents of the cells its edges are in alone. The line
// file is opened on the first drive that wants them, while the search runs,
// and refused unless it is bound to this drive file; `detail: false` reads
// nothing of it. The search never reads it.

import { MokujiIndex, geohash } from "mokuji";
import type { OpenOptions } from "mokuji";
import { LINES_PROFILE, RoutingGraph, RoutingLines, routeThrough } from "mokuji/routing";
import type { LegOptions, Route, RouteEdge, RouteOptions, Router, RoutingHierarchy, Vertex } from "mokuji/routing";
import { driveRules } from "./drive-rules.ts";
import { METRES_A_DEGREE, attrs, cellSize, lap, guessLines } from "./shared.ts";
import type { FileSource, LonLat, Phases, ReadStats } from "./shared.ts";

const rad = Math.PI / 180;

/** What a named junction is: a signalled junction, a motorway's IC or JCT,
 * or another junction. */
export type JunctionKind = "signals" | "motorway_junction" | "junction";

/** What a drive off motorways does with the drive file's motorway bits
 * (1 class motorway and its links, 2 自動車専用道路, 4 a toll road): keeps
 * off the edges with a bit of `avoid`, and weighs those with a bit of
 * `penalise` (and none of `avoid`) at `penalty` times their time. */
export interface OffMotorways {
  avoid: number;
  penalise: number;
  penalty: number;
}

/** A drive off motorways: no motorway; a toll road or 自動車専用道路 only
 * where it saves four fifths of the time of the ordinary roads around it
 * (関門トンネル, the only road between 本州 and 九州 off motorways), as a car
 * navigation's 一般道優先 does. ch.ts --no-motorways builds its hierarchy
 * with the same, and says so in its attrs. */
export const OFF_MOTORWAYS: Readonly<OffMotorways> = Object.freeze({ avoid: 1, penalise: 6, penalty: 5 });

/** Keeping off every edge marked, weighing none: what a hierarchy for drives
 * off motorways built with ch.ts --avoid-bits=7 --penalise-bits=0 does.
 * DriveCH searches such a hierarchy so, near the ends too, since its
 * shortcuts leave every marked edge out. */
export const KEEP_OFF_ALL: Readonly<OffMotorways> = Object.freeze({ avoid: 7, penalise: 0, penalty: 1 });

/** A route number a road is part of: 国道1号 is network `JP:national`, ref `1`. */
export interface RoadRoute {
  name: string | null;
  network: string | null;
  ref: string | null;
}

/** What was read, of the drive file and of the line file (`linesBytes`)
 * once it is open, and of a hierarchy (`chBytes`) when one is used. */
export interface DriveStats extends ReadStats {
  linesBytes: number;
  chBytes?: number;
}

/** One edge driven, with its road, as the line file gives it. */
export interface DriveStep {
  keys: [number, number];
  /** Decimetres. */
  dm: number;
  /** The span of `geometry` it covers, by index. */
  line: [number, number];
  name: string | null;
  routes: RoadRoute[];
}

/** Steps run together where the name and routes stay the same. */
export interface DriveRoad {
  name: string | null;
  routes: RoadRoute[];
  km: number;
  line: [number, number];
}

/** A named junction passed, at its index in `geometry`. */
export interface Junction {
  name: string;
  kind: JunctionKind;
  at: number;
}

/** A path's line along the roads, its steps and roads, and the junctions it
 * passes, from the line file. */
export interface DriveDetail {
  geometry: LonLat[];
  steps: DriveStep[];
  roads: DriveRoad[];
  junctions: Junction[];
  /** Edges whose line was not found: none since drive-lines 2, which has
   * every edge's. */
  unmatched: number;
  /** The line file's documents the path's edges are in. */
  geoDocsRead: number;
  detailBytes: number;
}

/** What a drive search says, found or not. `costExact` is the search's
 * cost in tenths of a second (off motorways, with the toll roads weighed:
 * OFF_MOTORWAYS), `seconds` the time driven; a path is its keys (`keys`), the vertices'
 * points (`line`), and with detail the line file's fields. */
export interface DriveResult extends Partial<DriveDetail> {
  found: boolean;
  reason?: string;
  motorways?: boolean;
  /** The states mokuji's search stepped from. */
  expanded?: number;
  cellsRead?: number;
  rounds: number;
  stats: DriveStats;
  ends?: [number, number];
  seconds?: number;
  costExact?: number;
  km?: number;
  /** The length in metres, not rounded to 10 m as `km` is. */
  metres?: number;
  kmByLevel?: number[];
  line?: LonLat[];
  keys?: number[];
  /** The segment of each step between two keys, signed by the way it is
   * driven (its link in graph-cells); 0 for a change of level, or a segment
   * no rule is about. */
  segs?: number[];
  snapped?: [number, number];
  retried?: boolean;
  attribution?: string | null;
  license?: string | null;
}

/** How a drive is searched. The defaults are the prototype's. */
export interface DriveSearchOptions {
  /** "ring": a level-0 cell is read with the eight around it. */
  prefetch?: "ring" | "none";
  /** Metres from an end within which levels 0, 1 and 2 are used. */
  radius?: number[];
  /** Cells the search may read beyond the ends' before it gives up. */
  maxCells?: number;
  /** Keep to the turns the file says not to make, and make no U-turn in the
   * road. Over the levels only: a drive through a hierarchy keeps to them. */
  turns?: boolean;
  /** false: keep off motorways. */
  motorways?: boolean;
  /** With motorways false, what to do with each motorway bit: OFF_MOTORWAYS by
   * default. It must keep off bit 1 and weigh at 1 or more: where a car may
   * start off motorways is the file's for OFF_MOTORWAYS, and a weight below
   * 1 would break the A* bound. */
  offMotorways?: OffMotorways;
  /** false: read nothing of the line file. */
  detail?: boolean;
}

/** Where the line file is, and how to open it; or the line file opened
 * already (a server keeps it open for every request's DriveGraph). */
interface LinesSource {
  source: FileSource | MokujiIndex | null | undefined;
  guessed?: boolean;
  options?: OpenOptions;
}

/** A search through a hierarchy, for DriveGraph.routeOver (drive-ch.ts). */
export interface Through {
  hierarchy: RoutingHierarchy;
  /** The hierarchy's cells to read with the drive file's near a leg's ends, for the radii. */
  ahead: (ends: [LonLat, LonLat], radius: number[]) => Promise<number[]>;
  /** The radii a drive not found is searched again with. */
  wider: (radius: number[]) => number[];
  /** What counts the drive's rounds, and what it read. */
  counter: RoundCounter;
  stats: () => DriveStats;
}

/** Something whose rounds a read counts. */
export interface RoundCounter {
  rounds: number;
}

/** Options to open a drive file: mokuji's, and where its line file is. */
export interface DriveGraphOpenOptions extends OpenOptions {
  /** The line file. By default, for a URL whose name ends in .mokuji, the
   * same with "-lines" before it, and none there (404) is no line; a Blob or
   * Source has to be given its line file. null reads none: drives come
   * without their line, roads and junctions. */
  lines?: FileSource | null;
}

/** The drive file's version read here: 2, whose turn rules are graph-cells'
 * transitions; the line file's, 2, of graph-lines. */
const DRIVE_ROUTE = 2;
const DRIVE_LINES = 2;

export class DriveGraph implements RoundCounter {
  index: MokujiIndex;
  precisions: number[];
  /** Keys a cell: a key is doc * unit + its place. */
  unit: number;
  /** Off motorways, the flag bit of a vertex a car may start or end at. */
  offFlag: number;
  /** mokuji's search over the file. */
  routing: RoutingGraph;
  levelStarts: number[];
  /** Rounds of reads: this class's own (the line file's, for a drive's
   * detail) and mokuji's, of the cells. */
  get rounds(): number {
    return this.ownRounds + this.routing.rounds;
  }
  set rounds(n: number) {
    this.ownRounds = n - this.routing.rounds;
  }
  private ownRounds = 0;
  /** What the searches over it spent, by phase (a hierarchy's included). */
  phases: Phases = {};
  linesSource: LinesSource;
  linesIndex: MokujiIndex | null = null;
  linesOpening: Promise<MokujiIndex | null> | null = null;
  /** mokuji's reader of the line file, once it is open. */
  lines: RoutingLines | null = null;

  static async open(source: FileSource, { lines, ...options }: DriveGraphOpenOptions = {}): Promise<DriveGraph> {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    return new DriveGraph(index, { source: guessed ? guessLines(source) : lines, guessed, options });
  }

  constructor(index: MokujiIndex, lines: LinesSource = { source: null }) {
    const a = attrs(index);
    if (!a["drive-route"]) throw new Error("not a drive-route file");
    if (Number(a["drive-route"]) !== DRIVE_ROUTE || index.profile?.id !== "graph-cells") {
      throw new Error(`a drive file of another version: build it again (pipeline/drive-route/build.ts, drive-route ${DRIVE_ROUTE}, graph-cells with its turn rules)`);
    }
    this.index = index;
    this.routing = new RoutingGraph(index);
    const { edgeLink, turnBack, edgeWidth, vertexWidth } = this.routing.params;
    if (edgeLink !== 4 || turnBack?.place !== 2 || edgeWidth !== 5 || vertexWidth !== 3) throw new Error("not a drive file of this layout: build it again");
    this.precisions = (a["geohash-precisions"] as number[]).map(Number);
    this.unit = 2 ** Number(a["local-bits"]);
    // Off motorways, a vertex a car may start or end at is bit 4.
    this.offFlag = 4;
    // Documents are in term order and terms begin with the level, so each
    // level is a run of documents, starting where `level-starts` says.
    this.levelStarts = (a["level-starts"] as number[]).map(Number);
    this.linesSource = lines;
  }

  /**
   * The line file, opened once, and only if it is bound to this drive file;
   * null where there is none. A failed read is tried again on the next drive.
   */
  openLines(): Promise<MokujiIndex | null> {
    const { source, guessed, options } = this.linesSource;
    if (source === null || source === undefined) return Promise.resolve(null);
    this.linesOpening ??= (source instanceof MokujiIndex ? Promise.resolve(source) : MokujiIndex.open(source, options)).then(
      (lines) => {
        const a = attrs(lines);
        if (!a["drive-lines"]) throw new Error("not a drive-lines file");
        if (Number(a["drive-lines"]) !== DRIVE_LINES || lines.profile?.id !== LINES_PROFILE) {
          throw new Error(`a drive-lines file of another version: build it again with drive.mokuji (drive-lines ${DRIVE_LINES}, graph-lines)`);
        }
        if (!this.index.digest || !lines.boundTo(this.index)) throw new Error("this line file was not built with this drive.mokuji: build them again together");
        this.lines = new RoutingLines(lines, this.routing);
        return (this.linesIndex = lines);
      },
      (e: unknown) => {
        // None beside the drive file; any other failure is reported.
        if (guessed && /\bstatus 404\b/.test(String((e as Error | undefined)?.message))) return null;
        this.linesOpening = null;
        throw e;
      },
    );
    return this.linesOpening;
  }

  /** The credit and license a result carries: the file's own. */
  get credit(): { attribution: string | null; license: string | null } {
    return { attribution: this.index.attribution ?? null, license: this.index.license ?? null };
  }

  /** What was read, of the drive file and of the line file (linesBytes) once it is open. */
  get stats(): DriveStats {
    const a = this.index.stats, b = this.linesIndex?.stats;
    return b ? { ...a, requests: a.requests + b.requests, bytes: a.bytes + b.bytes, linesBytes: b.bytes } : { ...a, linesBytes: 0 };
  }
  get attribution(): string | null {
    return this.index.attribution;
  }
  get license(): string | null {
    return this.index.license;
  }
  /** Whether there is a line file to read. */
  get hasDetail(): boolean {
    return this.linesSource.source !== null && this.linesSource.source !== undefined;
  }

  /**
   * The line, roads and junctions of a path, read from the line file by
   * mokuji's RoutingLines in one round: `edges` are the path's edges in
   * order, as mokuji's route gives them. Counts its rounds on `counter`.
   */
  async detail(edges: readonly RouteEdge[], counter: RoundCounter = this): Promise<DriveDetail | null> {
    const index = await this.openLines();
    if (!index) return null;
    const lines = this.lines!;
    const bytesBefore = index.stats.bytes;
    const roundsBefore = lines.rounds;
    const followed = await lines.follow(edges);
    counter.rounds += lines.rounds - roundsBefore;
    // Consecutive points the same are one: an index into mokuji's line → into geometry.
    const geometry: LonLat[] = [];
    const at: number[] = [];
    for (const p of followed.line) {
      const last = geometry[geometry.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) geometry.push(p);
      at.push(geometry.length - 1);
    }
    const steps: DriveStep[] = [];
    const junctions: Junction[] = [];
    // A junction of several vertices (a divided road's, each named) is passed once.
    const junctionAt = (name: unknown, kind: unknown, i: number) => {
      const last = junctions[junctions.length - 1];
      if (typeof name === "string" && !(last && last.name === name)) junctions.push({ name, kind: kind as JunctionKind, at: i });
    };
    const str = (x: unknown) => (typeof x === "string" ? x : null);
    followed.edges.forEach((told, i) => {
      const e = edges[i]!;
      // The attribute (build.ts): the road's name, the junctions at the
      // edge's start and end and their kinds, the road's routes in threes.
      const a = told.attributes ?? [];
      const start = at[told.at]!;
      const end = at[i + 1 < edges.length ? followed.edges[i + 1]!.at : followed.line.length - 1]!;
      junctionAt(a[1], a[2], start);
      junctionAt(a[3], a[4], end);
      const routes: RoadRoute[] = [];
      for (let x = 5; x < a.length; x += 3) routes.push({ name: str(a[x]), network: str(a[x + 1]), ref: str(a[x + 2]) });
      steps.push({ keys: [e.from, e.to], dm: e.extra[0]!, line: [start, end], name: str(a[0]), routes });
    });
    // Consecutive steps on one road, with its name and numbers, as one.
    const runs: { name: string | null; routes: RoadRoute[]; dm: number; line: [number, number] }[] = [];
    for (const st of steps) {
      const last = runs[runs.length - 1];
      const same = last && last.name === st.name && JSON.stringify(last.routes) === JSON.stringify(st.routes);
      if (same) {
        last.dm += st.dm;
        last.line[1] = st.line[1];
      } else runs.push({ name: st.name, routes: st.routes, dm: st.dm, line: [...st.line] });
    }
    const roads = runs.map(({ dm, ...r }) => ({ ...r, km: +(dm / 10000).toFixed(2) }));
    const docs = new Set(edges.flatMap((e) => [Math.floor(e.from / this.unit), Math.floor(e.to / this.unit)]));
    return { geometry, steps, roads, junctions, unmatched: 0, geoDocsRead: docs.size, detailBytes: index.stats.bytes - bytesBefore };
  }

  async docsOf(level: number, points: LonLat[]): Promise<(number | null)[]> {
    const p = this.precisions[level];
    const entries = await this.index.exactMany(points.map(([lon, lat]) => `${level}${geohash(lat, lon, p)}`));
    return entries.map((e) => (e ? (e.inline ?? this.index.implied(e)).docs[0] : null));
  }

  levelOfDoc(d: number): number {
    return d >= this.levelStarts[2] ? 2 : d >= this.levelStarts[1] ? 1 : 0;
  }

  /** The documents of a level's cells within `r` metres of a point, by a grid of points a cell apart. */
  async cover(level: number, [lon, lat]: LonLat, r: number): Promise<number[]> {
    const s = cellSize(this.precisions[level]);
    const dLat = r / METRES_A_DEGREE, dLon = r / (METRES_A_DEGREE * Math.cos(lat * rad));
    const points: LonLat[] = [];
    for (let y = lat - dLat - s.lat; y <= lat + dLat + s.lat; y += s.lat)
      for (let x = lon - dLon - s.lon; x <= lon + dLon + s.lon; x += s.lon) points.push([x, y]);
    return (await this.docsOf(level, points)).filter((d): d is number => d !== null);
  }

  /** The quickest drive between two points ([lon, lat]) by the graph's estimate. */
  async route(from: LonLat, to: LonLat, options: DriveSearchOptions = {}): Promise<DriveResult> {
    return (await this.routeLegs([from, to], options))[0]!;
  }

  /** route() for each leg of `points` (two or more), searched at once over
   * this graph's reader, as mokuji's routeThrough does. */
  async routeLegs(
    points: LonLat[],
    { prefetch = "ring", radius = [Infinity, 10000, 3000], maxCells = 3000, turns = true, motorways = true, offMotorways = OFF_MOTORWAYS, detail = true }: DriveSearchOptions = {},
  ): Promise<DriveResult[]> {
    const t0 = performance.now();
    // The line file is opened while the search runs, if wanted.
    if (detail && this.hasDetail) this.openLines().catch(() => {});
    return this.routeOver(this.routing, points, { prefetch, radius, maxCells, turns, motorways, offMotorways, detail }, t0);
  }

  /**
   * routeLegs() over mokuji's search, with the drive's rules (drive-rules.ts):
   * the cells each leg's ends snap in and those the radii let its search use
   * are read in one round before it. The package's own (routeLegs here and
   * in drive-ch.ts): its arguments change with them.
   */
  async routeOver(
    routing: RoutingGraph,
    points: LonLat[],
    { prefetch, radius, maxCells, turns, motorways, offMotorways, detail }: Required<DriveSearchOptions>,
    t0: number,
    through?: Through,
  ): Promise<DriveResult[]> {
    // The vertices a car may start at off motorways are the file's for
    // OFF_MOTORWAYS, and a weight below 1 would break mokuji's bound. That
    // bound is the profile's, the fastest edge's of all, motorways included.
    if (!motorways && (!(offMotorways.avoid & OFF_MOTORWAYS.avoid) || !(offMotorways.penalty >= 1)))
      throw new Error(`offMotorways must keep off bit ${OFF_MOTORWAYS.avoid} and weigh at 1 or more, for the file's A* bound: ${JSON.stringify(offMotorways)}`);
    const flag = motorways ? 1 : this.offFlag;
    const ends = async ([from, to]: [LonLat, LonLat], r: number[]) => {
      const allowed = await this.allowedNear([from, to], r, through ? Math.max(1, through.hierarchy.params.levels) : 1);
      const around = await Promise.all([from, to].flatMap((p) => [1, 2].map((level) => routing.cellsAround(p, level))));
      // With a hierarchy, its cells near the ends and its core come at once:
      // the two files' reads at once are one round. Whether each reads is
      // known before (not by the counts, which legs at once share).
      const docs = [...around.flat(), ...(allowed ?? [])];
      const hDocs = through ? await through.ahead([from, to], r) : [];
      const both = docs.some((d) => !routing.cells.has(d)) && hDocs.some((d) => !through!.hierarchy.cells.has(d));
      await Promise.all([routing.load(docs), through?.hierarchy.load(hDocs)]);
      if (both) through!.counter.rounds -= 1;
      return allowed;
    };
    // A leg's search's options, for its radii and the cells the rules allow.
    const optionsOf = (r: number[], allowed: number[] | null): RouteOptions => {
      const rules = driveRules({
        offMotorways: motorways ? null : offMotorways,
        allowed: allowed ? new Set(allowed) : null,
        allowedFrom: through ? Math.max(1, through.hierarchy.params.levels) : 1,
        unit: this.unit,
        edgeWidth: routing.params.edgeWidth,
        levelOfDoc: (d) => this.levelOfDoc(d),
      });
      const snapTo = (v: Vertex) => (v.number(2) & flag) !== 0;
      // The file's turn rules unless `turns` is false (a hierarchy has them
      // kept to always: drive-ch.ts refuses `turns: false`).
      const transitions = turns;
      // Through a hierarchy, its levels everywhere, and nothing read ahead
      // but what it reads.
      return through
        ? { radius: r.map((x, level) => (level < through.hierarchy.params.levels ? Infinity : x)), snapLevels: [1, 2], snapTo, maxCells, prefetch: false, rules }
        : { radius: r, snapLevels: [1, 2], snapTo, maxCells, prefetch: prefetch !== "ring" ? false : allowed ? [0] : true, rules, transitions };
    };
    // A leg not connected is searched once more with wider radii, where they
    // are finite: the cells its ends need and the rules allow read first.
    const wider = through?.wider(radius) ?? radius.map((x) => x * 3);
    const radii = Number.isFinite(radius[2]) ? [radius, wider] : [radius];
    const legOptions: LegOptions = async ({ from, to, attempt }) => {
      const r = radii[attempt];
      if (!r) return null;
      const t = attempt === 0 ? t0 : performance.now();
      const allowed = await ends([from, to], r);
      lap(this.phases, "ends", t);
      return optionsOf(r, allowed);
    };
    const searcher: Router = through ? through.hierarchy : routing;
    const timed: Router = {
      route: async (a, b, o) => {
        const t = performance.now();
        const route = await searcher.route(a, b, o);
        lap(this.phases, "search", t);
        return route;
      },
    };
    const legs = await routeThrough(timed, points, legOptions);
    // The legs' details read the line file at once: its rounds are counted
    // once for all of them, not by each over the time the others read too.
    const counter: RoundCounter = through?.counter ?? this;
    const lines = detail && this.hasDetail && (await this.openLines()) ? this.lines : null;
    const before = lines?.rounds ?? 0;
    const results = await Promise.all(legs.legs.map((route, i) => this.driveOf(route, legs.attempts[i]! > 1, motorways, detail, through)));
    if (lines) {
      counter.rounds += lines.rounds - before;
      for (const r of results) if (r.found) r.rounds = counter.rounds;
    }
    return results;
  }

  /** A leg's DriveResult from mokuji's route: its time, length and levels,
   * and its detail from the line file. */
  private async driveOf(route: Route, retried: boolean, motorways: boolean, detail: boolean, through?: Through): Promise<DriveResult> {
    const routing = this.routing!;
    const counter: RoundCounter = through?.counter ?? this;
    const rounds = () => counter.rounds;
    const cellsRead = routing.cells.size + (through?.hierarchy.cells.size ?? 0);
    const base = { motorways, expanded: route.expanded ?? 0, cellsRead, rounds: rounds(), stats: { ...(through?.stats() ?? this.stats) }, ...(retried ? { retried } : {}), ...this.credit };
    if (!route.found) return { found: false, reason: route.reason === "no vertex near an end" ? "no road near a point" : route.reason, ...base, ...(route.snapped ? { snapped: route.snapped } : {}) };
    const keys = route.keys!;
    const edges = route.edges!;
    // A step between two keys is an edge driven, or a change of level (segment 0).
    // mokuji lists a key once where a route stays at it, and every edge: an
    // edge from a vertex to itself would part them, which prepare.py drops.
    const segs: number[] = [];
    const levels = [0, 0, 0];
    let seconds = 0;
    let e = 0;
    for (let i = 1; i < keys.length; i++) {
      const edge = edges[e];
      if (edge && edge.from === keys[i - 1] && edge.to === keys[i]) {
        e++;
        // The drive file's edge, or one a hierarchy's unpacked into: its
        // numbers past the first three, decimetres and segment. Each costs
        // its time driven, however the rules or a hierarchy off motorways
        // weighed it.
        const [dm, seg] = edge.extra as [number, number];
        segs.push(seg);
        levels[edge.level] += dm / 10000;
        seconds += edge.cost;
      } else segs.push(0);
    }
    const km = levels[0] + levels[1] + levels[2];
    const out: DriveResult = {
      found: true,
      ...base,
      // The keys the drive starts and ends at: the goal's may be its key at
      // another level than the one it was snapped by.
      ends: [keys[0], keys[keys.length - 1]],
      seconds: Math.round(seconds / 10),
      costExact: route.cost,
      km: +km.toFixed(2),
      metres: Math.round(km * 1000),
      kmByLevel: levels.map((x) => +x.toFixed(1)),
      line: route.line,
      keys,
      segs,
      snapped: route.snapped,
    };
    const t2 = performance.now();
    // The line file's rounds are counted by routeOver, for every leg at once.
    if (detail && this.hasDetail) Object.assign(out, await this.detail(edges, { rounds: 0 }), { stats: { ...(through?.stats() ?? this.stats) } });
    lap(this.phases, "detail", t2);
    return out;
  }

  /** The cells of the levels from `from` (1 or 2) the radii let a search
   * use, or null when they are infinite. Through a hierarchy over levels 0
   * and 1, level 1 is followed everywhere in it: from 2. */
  async allowedNear(ends: LonLat[], radius: number[], from = 1): Promise<number[] | null> {
    const levels = [1, 2].filter((l) => l >= from);
    if (levels.some((l) => !Number.isFinite(radius[l]))) return null;
    const docs: number[] = [];
    for (const level of levels) for (const p of ends) docs.push(...(await this.cover(level, p, radius[level])));
    return [...new Set(docs)];
  }
}
