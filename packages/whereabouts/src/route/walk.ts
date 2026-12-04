// Walking routes over the cells pipeline/walk-route/build.ts writes, reading a
// cell's payload only when the search reaches it. Ported from the
// prototype's route.js, the same search over the same file; how the file
// holds the graph is in pipeline/walk-route/README.md and build.ts's header.
//
// A* in metres: an edge costs its length, steps half as much again, and with
// `wheelchair` an edge not for wheelchairs (steps without a ramp, or
// wheelchair=no) is not taken. The bound is the great-circle distance less
// half a metre: prepare.py rounds lengths up, so no edge is shorter than its
// chord, and the half metre covers the vertices' points being rounded to 1e-6°.
//
// `prefetch: "ring"` reads, whenever the search needs a cell it has not read,
// the eight cells around the one it is in as well, in the same round: more
// bytes, fewer rounds. Points more than `maxKm` (by default 40; Walk gives
// MAX_WALK_KM) apart in a straight line are refused before anything is read.
// A search that reaches `maxCells` cells gives up, so that two points the
// paths do not join cost a bounded number of reads rather than the whole
// file. With `within`, it enters only those cells (walk-corridor.ts).
//
// Once a path is found, its line along the ways and their names are read
// from the line documents of the cells its vertices are in, in one more
// round. They are in a file of their own (walk-lines.mokuji beside
// walk.mokuji), opened only when a walk asks for its line, while its search
// runs: the search itself reads no more for them, and a walk without its line
// reads nothing of that file. A line file not built against the walk file
// opened is refused. A result carries the file's credit (`attribution`,
// `license`), which is to be shown with it.

import { MokujiIndex, geohash } from "mokuji";
import type { OpenOptions } from "mokuji";
import { Groups, Heap, KeyMap, SlotHeap, attrs, cellSize, guessLines, lap, metres, packed } from "./shared.ts";
import type { FileSource, LonLat, Numbers, Phases, ReadStats } from "./shared.ts";

/** Bits of an edge's flags. */
export const STEPS = 1, NO_WHEELCHAIR = 2, INDOOR = 4;

/** A cell of the walk file, as read. */
export interface WalkCell {
  /** The cell, 5 or 6 characters. */
  g: string;
  /** Vertices as [lon * 1e6, lat * 1e6, snap bits]. */
  n: Numbers;
  /** Edges as [local from, to key, decimetres, flags]. */
  e: Numbers;
  /** The documents of the cells around it that have paths. */
  r: number[];
  /** A vertex's edges, by their offsets in `e`. */
  adj: Groups;
}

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

export class WalkGraph {
  index: MokujiIndex;
  precision: number;
  /** Where paths are few, a cell of this precision holds them. */
  coarse: number | null;
  size: { lon: number; lat: number };
  cells = new Map<number, WalkCell>();
  /** Where the line file is, if anywhere. */
  lineSource: LineSource;
  /** The line file, once open: document d is cell d's line document. */
  lineIndex: MokujiIndex | null = null;
  lineOpening: Promise<MokujiIndex | null> | undefined;
  lines = new Map<number, LineDoc>();
  /** Rounds of payload reads, after opening the file. */
  rounds = 0;
  /** What its searches spent, by phase. */
  phases: Phases = {};
  pending: Map<number, Promise<void>> | undefined;

  static async open(source: FileSource, { lines, ...options }: WalkGraphOpenOptions = {}): Promise<WalkGraph> {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    return new WalkGraph(index, { source: guessed ? guessLines(source) : lines, guessed, options });
  }

  constructor(index: MokujiIndex, lines: LineSource = { source: null }) {
    const a = attrs(index);
    if (!a["walk-route"]) throw new Error("not a walk-route file");
    this.index = index;
    this.precision = Number(a["geohash-precision"]);
    this.coarse = a["coarse-precision"] === undefined ? null : Number(a["coarse-precision"]);
    this.size = cellSize(this.precision);
    this.lineSource = lines;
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

  /** Documents of the cells holding these points (null for a cell with no paths). */
  async docsOf(points: LonLat[]): Promise<(number | null)[]> {
    const terms = points.map(([lon, lat]) => geohash(lat, lon, this.precision));
    if (this.coarse !== null) for (const [lon, lat] of points) terms.push(geohash(lat, lon, this.coarse));
    const entries = await this.index.exactMany(terms);
    const doc = (e: (typeof entries)[number] | undefined) => (e ? (e.inline ?? this.index.implied(e)).docs[0] : null);
    return points.map((_, i) => doc(entries[i]) ?? (this.coarse !== null ? doc(entries[points.length + i]) : null));
  }

  /**
   * Reads the cells of `docs` not read yet, and with them `extra` (for
   * `prefetch: "ring"`), in one round: a request per run of neighbouring
   * blocks, all at once.
   */
  async load(docs: (number | null)[], extra: (number | null)[] = []): Promise<void> {
    // A cell another search is reading is waited for, not read again.
    this.pending ??= new Map(); // doc → the read it is in
    const pending = this.pending;
    const missing = (ds: (number | null)[]) => ds.filter((d): d is number => d !== null && !this.cells.has(d));
    const needed = missing(docs);
    if (!needed.length) return;
    const fresh = [...new Set([...needed, ...missing(extra)])].filter((d) => !pending.has(d));
    if (fresh.length) {
      const read = this.read(fresh);
      for (const d of fresh) pending.set(d, read);
    }
    await Promise.all([...new Set(needed.map((d) => pending.get(d)))]);
  }

  async read(want: number[]): Promise<void> {
    this.rounds++;
    // A failed read is forgotten, so that the next search reads the cells
    // again rather than waiting on the failure (the prototype kept it).
    let texts: string[];
    const t = performance.now();
    try {
      texts = await this.index.payloadSpan(want);
    } finally {
      for (const d of want) this.pending!.delete(d);
    }
    const parse = lap(this.phases, "io", t);
    want.forEach((d, i) => {
      // Kept as typed arrays and Groups, as DriveGraph keeps its cells.
      const { g, n, e, r } = JSON.parse(texts[i]) as Omit<WalkCell, "n" | "e" | "adj"> & { n: number[]; e: number[] };
      this.cells.set(d, { g, n: packed(n), e: packed(e), r, adj: new Groups(e.length / 4, (j) => e[j * 4], (j) => j * 4) });
    });
    lap(this.phases, "parse", parse);
  }

  point(key: number): LonLat {
    const cell = this.cells.get(Math.floor(key / 65536))!;
    const i = (key % 65536) * 3;
    return [cell.n[i] / 1e6, cell.n[i + 1] / 1e6];
  }

  /**
   * The line along a path, and each of its edges with its way's name and ref.
   * `keys` are the path's vertices and `via[i]` the place of the edge from
   * keys[i] to keys[i + 1] among the edges of keys[i]'s cell (`e`, a place
   * every 4 numbers), as route and walkAmong give them. Reads the line
   * documents of the vertices' cells it has not read, in one round (opening
   * the line file first, if route has not). Without a line file the line
   * joins the vertices straight and the names are null.
   * `edges[i].at` is where edge i starts in `line`.
   */
  async follow(keys: number[], via: number[]): Promise<{ line: LonLat[]; edges: WalkEdge[] }> {
    const lines = via.length ? await this.openLines() : null;
    if (lines) {
      // An edge's item is in one of its two ends' cells, so these are all.
      const want = [...new Set(keys.map((k) => Math.floor(k / 65536)))].filter((d) => !this.lines.has(d));
      if (want.length) {
        this.rounds++;
        const texts = await lines.payloadSpan(want);
        want.forEach((d, i) => this.lines.set(d, JSON.parse(texts[i]) as LineDoc));
      }
    }
    const line: LonLat[] = keys.length ? [this.point(keys[0])] : [];
    const edges: WalkEdge[] = [];
    for (let i = 0; i < via.length; i++) {
      const u = keys[i], v = keys[i + 1];
      const cell = this.cells.get(Math.floor(u / 65536))!;
      const dm = cell.e[via[i] * 4 + 2], flags = cell.e[via[i] * 4 + 3];
      let name: string | null = null, ref: string | null = null;
      const at = line.length - 1;
      if (lines) {
        // The item is the edge from u, or else the edge's from v: 1 + its place
        // there, or 0 for the first from v to u of the same decimetres and
        // flags (build.ts).
        let doc = this.lines.get(Math.floor(u / 65536))!, item = doc.l[via[i]], start = u;
        if (!Array.isArray(item)) {
          const dv = Math.floor(v / 65536);
          doc = this.lines.get(dv)!;
          if (item) item = doc.l[item - 1];
          else {
            const c = this.cells.get(dv)!;
            const j = c.adj.get(v % 65536)!.find((j) => c.e[j + 1] === u && c.e[j + 2] === dm && c.e[j + 3] === flags && Array.isArray(doc.l[j / 4]));
            if (j === undefined) throw new Error(`no edge from ${v} to ${u} of ${dm} decimetres in its cell`);
            item = doc.l[j / 4];
          }
          start = v;
        }
        const points = item as number[];
        const c = this.cells.get(Math.floor(start / 65536))!, s = (start % 65536) * 3;
        let x = c.n[s], y = c.n[s + 1];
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

  /** The documents of a point's cell and the eight around it. */
  async block(lon: number, lat: number): Promise<(number | null)[] & { within?: Set<string> }> {
    const around: LonLat[] = [];
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) around.push([lon + dx * this.size.lon, lat + dy * this.size.lat]);
    const docs: (number | null)[] & { within?: Set<string> } = await this.docsOf(around);
    // The precision-6 cells themselves: a coarse cell is several kilometres
    // across, and a point should snap no further than it would without it.
    docs.within = new Set(around.map(([x, y]) => geohash(y, x, this.precision)));
    return docs;
  }

  /** The vertex nearest a point that a walk may start at, among the loaded cells of `docs` (in the cells of docs.within, if given). */
  nearest(lon: number, lat: number, docs: (number | null)[] & { within?: Set<string> }, bit: number): { key: number; m: number } | null {
    let best: { key: number; m: number } | null = null;
    for (const d of new Set(docs)) {
      if (d === null) continue;
      const cell = this.cells.get(d)!;
      const n = cell.n;
      const coarse = docs.within && cell.g.length < this.precision;
      for (let i = 0; i < n.length; i += 3) {
        if (!(n[i + 2] & bit)) continue;
        if (coarse && !docs.within!.has(geohash(n[i + 1] / 1e6, n[i] / 1e6, this.precision))) continue;
        const m = metres(lon, lat, n[i] / 1e6, n[i + 1] / 1e6);
        if (!best || m < best.m) best = { key: d * 65536 + i / 3, m };
      }
    }
    return best;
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
    // maxCells counts the cells read for this walk, from its ends' on: the
    // prototype opened the file afresh for each walk, and counted them all.
    const before = this.cells.size;
    if (metres(from[0], from[1], to[0], to[1]) > maxKm * 1000) {
      return { found: false, reason: `too far: over ${maxKm} km in a straight line`, rounds: this.rounds, cellsRead: this.cells.size, stats: { ...this.stats }, ...credit };
    }
    // The line file opens while the search runs, so that it costs no round.
    const opening = lines ? this.openLines() : null;
    opening?.catch(() => {}); // follow reports it, if it is needed
    const t0 = performance.now();
    // Both ends' blocks in one round: they often share cells.
    const [ba, bb] = await Promise.all([this.block(from[0], from[1]), this.block(to[0], to[1])]);
    await this.load([...ba, ...bb]);
    const t1 = lap(this.phases, "ends", t0);
    const bit = wheelchair ? 2 : 1;
    const a = this.nearest(from[0], from[1], ba, bit);
    const b = this.nearest(to[0], to[1], bb, bit);
    const base = { rounds: this.rounds, cellsRead: this.cells.size };
    if (!a || !b) return { found: false, reason: "no path near a point", ...base, stats: { ...this.stats }, ...credit };

    const goal = this.point(b.key);
    const cells = this.cells;
    const bound = (key: number) => {
      const n = cells.get(Math.floor(key / 65536))!.n, i = (key % 65536) * 3;
      return Math.max(0, metres(n[i] / 1e6, n[i + 1] / 1e6, goal[0], goal[1]) - 0.5);
    };
    // Each vertex met is numbered, by its key: its key, the least cost known
    // to it, and the edge it came by (the vertex before, the edge's metres,
    // flags and place in its cell; -1 before none).
    const ids = new KeyMap(1024);
    const vKey: number[] = [], vBest: number[] = [], vPrev: number[] = [], vM: number[] = [], vF: number[] = [], vJ: number[] = [];
    const idOf = (key: number) => {
      let id = ids.find(key);
      if (id < 0) {
        id = vKey.push(key) - 1;
        vBest.push(Infinity);
        vPrev.push(-1);
        vM.push(0);
        vF.push(0);
        vJ.push(0);
        ids.set(key, id);
      }
      return id;
    };
    const bestOf = (key: number) => {
      const id = ids.find(key);
      return id < 0 ? Infinity : vBest[id];
    };
    vBest[idOf(a.key)] = 0;
    // The heap, and its entries' parts by their slots: the cost so far and the vertex.
    const heap = new SlotHeap();
    const hG: number[] = [], hId: number[] = [];
    const push = (f: number, g: number, id: number) => {
      const slot = heap.push(f);
      hG[slot] = g;
      hId[slot] = id;
    };
    push(bound(a.key), 0, ids.find(a.key));
    // A vertex's edges that would improve on what is known, before any cell
    // is read: where to, the cost, metres, flags and place, used again for each.
    const bNext: number[] = [], bNg: number[] = [], bM: number[] = [], bF: number[] = [], bJ: number[] = [];
    const docs: number[] = [];
    let expanded = 0;
    let found = false;
    let reason = "not connected";
    while (heap.size) {
      const slot = heap.pop();
      const g = hG[slot], id = hId[slot];
      if (g > vBest[id]) continue;
      const key = vKey[id];
      if (key === b.key) {
        found = true;
        break;
      }
      expanded++;
      const cell = cells.get(Math.floor(key / 65536))!;
      const e = cell.e, adj = cell.adj, place = key % 65536;
      let nb = 0, missing = false;
      for (let x = adj.start(place), xe = adj.end(place); x < xe; x++) {
        const j = adj.at(x);
        const f = e[j + 3];
        if (wheelchair && f & NO_WHEELCHAIR) continue;
        const m = e[j + 2] / 10;
        const ng = g + (f & STEPS ? m * 1.5 : m);
        const next = e[j + 1];
        if (within && !within.has(Math.floor(next / 65536))) continue;
        if (!(ng < bestOf(next))) continue;
        bNext[nb] = next;
        bNg[nb] = ng;
        bM[nb] = m;
        bF[nb] = f;
        bJ[nb] = j / 4;
        nb++;
        if (!cells.has(Math.floor(next / 65536))) missing = true;
      }
      if (!nb) continue;
      // Most vertices need no cell read: load() would read none (and only wait a microtask).
      if (missing) {
        docs.length = 0;
        for (let x = 0; x < nb; x++) docs.push(Math.floor(bNext[x] / 65536));
        await this.load(docs, prefetch === "ring" ? cell.r : []);
      }
      if (cells.size - before > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (let x = 0; x < nb; x++) {
        const next = bNext[x], ng = bNg[x];
        const to = idOf(next);
        if (ng >= vBest[to]) continue;
        vBest[to] = ng;
        vPrev[to] = id;
        vM[to] = bM[x];
        vF[to] = bF[x];
        vJ[to] = bJ[x];
        push(ng + bound(next), ng, to);
      }
    }
    const t2 = lap(this.phases, "search", t1);
    const result: WalkResult = { found, expanded, cellsRead: this.cells.size, rounds: this.rounds, stats: { ...this.stats }, ends: [a.key, b.key], snapped: [a.m, b.m], ...credit };
    if (!found) return { ...result, reason };
    const path = [b.key], via: number[] = [];
    let length = 0, steps = 0, indoor = 0;
    const goalId = ids.find(b.key);
    for (let v = goalId; vPrev[v] >= 0; v = vPrev[v]) {
      length += vM[v];
      if (vF[v] & STEPS) steps++;
      if (vF[v] & INDOOR) indoor += vM[v];
      path.push(vKey[vPrev[v]]);
      via.push(vJ[v]);
    }
    path.reverse();
    via.reverse();
    const cost = vBest[goalId];
    const walk: WalkResult = { ...result, metres: Math.round(length), cost: Math.round(cost), costExact: cost, steps, indoorMetres: Math.round(indoor), keys: path, via };
    // The search's own reads, apart from the round for the line.
    walk.search = { rounds: this.rounds, bytes: this.index.stats.bytes, requests: this.index.stats.requests };
    if (!lines) {
      const line = path.map((k) => this.point(k));
      lap(this.phases, "detail", t2);
      return { ...walk, line };
    }
    const { line, edges } = await this.follow(path, via);
    lap(this.phases, "detail", t2);
    return { ...walk, line, edges, rounds: this.rounds, stats: { ...this.stats } };
  }

  /**
   * Walks from one point to each of several ([lon, lat]), in one Dijkstra
   * from the first: for each target, its metres (snapping included) and line,
   * or null when that is more than `maxMetres` or it is not joined. The search
   * stops at a cost of 1.5 × maxMetres, past which no walk can be within it
   * (steps cost 1.5 times their length). It reads the eight cells around each
   * it needs, as route's `prefetch: "ring"`. Walking is the same both ways, so
   * this is also the walks from each target to the point.
   *
   * `line` joins the vertices straight, so that the walks to every target
   * cost no more reads; `follow(keys, via)` gives the line along the ways and
   * the names for the walks that are kept.
   */
  async walkAmong(
    from: LonLat,
    targets: LonLat[],
    { wheelchair = false, maxMetres = 2000 }: { wheelchair?: boolean; maxMetres?: number } = {},
  ): Promise<({ metres: number; line: LonLat[]; keys: number[]; via: number[] } | null)[]> {
    const blocks = await Promise.all([from, ...targets].map(([lon, lat]) => this.block(lon, lat)));
    await this.load(blocks.flat());
    const bit = wheelchair ? 2 : 1;
    const a = this.nearest(from[0], from[1], blocks[0], bit);
    if (!a) return targets.map(() => null);
    const ends = targets.map(([lon, lat], i) => this.nearest(lon, lat, blocks[i + 1], bit));
    const wanted = new Map<number, number[]>();
    ends.forEach((e, i) => {
      if (e) {
        if (!wanted.has(e.key)) wanted.set(e.key, []);
        wanted.get(e.key)!.push(i);
      }
    });
    const best = new Map([[a.key, 0]]);
    const length = new Map([[a.key, 0]]);
    const prev = new Map<number, [number, number]>();
    const heap = new Heap<[number, number, number]>();
    heap.push([0, 0, a.key]);
    const settled = new Set<number>();
    let left = wanted.size;
    while (heap.size && left) {
      const [, g, key] = heap.pop();
      if (g > best.get(key)! || settled.has(key)) continue;
      settled.add(key);
      if (wanted.has(key)) left--;
      if (g > maxMetres * 1.5) break;
      const cell = this.cells.get(Math.floor(key / 65536))!;
      const e = cell.e;
      const better: { next: number; ng: number; m: number; j: number }[] = [];
      for (const j of cell.adj.get(key % 65536) ?? []) {
        const f = e[j + 3];
        if (wheelchair && f & NO_WHEELCHAIR) continue;
        const m = e[j + 2] / 10;
        const ng = g + (f & STEPS ? m * 1.5 : m);
        if (ng < (best.get(e[j + 1]) ?? Infinity)) better.push({ next: e[j + 1], ng, m, j: j / 4 });
      }
      if (!better.length) continue;
      await this.load(better.map((x) => Math.floor(x.next / 65536)), cell.r);
      for (const { next, ng, m, j } of better) {
        if (ng >= (best.get(next) ?? Infinity)) continue;
        best.set(next, ng);
        length.set(next, length.get(key)! + m);
        prev.set(next, [key, j]);
        heap.push([ng, ng, next]);
      }
    }
    return ends.map((e) => {
      if (!e || !settled.has(e.key)) return null;
      // The walk to the vertex, and on to the point itself.
      const total = length.get(e.key)! + a.m + e.m;
      if (total > maxMetres) return null;
      const keys = [e.key], via: number[] = [];
      for (let k = e.key; prev.has(k); k = prev.get(k)![0]) {
        keys.push(prev.get(k)![0]);
        via.push(prev.get(k)![1]);
      }
      keys.reverse();
      via.reverse();
      return { metres: Math.round(total), line: keys.map((k) => this.point(k)), keys, via };
    });
  }
}
