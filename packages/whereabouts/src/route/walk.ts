// Walking routes over the cells pipeline/walk-route/build.ts writes, a file
// of mokuji's graph-cells profile, searched by mokuji/routing, which reads a
// cell's payload only when the search reaches it; how the file holds the
// graph is in pipeline/walk-route/README.md and build.ts's header.
//
// A* in decimetres: an edge costs its cost in the file (its length, or the
// distance between its ends as written where that is more, and steps half
// as much again: build.ts), and with `wheelchair` an edge not for
// wheelchairs (steps without a ramp, or wheelchair=no) is not taken, by the
// rules below. The bound is the file's cost-per-km, as the crow flies.
//
// `prefetch: "ring"` reads, whenever the search needs a cell it has not read,
// the eight cells around the one it is in as well, in the same round: more
// bytes, fewer rounds. Points more than `maxKm` (by default 40; Walk gives
// MAX_WALK_KM) apart in a straight line are refused before anything is read.
// A search that reaches `maxCells` cells gives up, so that two points the
// paths do not join cost a bounded number of reads rather than the whole
// file. With `within`, it enters only those cells (walk-corridor.ts). An end
// snaps to the nearest vertex that a walk may start at, in the cells around
// it.
//
// Once a path is found, its line along the ways and their names are read
// from the line documents of the cells its vertices are in, in one more
// round. They are in a file of their own (walk-lines.mokuji beside
// walk.mokuji), opened only when a walk asks for its line, while its search
// runs: the search itself reads no more for them, and a walk without its line
// reads nothing of that file. A line file not built against the walk file
// opened is refused. A result carries the file's credit (`attribution`,
// `license`), which is to be shown with it.

import { MokujiIndex } from "mokuji";
import type { OpenOptions } from "mokuji";
import { RoutingGraph } from "mokuji/routing";
import type { RouteEdge, Rules, Vertex } from "mokuji/routing";
import { attrs, guessLines, lap, metres } from "./shared.ts";
import type { FileSource, LonLat, Phases, ReadStats } from "./shared.ts";

/** Bits of an edge's flags. */
export const STEPS = 1, NO_WHEELCHAIR = 2, INDOOR = 4;

/** Numbers an edge takes in a cell's `e`: local from, to key, cost, flags,
 * and what the cost adds to the length (build.ts). */
const EDGE = 5;

/** A cell's line document: an item for each of its edges, and the names. */
interface LineDoc {
  l: (number[] | number)[];
  w: string[];
}

/** An edge walked, with its way's name and ref. */
export interface WalkEdge {
  metres: number;
  flags: number;
  name: string | null;
  ref: string | null;
  /** Where it starts in `line`, by index. */
  at: number;
}

/** What a walk search says, found or not. */
export interface WalkResult {
  found: boolean;
  reason?: string;
  expanded?: number;
  cellsRead: number;
  rounds: number;
  stats: ReadStats;
  ends?: [number, number];
  snapped?: [number, number];
  attribution: string | null;
  license: string | null;
  metres?: number;
  cost?: number;
  costExact?: number;
  /** Edges that are steps. */
  steps?: number;
  indoorMetres?: number;
  keys?: number[];
  via?: number[];
  /** What the search alone read. */
  search?: { rounds: number; bytes: number; requests: number };
  line?: LonLat[];
  edges?: WalkEdge[];
}

/** How a walk is searched. The defaults are the prototype's. */
export interface WalkSearchOptions {
  wheelchair?: boolean;
  prefetch?: "ring" | "none";
  maxCells?: number;
  maxKm?: number;
  /** false: read nothing of the line file; `line` joins the vertices. */
  lines?: boolean;
  /** The only cells the search may enter, by document (walk-corridor.ts):
   * an edge into any other is not taken. */
  within?: Set<number>;
}

/** Options to open a walk file: mokuji's, and where its line file is. */
export interface WalkGraphOpenOptions extends OpenOptions {
  /** The line file; for a URL it defaults to the URL with ".mokuji" as
   * "-lines.mokuji", and a line file not found there gives straight lines
   * without names. null, or a Blob or Source without `lines`, reads no line
   * file. */
  lines?: FileSource | null;
}

/** Where the line file is, and how to open it; or the line file opened
 * already (a server keeps it open for every request's WalkGraph). */
interface LineSource {
  source: FileSource | MokujiIndex | null | undefined;
  guessed?: boolean;
  options?: OpenOptions;
}

/** The vertices a walk may start at: bit 1 of a vertex's snap bits (its
 * third number), or with a wheelchair bit 2. */
const snapTo = (wheelchair: boolean) => {
  const bit = wheelchair ? 2 : 1;
  return (v: Vertex) => (v.number(2) & bit) !== 0;
};

/** The rule of a walk in a wheelchair: an edge not for one is not taken. A
 * walk has no state of its own. Without a wheelchair there is no rule, and
 * the search goes the quicker way without any. */
const wheelchairRules: Rules<0> = {
  start: () => 0,
  id: () => 0,
  step: (state, step) => (step.number(3) & NO_WHEELCHAIR ? null : { state }),
};

export class WalkGraph {
  index: MokujiIndex;
  /** mokuji's search over the file, and the cells of it read so far. */
  graph: RoutingGraph;
  precision: number;
  /** Where the line file is, if anywhere. */
  lineSource: LineSource;
  /** The line file, once open: document d is cell d's line document. */
  lineIndex: MokujiIndex | null = null;
  lineOpening: Promise<MokujiIndex | null> | undefined;
  lines = new Map<number, LineDoc>();
  /** Rounds of reads besides the graph's cells: the line documents, and a
   * corridor's lookup where it reads (walk-corridor.ts). */
  otherRounds = 0;
  /** What its searches spent, by phase. */
  phases: Phases = {};

  static async open(source: FileSource, { lines, ...options }: WalkGraphOpenOptions = {}): Promise<WalkGraph> {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    return new WalkGraph(index, { source: guessed ? guessLines(source) : lines, guessed, options });
  }

  constructor(index: MokujiIndex, lines: LineSource = { source: null }) {
    const a = attrs(index);
    if (!a["walk-route"]) throw new Error("not a walk-route file");
    if (index.profile?.id !== "graph-cells" || Number(a["walk-route"]) < 3) {
      throw new Error("a walk file of graph-cells is needed: build it again (pipeline/walk-route/build.ts)");
    }
    this.index = index;
    this.graph = new RoutingGraph(index);
    if (this.graph.params.edgeWidth !== EDGE || this.graph.params.vertexWidth !== 3) throw new Error("not a walk file of this layout: build it again");
    this.precision = this.graph.params.precisions[0]!;
    this.lineSource = lines;
  }

  /** The cells read so far, by document. */
  get cells() {
    return this.graph.cells;
  }
  /** Rounds of payload reads, after opening the file. */
  get rounds(): number {
    return this.graph.rounds + this.otherRounds;
  }

  /** What was read, from both files. */
  get stats(): ReadStats {
    const s = { ...this.index.stats };
    if (this.lineIndex) {
      s.requests += this.lineIndex.stats.requests;
      s.bytes += this.lineIndex.stats.bytes;
    }
    return s;
  }

  /** The line file, opened once, or null where there is none. */
  openLines(): Promise<MokujiIndex | null> {
    const { source, guessed, options } = this.lineSource;
    if (source === null || source === undefined) return Promise.resolve(null);
    this.lineOpening ??= (source instanceof MokujiIndex ? Promise.resolve(source) : MokujiIndex.open(source, options)).then(
      (ix) => {
        if (!attrs(ix)["walk-lines"]) throw new Error("not a walk-lines file");
        if (!this.index.digest || !ix.boundTo(this.index)) throw new Error("this line file was not built against this walk file: build them again together");
        return (this.lineIndex = ix);
      },
      (e: unknown) => {
        // None beside the walk file; any other failure is reported, and
        // tried again on the next walk (the prototype kept the failure).
        if (guessed && /\bstatus 404\b/.test(String((e as Error | undefined)?.message))) return null;
        this.lineOpening = undefined;
        throw e;
      },
    );
    return this.lineOpening;
  }
  get attribution(): string | null {
    return this.index.attribution;
  }
  get license(): string | null {
    return this.index.license;
  }
  /** Whether a line file is given, or guessed, to read. */
  get hasLines(): boolean {
    return this.lineSource.source !== null && this.lineSource.source !== undefined;
  }

  point(key: number): LonLat {
    return this.graph.point(key);
  }

  /** The documents of the cells around two points, read in one round, and
   * whether a walk may start near each: what walkAlong reads while its
   * drive is searched. */
  async ends(from: LonLat, to: LonLat, wheelchair: boolean): Promise<{ docs: number[]; near: boolean }> {
    const [a, b] = await Promise.all([this.graph.cellsAround(from, 0), this.graph.cellsAround(to, 0)]);
    await this.graph.load([...a, ...b]);
    const take = snapTo(wheelchair);
    return { docs: [...new Set([...a, ...b])], near: this.graph.nearest(from, a, take) !== null && this.graph.nearest(to, b, take) !== null };
  }

  /**
   * The line along a path, and each of its edges with its way's name and ref.
   * `keys` are the path's vertices and `via[i]` the place of the edge from
   * keys[i] to keys[i + 1] among the edges of keys[i]'s cell (`e`, a place
   * every EDGE numbers), as route gives them. Reads the line documents of the
   * vertices' cells it has not read, in one round (opening the line file
   * first, if route has not). Without a line file the line joins the
   * vertices straight and the names are null.
   * `edges[i].at` is where edge i starts in `line`.
   */
  async follow(keys: number[], via: number[]): Promise<{ line: LonLat[]; edges: WalkEdge[] }> {
    const unit = this.graph.unit;
    const lines = via.length ? await this.openLines() : null;
    if (lines) {
      // An edge's item is in one of its two ends' cells, so these are all.
      const want = [...new Set(keys.map((k) => Math.floor(k / unit)))].filter((d) => !this.lines.has(d));
      if (want.length) {
        this.otherRounds++;
        const texts = await lines.payloadSpan(want);
        want.forEach((d, i) => this.lines.set(d, JSON.parse(texts[i]) as LineDoc));
      }
    }
    // An edge's length in decimetres: its cost less what the cost adds.
    const dmAt = (e: Float64Array, j: number) => e[j + 2]! - e[j + 4]!;
    const line: LonLat[] = keys.length ? [this.point(keys[0])] : [];
    const edges: WalkEdge[] = [];
    for (let i = 0; i < via.length; i++) {
      const u = keys[i], v = keys[i + 1];
      const cell = this.cells.get(Math.floor(u / unit))!;
      const dm = dmAt(cell.e, via[i] * EDGE), flags = cell.e[via[i] * EDGE + 3]!;
      let name: string | null = null, ref: string | null = null;
      const at = line.length - 1;
      if (lines) {
        // The item is the edge from u, or else the edge's from v: 1 + its place
        // there, or 0 for the first from v to u of the same decimetres and
        // flags (build.ts).
        let doc = this.lines.get(Math.floor(u / unit))!, item = doc.l[via[i]], start = u;
        if (!Array.isArray(item)) {
          const dv = Math.floor(v / unit);
          doc = this.lines.get(dv)!;
          if (item) item = doc.l[item - 1];
          else {
            const c = this.cells.get(dv)!;
            let found = -1;
            for (let x = c.out.start(v % unit), xe = c.out.end(v % unit); x < xe; x++) {
              const j = c.out.at(x);
              if (c.e[j + 1] === u && dmAt(c.e, j) === dm && c.e[j + 3] === flags && Array.isArray(doc.l[j / EDGE])) {
                found = j;
                break;
              }
            }
            if (found < 0) throw new Error(`no edge from ${v} to ${u} of ${dm} decimetres in its cell`);
            item = doc.l[found / EDGE];
          }
          start = v;
        }
        const points = item as number[];
        const s = this.point(start);
        let x = Math.round(s[0] * 1e6), y = Math.round(s[1] * 1e6);
        const between: LonLat[] = [];
        for (let k = 2; k < points.length; k += 2) {
          x += points[k];
          y += points[k + 1];
          between.push([x / 1e6, y / 1e6]);
        }
        if (start !== u) between.reverse();
        for (const p of between) line.push(p);
        name = doc.w[points[0] ?? 0] || null;
        ref = doc.w[points[1] ?? 0] || null;
      }
      line.push(this.point(v));
      edges.push({ metres: dm / 10, flags, name, ref, at });
    }
    return { line, edges };
  }

  /**
   * The shortest walk between two points ([lon, lat]), from the vertex
   * nearest each where a walk may start: outdoors, on the main network, and
   * with `wheelchair` on an edge a wheelchair can take.
   *
   * A walk found has `keys` (its vertices) and `via` (its edges, as follow
   * takes them), and with `lines` (the default) `line` along the ways and
   * `edges`, read in one more round; without, `line` joins the vertices.
   * `search` is what the search alone read. Every result has the file's
   * `attribution` and `license`.
   */
  async route(from: LonLat, to: LonLat, { wheelchair = false, prefetch = "none", maxCells = 400, maxKm = 40, lines = true, within }: WalkSearchOptions = {}): Promise<WalkResult> {
    const credit = { attribution: this.attribution, license: this.license };
    if (metres(from[0], from[1], to[0], to[1]) > maxKm * 1000) {
      return { found: false, reason: `too far: over ${maxKm} km in a straight line`, rounds: this.rounds, cellsRead: this.cells.size, stats: { ...this.stats }, ...credit };
    }
    // The line file opens while the search runs, so that it costs no round.
    const opening = lines ? this.openLines() : null;
    opening?.catch(() => {}); // follow reports it, if it is needed
    const t0 = performance.now();
    // The ends' cells first, in one round and timed as their own phase; the
    // search then snaps among them without reading. maxCells counts them,
    // as the prototype did: the search is given what they leave.
    const before = this.cells.size;
    const ends = await this.ends(from, to, wheelchair);
    const t1 = lap(this.phases, "ends", t0);
    if (!ends.near) return { found: false, reason: "no path near a point", cellsRead: this.cells.size, rounds: this.rounds, stats: { ...this.stats }, ...credit };
    const r = await this.graph.route(from, to, {
      ...(wheelchair ? { rules: wheelchairRules } : {}),
      snapTo: snapTo(wheelchair),
      prefetch: prefetch === "ring",
      maxCells: Math.max(0, maxCells - (this.cells.size - before)),
      ...(within ? { within } : {}),
    });
    const t2 = lap(this.phases, "search", t1);
    const result: WalkResult = {
      found: r.found,
      expanded: r.expanded ?? 0,
      cellsRead: this.cells.size,
      rounds: this.rounds,
      stats: { ...this.stats },
      ...(r.ends ? { ends: r.ends } : {}),
      ...(r.snapped ? { snapped: r.snapped } : {}),
      ...credit,
    };
    if (!r.found) {
      // Said as the prototype said them: maxCells counting the ends' cells too.
      const reason = r.reason === "no vertex near an end" ? "no path near a point" : r.reason?.startsWith("gave up after ") ? `gave up after ${maxCells} cells` : r.reason;
      return { ...result, reason };
    }
    const keys = r.keys!;
    const walked: RouteEdge[] = r.edges!;
    // In decimetres, whole: what the cost adds is taken off it. The cost
    // said is the prototype's, metres with steps half as much again, not
    // the file's (which is rounded up where its points are, for the bound).
    let length = 0, steps = 0, indoor = 0, effort = 0;
    for (const e of walked) {
      const dm = e.cost - e.extra[1]!;
      length += dm;
      effort += e.extra[0]! & STEPS ? dm * 1.5 : dm;
      if (e.extra[0]! & STEPS) steps++;
      if (e.extra[0]! & INDOOR) indoor += dm;
    }
    const via = walked.map((e) => e.index / EDGE);
    const cost = effort / 10;
    const walk: WalkResult = { ...result, metres: Math.round(length / 10), cost: Math.round(cost), costExact: cost, steps, indoorMetres: Math.round(indoor / 10), keys, via };
    // The search's own reads, apart from the round for the line.
    walk.search = { rounds: this.rounds, bytes: this.index.stats.bytes, requests: this.index.stats.requests };
    if (!lines) {
      lap(this.phases, "detail", t2);
      return { ...walk, line: keys.map((k) => this.point(k)) };
    }
    const { line, edges } = await this.follow(keys, via);
    lap(this.phases, "detail", t2);
    return { ...walk, line, edges, rounds: this.rounds, stats: { ...this.stats } };
  }
}
