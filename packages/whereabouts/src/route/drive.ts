// Driving routes over the three levels pipeline/drive-route/build.ts writes,
// reading a cell when the search first needs it. Ported from the prototype's
// route.js, the same search over the same file; how the file holds the graph
// is in pipeline/drive-route/README.md and build.ts's header.
//
// A file that declares mokuji's graph-cells profile (build.ts's from drive-ch
// 5 on) is searched by mokuji/routing, with what follows kept to by the
// rules in drive-rules.ts (routeOver); a file from before, by this class's
// own search, which the rest of this comment describes and the hierarchies
// (drive-ch.ts) still share. The two find drives as quick, but that mokuji's
// measures a radius from an end's road as well as from the point asked for,
// within the cells read about the point, which finds a quicker drive where
// an end is far from its road.
//
// A* in tenths of a second over (vertex, level) states, bounded by the
// straight line at the file's fastest edge, less 1%: the line is measured on
// a sphere and the roads on the spheroid, which differ by up to 0.3% here.
// Near the two ends every level is searched; farther out, the search keeps to
// the roads of higher levels: level 2 (streets) within `radius[2]` metres of
// an end, level 1 within `radius[1]`, level 0 everywhere. A state at a level
// it may not use here only climbs. This is Valhalla's hierarchy, and like it,
// not exact: a route that would leave the main roads far from both ends is
// not found that way. Because the radii say where each level may be used,
// every street and main-road cell the search may need is known before it
// starts, and read in one round with the cells the ends snap in; only level 0
// is read as the search reaches it (with the eight around it, when reached
// from level 0). The radii are measured from the points asked for, for the
// cells read and for the edges used alike. If no route is found, the search
// runs again with the radii tripled. With every radius infinite (`flat`),
// every cell is read as the search reaches it, as A* over the whole graph.
//
// With `turns` (the default), the turns the file lists as not to be made are
// not made: at a vertex with one, the state is the key and the segment the
// car came by, signed by the way it drove it. Nor does a car turn round in
// the road: it goes back to the vertex it came from only at a dead end. So
// keeping to the turns, a state is also the vertex the car came from (the
// search is over the edges driven, not the vertices); ignoring them, a state
// is the key alone, and the search is exact against an unrestricted Dijkstra.
// A rule of two or three steps (from a segment onto a second, along it, onto
// a third: a U-turn across a central reservation, mostly) is kept to by
// carrying, in the state, how far along each such rule the car has got: a
// rule is started by its first step, kept while the car stays on the segment
// it is on, moved on by its next step, and dropped by any other move; its
// last step is refused.
// `banned` and `uturns` count the moves refused, once for each state
// expanded. With `motorways: false`, the edges the file marks (`h`, with
// their bits in `hb`) are driven as OFF_MOTORWAYS says: motorways not at
// all, 自動車専用道路 and toll roads at PENALTY times their time, so that a
// drive takes them only where no ordinary road is nearly as quick. Its
// `seconds` are the time driven, not the time so weighed (`costExact`).
//
// Once a drive is found, its line along the roads, the names of the roads
// and the junctions it passes are read from the line file
// (drive-lines.mokuji), in one round, for the path's pieces alone. The line
// file is opened on the first drive that wants them, while the search runs,
// and refused unless it is bound to this drive file; `detail: false` reads
// nothing of it. The search never reads it.

import { MokujiIndex, geohash } from "mokuji";
import type { OpenOptions } from "mokuji";
import { RoutingGraph } from "mokuji/routing";
import type { RoutingHierarchy } from "mokuji/routing";
import { driveRules } from "./drive-rules.ts";
import type { DriveRuleStats } from "./drive-rules.ts";
import type { Vertex } from "mokuji/routing";
import { Groups, Heap, METRES_A_DEGREE, attrs, cellSize, guessLines, lap, metres, packed } from "./shared.ts";
import type { FileSource, LonLat, Numbers, Phases, ReadStats } from "./shared.ts";

const rad = Math.PI / 180;

/** What a named junction is: a signalled junction, a motorway's IC or JCT,
 * or another junction. */
export type JunctionKind = "signals" | "motorway_junction" | "junction";
const JUNCTION_KINDS: JunctionKind[] = ["signals", "motorway_junction", "junction"];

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

/** What a hierarchy for drives off motorways built before the weights (no
 * `avoid-bits` in its attrs) did: keep off every edge marked, weighing none.
 * DriveCH searches such a hierarchy so, near the ends too, since its
 * shortcuts leave every marked edge out. */
export const KEEP_OFF_ALL: Readonly<OffMotorways> = Object.freeze({ avoid: 7, penalise: 0, penalty: 1 });

/** A route number a road is part of: 国道1号 is network `JP:national`, ref `1`. */
export interface RoadRoute {
  name: string | null;
  network: string | null;
  ref: string | null;
}

/** A cell of the drive file, as read, with what the search looks up in it. */
export interface DriveCell {
  /** Vertices as [lon * 1e6, lat * 1e6, flags]. */
  n: Numbers;
  /** Edges as [local from, to key, tenths of a second, decimetres, segment]. */
  e: Numbers;
  /** The documents of the eight cells around it at its level. */
  r: number[];
  /** How many vertices the cells before it have, at any level. */
  g?: number;
  level: number;
  /** A vertex's edges, by their offsets in `e`. */
  out: Groups;
  ban: Map<number, Set<string>>;
  multi: Map<number, number[][]>;
  /** The motorway bits of the edges marked, by their offsets in `e`. */
  motor: Map<number, number>;
  /** A vertex's keys at the other levels. */
  up: Groups;
}

/** A cell of the drive file as its JSON has it; `n`, `e`, `r` and `g` are
 * DriveCell's. Read into a DriveCell and dropped (DriveGraph.load). */
interface DriveDoc {
  n: number[];
  e: number[];
  r: number[];
  g?: number;
  /** Other levels' keys as [local, key]. */
  u: number[];
  /** Turns not to make as [local, from segment, to segment]. */
  t: number[];
  /** Steps of longer rules as [local, rule, step, from, to, last]. */
  m?: number[];
  /** Motorway edges, by their place in `e` (a place every 5 numbers). */
  h?: number[];
  /** Their motorway bits, in `h`'s order; none where every one is 1. */
  hb?: number[];
}

/** An end snapped to the nearest vertex a car may start or end at. */
export interface Snap {
  key: number;
  /** Metres from the point asked for. */
  m: number;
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
  /** Pieces whose line was not found (drawn straight, without a road). */
  unmatched: number;
  geoDocsRead: number;
  detailBytes: number;
}

/** An edge of a path, as `detail` takes it. */
export interface DrivePiece {
  from: number;
  to: number;
  dm: number;
  a: LonLat;
  b: LonLat;
  pos: number | null;
  doc?: number | null;
}

/** What a drive search says, found or not. `costExact` is the search's
 * cost in tenths of a second (off motorways, with the toll roads weighed:
 * OFF_MOTORWAYS), `seconds` the time driven; a path is its keys (`keys`), the vertices'
 * points (`line`), and with detail the line file's fields. */
export interface DriveResult extends Partial<DriveDetail> {
  found: boolean;
  reason?: string;
  motorways?: boolean;
  expanded?: number;
  banned?: number;
  uturns?: number;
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
  segs?: number[];
  snapped?: [number, number];
  retried?: boolean;
  attribution?: string | null;
  license?: string | null;
  // The hierarchy's (drive-ch.ts).
  climbRounds?: number;
  downVertices?: number;
  shortcutsUsed?: number;
  unpackRounds?: number;
}

/** How a drive is searched. The defaults are the prototype's. */
export interface DriveSearchOptions {
  /** "ring": a level-0 cell is read with the eight around it. */
  prefetch?: "ring" | "none";
  /** Metres from an end within which levels 0, 1 and 2 are used. */
  radius?: number[];
  /** Cells the search may read beyond the ends' before it gives up. */
  maxCells?: number;
  /** Keep to the turns the file says not to make, and make no U-turn in the road. */
  turns?: boolean;
  /** false: keep off motorways. */
  motorways?: boolean;
  /** With motorways false, what to do with each motorway bit: OFF_MOTORWAYS by
   * default. It must keep off bit 1 and weigh at 1 or more: the A* bound and
   * where a car may start off motorways are the file's, for OFF_MOTORWAYS. */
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
  /** The hierarchy's cells to read with the drive file's near the ends, for the radii. */
  ahead: (radius: number[]) => Promise<number[]>;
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

export class DriveGraph implements RoundCounter {
  index: MokujiIndex;
  precisions: number[];
  /** Keys a cell: a key is doc * unit + its place. */
  unit: number;
  /** Metres a second, the fastest edge's. */
  maxSpeed: number;
  /** Off motorways, the fastest edge left. */
  maxSpeedOff: number;
  /** Off motorways, the flag bit of a vertex a car may start or end at. */
  offFlag: number;
  cells = new Map<number, DriveCell>();
  /** mokuji's search over the file, where it declares graph-cells (build.ts
   * does from drive-ch 5 on); null for a file from before, which this
   * class's own search reads. */
  routing: RoutingGraph | null;
  levelStarts: number[];
  /** Rounds of reads: this class's own (its cells, the line file's detail)
   * and, where mokuji's search reads the cells, its. */
  get rounds(): number {
    return this.ownRounds + (this.routing?.rounds ?? 0);
  }
  set rounds(n: number) {
    this.ownRounds = n - (this.routing?.rounds ?? 0);
  }
  private ownRounds = 0;
  /** What the searches over it spent, by phase (a hierarchy's included). */
  phases: Phases = {};
  linesSource: LinesSource;
  linesIndex: MokujiIndex | null = null;
  linesOpening: Promise<MokujiIndex | null> | null = null;

  static async open(source: FileSource, { lines, ...options }: DriveGraphOpenOptions = {}): Promise<DriveGraph> {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    return new DriveGraph(index, { source: guessed ? guessLines(source) : lines, guessed, options });
  }

  constructor(index: MokujiIndex, lines: LinesSource = { source: null }) {
    const a = attrs(index);
    if (!a["drive-route"]) throw new Error("not a drive-route file");
    this.index = index;
    this.precisions = (a["geohash-precisions"] as number[]).map(Number);
    this.unit = 2 ** Number(a["local-bits"]);
    this.maxSpeed = Number(a["max-speed-mps-x1000"]) / 1000;
    // Off motorways, the fastest edge left (files before it have none: the fastest of all).
    const off = a["max-speed-off-motorways-mps-x1000"];
    this.maxSpeedOff = off === undefined ? this.maxSpeed : Number(off) / 1000;
    // Off motorways, a vertex a car may start or end at is bit 4 (files before it have none: bit 1).
    this.offFlag = off === undefined ? 1 : 4;
    // Documents are in term order and terms begin with the level, so each
    // level is a run of documents, starting where `level-starts` says.
    this.levelStarts = (a["level-starts"] as number[]).map(Number);
    // A drive file from before the line file held its geometry documents
    // after the cells ("geo-start"); it is read without them.
    this.linesSource = a["geo-start"] === undefined ? lines : { source: null };
    this.routing = index.profile?.id === "graph-cells" ? new RoutingGraph(index) : null;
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
        if (!a["drive-lines"] || a["geo-chunk"] === undefined) throw new Error("not a drive-lines file");
        if (!this.index.digest || !lines.boundTo(this.index)) throw new Error("this line file was not built with this drive.mokuji: build them again together");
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
  /** Whether there is a line file to read (drive files from before it have none). */
  get hasDetail(): boolean {
    return this.linesSource.source !== null && this.linesSource.source !== undefined && attrs(this.index)["geo-chunk"] !== undefined;
  }

  /** A key's place in the run of all the cells' vertices, which says its geometry document and its place there; from its cell (which has to be read). */
  geoPosOf(owner: number): number | null {
    // Read by mokuji's search, or by this class's (the hierarchy's searches, drive-ch.ts, still read its cells).
    const doc = Math.floor(owner / this.unit);
    const g = this.cells.get(doc)?.g ?? this.routing?.cells.get(doc)?.payload.g;
    if (typeof g !== "number") return null;
    return g + (owner % this.unit);
  }

  /**
   * The line, roads and junctions of a path, read from the geometry
   * documents in one round. `pieces` are the path's edges in order, each
   * { from, to, dm, a, b, pos }: its keys (at its level), decimetres, the
   * points of its two ends as [lon, lat], and its owner's (the end with the
   * smaller key) place in the run of the cells' vertices (geoPosOf), or
   * null. Counts a round on `counter`.
   */
  async detail(pieces: DrivePiece[], counter: RoundCounter = this): Promise<DriveDetail | null> {
    const lines = await this.openLines();
    if (!lines) return null;
    const chunk = Number(attrs(lines)["geo-chunk"]);
    for (const x of pieces) x.doc = x.pos === null || x.pos === undefined || x.pos < 0 ? null : Math.floor(x.pos / chunk);
    const docs = [...new Set(pieces.map((x) => x.doc).filter((d): d is number => d !== null && d !== undefined))];
    const bytesBefore = lines.stats.bytes;
    type Doc = { byEnds: Map<string, number[][]>; names: Map<number, { name: string; kind: JunctionKind }>; roads: { name: string | null; routes: RoadRoute[] }[] };
    const read = new Map<number, Doc>();
    if (docs.length) {
      counter.rounds++;
      const texts = await lines.payloadSpan(docs);
      docs.forEach((d, i) => {
        const { p, w, j, s } = JSON.parse(texts[i]) as { p: number[][]; w: number[][]; j: number[]; s: string[] };
        const byEnds = new Map<string, number[][]>();
        for (const rec of p) {
          const k = `${rec[0]}:${rec[1]}`;
          if (!byEnds.has(k)) byEnds.set(k, []);
          byEnds.get(k)!.push(rec);
        }
        const names = new Map<number, { name: string; kind: JunctionKind }>();
        for (let x = 0; x < j.length; x += 3) names.set(j[x], { name: s[j[x + 1]], kind: JUNCTION_KINDS[j[x + 2]] });
        const roads = w.map((r) => {
          const routes: RoadRoute[] = [];
          for (let x = 1; x < r.length; x += 3) routes.push({ name: s[r[x]] ?? null, network: s[r[x + 1]] ?? null, ref: s[r[x + 2]] ?? null });
          return { name: s[r[0]] ?? null, routes };
        });
        read.set(d, { byEnds, names, roads });
      });
    }
    const geometry: LonLat[] = [];
    const steps: DriveStep[] = [];
    const junctions: Junction[] = [];
    let unmatched = 0;
    const at = (pt: LonLat) => {
      const last = geometry[geometry.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) geometry.push(pt);
      return geometry.length - 1;
    };
    // A junction of several vertices (a divided road's, each named) is passed once.
    const junctionAt = (doc: Doc | undefined, key: number, i: number) => {
      const jn = doc?.names.get(key);
      const last = junctions[junctions.length - 1];
      if (jn && !(last && last.name === jn.name)) junctions.push({ ...jn, at: i });
    };
    for (const x of pieces) {
      const owner = Math.min(x.from, x.to);
      const doc = x.doc === null || x.doc === undefined ? undefined : read.get(x.doc);
      const recs = doc ? doc.byEnds.get(`${x.pos! % chunk}:${Math.max(x.from, x.to) - owner}`) ?? [] : [];
      // Two pieces between the same two vertices are told apart by their length.
      const rec = recs.find((r) => r[2] === x.dm);
      const start = at(x.a);
      junctionAt(doc, x.from, start);
      let road: { name: string | null; routes: RoadRoute[] } | null = null;
      if (rec) {
        // The points from the owner, as integers; reversed when driven from the other end.
        const o = owner === x.from ? x.a : x.b;
        let px = Math.round(o[0] * 1e6), py = Math.round(o[1] * 1e6);
        const inner: LonLat[] = [];
        for (let q = 4; q < rec.length; q += 2) {
          px += rec[q];
          py += rec[q + 1];
          inner.push([px / 1e6, py / 1e6]);
        }
        if (owner !== x.from) inner.reverse();
        for (const pt of inner) at(pt);
        road = rec[3] >= 0 ? doc!.roads[rec[3]] : null;
      } else unmatched++;
      const end = at(x.b);
      junctionAt(doc, x.to, end);
      steps.push({ keys: [x.from, x.to], dm: x.dm, line: [start, end], name: road?.name ?? null, routes: road?.routes ?? [] });
    }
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
    return { geometry, steps, roads, junctions, unmatched, geoDocsRead: docs.length, detailBytes: lines.stats.bytes - bytesBefore };
  }

  async docsOf(level: number, points: LonLat[]): Promise<(number | null)[]> {
    const p = this.precisions[level];
    const entries = await this.index.exactMany(points.map(([lon, lat]) => `${level}${geohash(lat, lon, p)}`));
    return entries.map((e) => (e ? (e.inline ?? this.index.implied(e)).docs[0] : null));
  }

  async load(docs: (number | null)[], extra: (number | null)[] = []): Promise<void> {
    const missing = (ds: (number | null)[]) => ds.filter((d): d is number => d !== null && !this.cells.has(d));
    if (!missing(docs).length) return;
    const want = [...new Set([...missing(docs), ...missing(extra)])];
    this.rounds++;
    const t = performance.now();
    const texts = await this.index.payloadSpan(want);
    const parse = lap(this.phases, "io", t);
    want.forEach((d, i) => {
      // The JSON's arrays are kept as typed arrays, and what is looked up by
      // vertex as Groups: a cell takes a fraction of the heap its arrays did.
      const doc = JSON.parse(texts[i]) as DriveDoc;
      const { e, t, u } = doc;
      const ban = new Map<number, Set<string>>(); // local → "from,to" of the turns not to make there
      for (let j = 0; j < t.length; j += 3) {
        if (!ban.has(t[j])) ban.set(t[j], new Set());
        ban.get(t[j])!.add(`${t[j + 1]},${t[j + 2]}`);
      }
      const multi = new Map<number, number[][]>(); // local → [rule, step, from, to, last] of the rules of more than one step there
      const m = doc.m ?? [];
      for (let j = 0; j < m.length; j += 6) {
        if (!multi.has(m[j])) multi.set(m[j], []);
        multi.get(m[j])!.push(m.slice(j + 1, j + 6));
      }
      this.cells.set(d, {
        n: packed(doc.n),
        e: packed(e),
        r: doc.r,
        g: doc.g,
        level: this.levelOfDoc(d),
        out: new Groups(e.length / 5, (j) => e[j * 5], (j) => j * 5),
        ban,
        multi,
        motor: new Map((doc.h ?? []).map((x, j) => [x * 5, doc.hb?.[j] ?? 1])), // offsets in e of the motorway edges → their bits
        up: new Groups(u.length / 2, (j) => u[j * 2], (j) => u[j * 2 + 1]),
      });
    });
    lap(this.phases, "parse", parse);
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

  point(key: number): LonLat {
    const cell = this.cells.get(Math.floor(key / this.unit))!;
    const i = (key % this.unit) * 3;
    return [cell.n[i] / 1e6, cell.n[i + 1] / 1e6];
  }

  /** The documents of the street and main-road cells around a point (3 × 3 at each). */
  async snap(lon: number, lat: number): Promise<(number | null)[]> {
    const docs: (number | null)[] = [];
    for (const level of [2, 1]) {
      const s = cellSize(this.precisions[level]);
      const around: LonLat[] = [];
      for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) around.push([lon + dx * s.lon, lat + dy * s.lat]);
      docs.push(...(await this.docsOf(level, around)));
    }
    return docs;
  }

  nearest(lon: number, lat: number, docs: (number | null)[], motorways = true): Snap | null {
    const flag = motorways ? 1 : this.offFlag;
    let best: Snap | null = null;
    for (const d of new Set(docs)) {
      if (d === null) continue;
      const n = this.cells.get(d)!.n;
      for (let i = 0; i < n.length; i += 3) {
        if (!(n[i + 2] & flag)) continue;
        const m = metres(lon, lat, n[i] / 1e6, n[i + 1] / 1e6);
        if (!best || m < best.m) best = { key: d * this.unit + i / 3, m };
      }
    }
    return best;
  }

  /** The quickest drive between two points ([lon, lat]) by the graph's estimate. */
  async route(
    from: LonLat,
    to: LonLat,
    { prefetch = "ring", radius = [Infinity, 10000, 3000], maxCells = 3000, turns = true, motorways = true, offMotorways = OFF_MOTORWAYS, detail = true }: DriveSearchOptions = {},
  ): Promise<DriveResult> {
    const t0 = performance.now();
    // The line file is opened while the search runs, if wanted.
    if (detail && this.hasDetail) this.openLines().catch(() => {});
    if (this.routing) return this.routeOver(this.routing, from, to, { prefetch, radius, maxCells, turns, motorways, offMotorways, detail }, t0);
    const [da, db] = await Promise.all([this.snap(from[0], from[1]), this.snap(to[0], to[1])]);
    // With finite radii, the cells of levels 1 and 2 near the ends come in the same round.
    const allowed = await this.allowedNear([from, to], radius);
    await this.load([...da, ...db, ...(allowed ?? [])]);
    const a = this.nearest(from[0], from[1], da, motorways);
    const b = this.nearest(to[0], to[1], db, motorways);
    lap(this.phases, "ends", t0);
    if (!a || !b) return { found: false, reason: "no road near a point", rounds: this.rounds, cellsRead: this.cells.size, stats: { ...this.stats } };
    let r = await this.search(a, b, { from, to, prefetch, radius, maxCells, allowed, turns, motorways, offMotorways, detail });
    if (!r.found && !r.reason!.startsWith("gave up") && Number.isFinite(radius[2])) {
      const wider = radius.map((x) => x * 3);
      const t1 = performance.now();
      const allowed2 = await this.allowedNear([from, to], wider);
      await this.load(allowed2 ?? []);
      lap(this.phases, "ends", t1);
      r = { ...(await this.search(a, b, { from, to, prefetch, radius: wider, maxCells, allowed: allowed2, turns, motorways, offMotorways, detail })), retried: true };
    }
    return { ...r, snapped: [a.m, b.m], ...this.credit };
  }

  /**
   * route() over mokuji's search, with the drive's rules (drive-rules.ts):
   * the cells the ends snap in and those the radii let the search use are
   * read in one round before it, as this class's own search reads them.
   */
  async routeOver(
    routing: RoutingGraph,
    from: LonLat,
    to: LonLat,
    { prefetch, radius, maxCells, turns, motorways, offMotorways, detail }: Required<Omit<DriveSearchOptions, "flat">>,
    t0: number,
    through?: Through,
  ): Promise<DriveResult> {
    // As the package's own search: the vertices a car may start at off
    // motorways are the file's for OFF_MOTORWAYS, and a weight below 1 would
    // break mokuji's bound. That bound is the profile's, the fastest edge's
    // of all, motorways included: off them a drive is searched as truly, but
    // expands more than with the package's, which bounds by the fastest left.
    if (!motorways && (!(offMotorways.avoid & OFF_MOTORWAYS.avoid) || !(offMotorways.penalty >= 1)))
      throw new Error(`offMotorways must keep off bit ${OFF_MOTORWAYS.avoid} and weigh at 1 or more, for the file's A* bound: ${JSON.stringify(offMotorways)}`);
    const flag = motorways ? 1 : this.offFlag;
    const ends = async (r: number[]) => {
      const allowed = await this.allowedNear([from, to], r);
      const around = await Promise.all([from, to].flatMap((p) => [1, 2].map((level) => routing.cellsAround(p, level))));
      // With a hierarchy, its cells near the ends and its core come at once:
      // the two files' reads at once are one round, as the package's own
      // search through a hierarchy counts them. Whether each reads is
      // known before (not by the counts, which legs at once share).
      const docs = [...around.flat(), ...(allowed ?? [])];
      const hDocs = through ? await through.ahead(r) : [];
      const both = docs.some((d) => !routing.cells.has(d)) && hDocs.some((d) => !through!.hierarchy.cells.has(d));
      await Promise.all([routing.load(docs), through?.hierarchy.load(hDocs)]);
      if (both) through!.counter.rounds -= 1;
      return allowed;
    };
    const run = async (r: number[], allowed: number[] | null) => {
      const stats: DriveRuleStats = { expanded: 0, banned: 0, uturns: 0 };
      const rules = driveRules({
        turns,
        offMotorways: motorways ? null : offMotorways,
        allowed: allowed ? new Set(allowed) : null,
        allowedFrom: through ? Math.max(1, through.hierarchy.params.levels) : 1,
        keysOf: through ? (k) => routing.keysOf(k) : undefined,
        unit: this.unit,
        edgeWidth: routing.params.edgeWidth,
        levelOfDoc: (d) => this.levelOfDoc(d),
        stats,
      });
      const t = performance.now();
      const snapTo = (v: Vertex) => (v.numbers[2]! & flag) !== 0;
      // Through a hierarchy, its levels everywhere, and nothing read ahead
      // but what it reads (as the package's own search through one).
      const route = through
        ? await through.hierarchy.route(from, to, { radius: r.map((x, level) => (level < through.hierarchy.params.levels ? Infinity : x)), snapLevels: [1, 2], snapTo, maxCells, prefetch: false, rules })
        : await routing.route(from, to, { radius: r, snapLevels: [1, 2], snapTo, maxCells, prefetch: prefetch !== "ring" ? false : allowed ? [0] : true, rules });
      lap(this.phases, "search", t);
      return { route, stats };
    };
    let allowed = await ends(radius);
    lap(this.phases, "ends", t0);
    let { route, stats } = await run(radius, allowed);
    let retried = false;
    if (!route.found && route.reason === "not connected" && Number.isFinite(radius[2])) {
      const wider = through?.wider(radius) ?? radius.map((x) => x * 3);
      const t1 = performance.now();
      allowed = await ends(wider);
      lap(this.phases, "ends", t1);
      ({ route, stats } = await run(wider, allowed));
      retried = true;
    }
    const counter: RoundCounter = through?.counter ?? this;
    const rounds = () => counter.rounds;
    const cellsRead = routing.cells.size + (through?.hierarchy.cells.size ?? 0);
    const base = { motorways, ...stats, cellsRead, rounds: rounds(), stats: { ...(through?.stats() ?? this.stats) }, ...(retried ? { retried } : {}), ...this.credit };
    if (!route.found) return { found: false, reason: route.reason === "no vertex near an end" ? "no road near a point" : route.reason, ...base, ...(route.snapped ? { snapped: route.snapped } : {}) };
    const keys = route.keys!;
    const edges = route.edges!;
    // A step between two keys is an edge driven, or a change of level (segment 0).
    // mokuji lists a key once where a route stays at it, and every edge: an
    // edge from a vertex to itself would part them, which prepare.py drops.
    const segs: number[] = [];
    const levels = [0, 0, 0];
    let seconds = 0;
    const pieces: DrivePiece[] = [];
    let e = 0;
    for (let i = 1; i < keys.length; i++) {
      const edge = edges[e];
      if (edge && edge.from === keys[i - 1] && edge.to === keys[i]) {
        e++;
        // The drive file's edge: decimetres, segment; one a hierarchy's
        // unpacked into: decimetres, segment, its owner's place in the run
        // of vertices (geoPosOf), and no cost of its own.
        const [dm, seg, place] = edge.extra as [number, number, number?];
        segs.push(seg);
        levels[edge.level] += dm / 10000;
        seconds += edge.cost ?? 0;
        if (detail) pieces.push({ from: edge.from, to: edge.to, dm, a: edge.points[0], b: edge.points[1], pos: place ?? this.geoPosOf(Math.min(edge.from, edge.to)) });
      } else segs.push(0);
    }
    // Through a hierarchy, whose shortcuts' edges have no cost of their own
    // and which no rule weighs (drives on motorways only: routeThrough),
    // the time driven is the cost.
    if (through) seconds = route.cost!;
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
    if (detail && this.hasDetail) Object.assign(out, await this.detail(pieces, counter), { rounds: rounds(), stats: { ...(through?.stats() ?? this.stats) } });
    lap(this.phases, "detail", t2);
    return out;
  }

  /** The level-1 and level-2 cells the radii let a search use, or null when they are infinite. */
  async allowedNear(ends: LonLat[], radius: number[]): Promise<number[] | null> {
    if (!Number.isFinite(radius[1]) || !Number.isFinite(radius[2])) return null;
    const docs: number[] = [];
    for (const level of [1, 2]) for (const p of ends) docs.push(...(await this.cover(level, p, radius[level])));
    return [...new Set(docs)];
  }

  async search(
    a: Snap,
    b: Snap,
    { from, to, prefetch, radius, maxCells, allowed, turns, motorways = true, offMotorways = OFF_MOTORWAYS, detail = true }: {
      from: LonLat; to: LonLat; prefetch: string; radius: number[]; maxCells: number; allowed: number[] | null; turns: boolean; motorways?: boolean; offMotorways?: OffMotorways; detail?: boolean;
    },
  ): Promise<DriveResult> {
    if (!motorways && (!(offMotorways.avoid & OFF_MOTORWAYS.avoid) || !(offMotorways.penalty >= 1)))
      throw new Error(`offMotorways must keep off bit ${OFF_MOTORWAYS.avoid} and weigh at 1 or more, for the file's A* bound: ${JSON.stringify(offMotorways)}`);
    const t0 = performance.now();
    const allowedSet = allowed ? new Set(allowed) : null;
    // maxCells counts the cells read as the search goes, not those read for the ends.
    const before = this.cells.size;
    const goal = this.point(b.key);
    const [start, end] = [from, to];
    // Off motorways the fastest edge not kept off, at its time driven: a
    // weighed edge is slower still, so the bound stays below the cost.
    const perMetre = (10 / (motorways ? this.maxSpeed : this.maxSpeedOff)) * 0.99; // tenths of a second a metre, at the fastest
    const bound = (p: LonLat) => metres(p[0], p[1], goal[0], goal[1]) * perMetre;
    // A vertex is one place at every level: the goal is reached at any of its keys.
    const goalKeys = new Set([b.key, ...(this.cells.get(Math.floor(b.key / this.unit))!.up.get(b.key % this.unit) ?? [])]);
    const near = (p: LonLat, level: number) => level === 0 || Math.min(metres(p[0], p[1], start[0], start[1]), metres(p[0], p[1], end[0], end[1])) <= radius[level];
    // Keeping to the turns, a state is a key, the segment it came by where that
    // matters (a vertex with a turn a car may not make or a step of a longer
    // rule; 0 elsewhere), the key of the vertex it came from (for U-turns; -1
    // at the start), and the longer rules it is part way along, as [rule, next
    // step] (which fix the segment it is on). Ignoring them, the key alone.
    const stateOf = (key: number, seg: number, back: number[], along: number[][]): State => {
      if (!turns) return key;
      const c = this.cells.get(Math.floor(key / this.unit))!;
      const l = key % this.unit;
      return `${key}:${c.ban.has(l) || c.multi.has(l) ? seg : 0}:${back[0] ?? -1}:${along.map((x) => x.join(".")).join(",")}`;
    };

    const s0 = stateOf(a.key, 0, [], []);
    const best = new Map<State, number>([[s0, 0]]);
    // `extra`: what the move's weight adds to its time driven (off motorways, on a road weighed).
    const prev = new Map<State, { state: State; key: number; dm: number; seg: number; change: boolean; extra: number }>();
    // Each entry carries the keys of the vertex it came from (at every level), for U-turns.
    const heap = new Heap<[number, number, number, number, State, number[], number[][]]>();
    heap.push([bound(this.point(a.key)), 0, a.key, 0, s0, [], []]);
    let expanded = 0;
    let banned = 0;
    let uturns = 0;
    let found: State | null = null;
    let reason = "not connected";
    type Move = { next: number; cost: number; extra?: number; dm?: number; seg: number; change?: boolean; back: number[]; along: number[][] };
    while (heap.size) {
      const [, g, key, seg, state, back, along] = heap.pop();
      if (g > best.get(state)!) continue;
      if (goalKeys.has(key)) {
        found = state;
        break;
      }
      expanded++;
      const doc = Math.floor(key / this.unit);
      const cell = this.cells.get(doc)!;
      const i = key % this.unit;
      const p: LonLat = [cell.n[i * 3] / 1e6, cell.n[i * 3 + 1] / 1e6];
      const ban = turns ? cell.ban.get(i) : undefined;
      const moves: Move[] = [];
      // Other levels of this vertex, at no cost, keeping the segment it came by:
      // upward always, downward only near an end.
      const up = cell.up.get(i) ?? [];
      for (const k of up) moves.push({ next: k, cost: 0, seg, change: true, back, along });
      if (near(p, cell.level)) {
        const here = [key, ...up];
        const edges: Move[] = [];
        for (const j of cell.out.get(i) ?? []) {
          let cost = cell.e[j + 2], extra = 0;
          if (!motorways) {
            const bits = cell.motor.get(j);
            if (bits !== undefined) {
              if (bits & offMotorways.avoid) continue;
              if (bits & offMotorways.penalise) {
                extra = cost * (offMotorways.penalty - 1);
                cost += extra;
              }
            }
          }
          const out = cell.e[j + 4];
          if (ban?.has(`${seg},${out}`)) {
            banned++;
            continue;
          }
          const next = turns ? onward(along, cell.multi.get(i), seg, out) : [];
          if (!next) {
            banned++;
            continue;
          }
          edges.push({ next: cell.e[j + 1], cost, extra, dm: cell.e[j + 3], seg: out, back: here, along: next });
        }
        // Keeping to the turns, a car does not turn round in the road: back to the
        // vertex it came from only at a dead end, which the file marks over every
        // level (this cell has only this level's edges).
        const deadEnd = cell.n[i * 3 + 2] & 2;
        const ahead = turns && !deadEnd ? edges.filter((m) => !back.includes(m.next)) : edges;
        uturns += edges.length - ahead.length;
        moves.push(...ahead);
      }
      const better = moves.filter((m) => {
        // Streets and main roads are used only in the cells read for the ends.
        const d = Math.floor(m.next / this.unit);
        if (allowedSet && this.levelOfDoc(d) !== 0 && !allowedSet.has(d)) return false;
        // Before the cell is read, its state is not known: the move goes on to be read and checked.
        const known = this.cells.has(d) ? best.get(stateOf(m.next, m.seg, m.back, m.along)) : undefined;
        return g + m.cost < (known ?? Infinity);
      });
      if (!better.length) continue;
      await this.load(
        better.map((m) => Math.floor(m.next / this.unit)),
        prefetch === "ring" && cell.level === 0 ? cell.r : prefetch === "ring" && !allowedSet ? cell.r : [],
      );
      if (this.cells.size - before > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (const m of better) {
        const ng = g + m.cost;
        const ns = stateOf(m.next, m.seg, m.back, m.along);
        if (ng >= (best.get(ns) ?? Infinity)) continue;
        const nc = this.cells.get(Math.floor(m.next / this.unit))!;
        const ni = m.next % this.unit;
        // Descending is allowed only where the lower level may be used.
        if (m.change && !near([nc.n[ni * 3] / 1e6, nc.n[ni * 3 + 1] / 1e6], nc.level) && nc.level > cell.level) continue;
        best.set(ns, ng);
        prev.set(ns, { state, key, dm: m.dm ?? 0, seg: m.change ? 0 : m.seg, change: Boolean(m.change), extra: m.extra ?? 0 });
        heap.push([ng + bound([nc.n[ni * 3] / 1e6, nc.n[ni * 3 + 1] / 1e6]), ng, m.next, m.seg, ns, m.back, m.along]);
      }
    }
    const t1 = lap(this.phases, "search", t0);
    const result: DriveResult = { found: found !== null, motorways, expanded, banned, uturns, cellsRead: this.cells.size, rounds: this.rounds, stats: { ...this.stats }, ends: [a.key, b.key] };
    if (found === null) return { ...result, reason };
    const keyOf = (st: State) => (typeof st === "number" ? st : Number(st.split(":")[0]));
    const path = [keyOf(found)];
    const segs: number[] = [];
    const levels = [0, 0, 0];
    let extra = 0;
    const pieces: DrivePiece[] = []; // the edges driven, last first: a change of level is none
    for (let st: State = found; prev.has(st); st = prev.get(st)!.state) {
      const p = prev.get(st)!;
      extra += p.extra;
      path.push(p.key);
      segs.push(p.seg);
      if (!p.change) pieces.push({ from: p.key, to: keyOf(st), dm: p.dm, a: [0, 0], b: [0, 0], pos: null });
      // A change of level is no move (no decimetres); an edge is at its cell's level.
      if (p.dm) levels[this.cells.get(Math.floor(keyOf(st) / this.unit))!.level] += p.dm / 10000;
    }
    path.reverse();
    segs.reverse();
    // Consecutive keys of one vertex are one point.
    const line: LonLat[] = [];
    for (const k of path) {
      const pt = this.point(k);
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    const km = levels[0] + levels[1] + levels[2];
    const cost = best.get(found)!;
    const out: DriveResult = { ...result, seconds: Math.round((cost - extra) / 10), costExact: cost, km: +km.toFixed(2), metres: Math.round(km * 1000), kmByLevel: levels.map((x) => +x.toFixed(1)), line, keys: path, segs };
    if (detail && this.hasDetail) {
      pieces.reverse();
      for (const x of pieces) {
        x.a = this.point(x.from);
        x.b = this.point(x.to);
        x.pos = this.geoPosOf(Math.min(x.from, x.to));
      }
      Object.assign(out, await this.detail(pieces), { rounds: this.rounds, stats: { ...this.stats } });
    }
    lap(this.phases, "detail", t1);
    return out;
  }
}

/** A search state: the key alone, ignoring the turns, or as stateOf writes it. */
export type State = number | string;

/**
 * Where the rules a car is along go, driving from `seg` onto `out` at a
 * vertex with these steps: null if that is a rule's last step. A rule is
 * kept along its segment, but not past the vertex of its next step.
 */
export function onward(along: number[][], steps: number[][] | undefined, seg: number, out: number): number[][] | null {
  const next: number[][] = [];
  for (const [rule, k] of along) {
    const step = steps?.find((x) => x[0] === rule && x[1] === k && x[2] === seg && x[3] === out);
    if (step) {
      if (step[4]) return null;
      next.push([rule, k + 1]);
    } else if (out === seg && seg !== 0 && !steps?.some((x) => x[0] === rule && x[1] === k)) next.push([rule, k]);
  }
  for (const x of steps ?? []) {
    if (x[1] !== 0 || x[2] !== seg || x[3] !== out) continue;
    if (x[4]) return null;
    next.push([x[0], 1]);
  }
  return next.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
}
