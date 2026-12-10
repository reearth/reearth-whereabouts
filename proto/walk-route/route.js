// Walking routes over the cells pipeline/walk-route/build.ts writes, reading a cell's payload
// only when the search reaches it. Runs in Node and in the page.
//
// A* in metres: an edge costs its length, steps half as much again, and with
// `wheelchair` an edge not for wheelchairs (steps without a ramp, or
// wheelchair=no) is not taken. The bound is the great-circle distance less
// half a metre: prepare.py rounds lengths up, so no edge is shorter than its
// chord, and the half metre covers the vertices' points being rounded to 1e-6°.
//
// `prefetch: "ring"` reads, whenever the search needs a cell it has not read,
// the eight cells around the one it is in as well, in the same round: more
// bytes, fewer rounds. Points more than `maxKm` (20) apart in a straight
// line are refused before anything is read: walks that long are not offered.
// A search that reaches `maxCells` cells gives up, so
// that two points the paths do not join cost a bounded number of reads
// rather than the whole file.
//
// Once a path is found, its line along the ways and their names are read
// from the line documents of the cells its vertices are in, in one more
// round. They are in a file of their own (walk-lines.mokuji beside
// walk.mokuji, build.ts), opened only when a walk asks for its line, while
// its search runs: the search itself reads no more for them, and a walk
// without its line reads nothing of that file. A line file not built against
// the walk file opened is refused. A result carries the file's credit
// (`attribution`, `license`), which is to be shown with it.

import { MokujiIndex, geohash } from "mokuji";

const STEPS = 1, NO_WHEELCHAIR = 2, INDOOR = 4;
const rad = Math.PI / 180;
function metres(lon1, lat1, lon2, lat2) {
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

// The size of a cell at a precision, in degrees (geohash alternates bits,
// longitude first).
function cellSize(precision) {
  const bits = precision * 5;
  return { lon: 360 / 2 ** Math.ceil(bits / 2), lat: 180 / 2 ** Math.floor(bits / 2) };
}

export class WalkGraph {
  /**
   * @param {string | Blob | import("mokuji").Source} source the walk file
   * @param {{ lines?: string | Blob | import("mokuji").Source | null }} options
   *   `lines`, the line file; for a URL it defaults to the URL with
   *   ".mokuji" as "-lines.mokuji", and a line file not found there gives
   *   straight lines without names. null, or a Blob or Source without
   *   `lines`, reads no line file.
   */
  static async open(source, { lines, ...options } = {}) {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    if (guessed) lines = typeof source === "string" && /\.mokuji(?=$|[?#])/.test(source) ? source.replace(/\.mokuji(?=$|[?#])/, "-lines.mokuji") : null;
    return new WalkGraph(index, { source: lines, guessed, options });
  }

  constructor(index, lines = { source: null }) {
    if (!index.attrs?.["walk-route"]) throw new Error("not a walk-route file");
    // walk-route 3 is graph-cells (pipeline/walk-route/build.ts), which the
    // package reads and this does not: refused, rather than no path near any point.
    if (Number(index.attrs["walk-route"]) >= 3) throw new Error("a walk file of walk-route 3 (graph-cells): this prototype reads 2");
    this.index = index;
    this.precision = Number(index.attrs["geohash-precision"]);
    // Where paths are few, a cell of this precision holds them (build.ts).
    this.coarse = index.attrs["coarse-precision"] === undefined ? null : Number(index.attrs["coarse-precision"]);
    this.size = cellSize(this.precision);
    this.cells = new Map(); // doc → { g, n, e, r, adj }
    this.lineSource = lines; // where the line file is, if anywhere
    this.lineIndex = null; // the line file, once open: document d is cell d's line document
    this.lines = new Map(); // doc → { l, w }
    this.rounds = 0; // rounds of payload reads, after opening the file
  }

  /** What was read, from both files. */
  get stats() {
    const s = { ...this.index.stats };
    if (this.lineIndex) {
      s.requests += this.lineIndex.stats.requests;
      s.bytes += this.lineIndex.stats.bytes;
    }
    return s;
  }

  /** The line file, opened once, or null where there is none. */
  openLines() {
    const { source, guessed, options } = this.lineSource;
    if (source === null || source === undefined) return Promise.resolve(null);
    this.lineOpening ??= MokujiIndex.open(source, options).then(
      (ix) => {
        if (!ix.attrs?.["walk-lines"]) throw new Error("not a walk-lines file");
        if (!this.index.digest || !ix.boundTo(this.index)) throw new Error("this line file was not built against this walk file: build them again together");
        return (this.lineIndex = ix);
      },
      (e) => {
        // None beside the walk file; any other failure is reported.
        if (guessed && /\bstatus 404\b/.test(String(e?.message))) return null;
        throw e;
      },
    );
    return this.lineOpening;
  }
  get attribution() { return this.index.attribution; }
  get license() { return this.index.license; }

  /** Documents of the cells holding these points (null for a cell with no paths). */
  async docsOf(points) {
    const terms = points.map(([lon, lat]) => geohash(lat, lon, this.precision));
    if (this.coarse !== null) for (const [lon, lat] of points) terms.push(geohash(lat, lon, this.coarse));
    const entries = await this.index.exactMany(terms);
    const doc = (e) => (e ? (e.inline ?? this.index.implied(e)).docs[0] : null);
    return points.map((_, i) => doc(entries[i]) ?? (this.coarse !== null ? doc(entries[points.length + i]) : null));
  }

  /**
   * Reads the cells of `docs` not read yet, and with them `extra` (for
   * `prefetch: "ring"`), in one round: a request per run of neighbouring
   * blocks, all at once.
   */
  async load(docs, extra = []) {
    // A cell another search is reading is waited for, not read again.
    this.pending ??= new Map(); // doc → the read it is in
    const missing = (ds) => ds.filter((d) => d !== null && !this.cells.has(d));
    const needed = missing(docs);
    if (!needed.length) return;
    const fresh = [...new Set([...needed, ...missing(extra)])].filter((d) => !this.pending.has(d));
    if (fresh.length) {
      const read = this.read(fresh);
      for (const d of fresh) this.pending.set(d, read);
    }
    await Promise.all([...new Set(needed.map((d) => this.pending.get(d)))]);
  }

  async read(want) {
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    for (const d of want) this.pending.delete(d);
    want.forEach((d, i) => {
      const cell = JSON.parse(texts[i]);
      const adj = new Map();
      for (let j = 0; j < cell.e.length; j += 4) {
        if (!adj.has(cell.e[j])) adj.set(cell.e[j], []);
        adj.get(cell.e[j]).push(j);
      }
      cell.adj = adj;
      this.cells.set(d, cell);
    });
  }

  point(key) {
    const cell = this.cells.get(Math.floor(key / 65536));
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
  async follow(keys, via) {
    const lines = via.length ? await this.openLines() : null;
    if (lines) {
      // An edge's item is in one of its two ends' cells, so these are all.
      const want = [...new Set(keys.map((k) => Math.floor(k / 65536)))].filter((d) => !this.lines.has(d));
      if (want.length) {
        this.rounds++;
        const texts = await lines.payloadSpan(want);
        want.forEach((d, i) => this.lines.set(d, JSON.parse(texts[i])));
      }
    }
    const line = keys.length ? [this.point(keys[0])] : [];
    const edges = [];
    for (let i = 0; i < via.length; i++) {
      const u = keys[i], v = keys[i + 1];
      const cell = this.cells.get(Math.floor(u / 65536));
      const dm = cell.e[via[i] * 4 + 2], flags = cell.e[via[i] * 4 + 3];
      let name = null, ref = null;
      const at = line.length - 1;
      if (lines) {
        // The item is the edge from u, or else the edge's from v: 1 + its place
        // there, or 0 for the first from v to u of the same decimetres and
        // flags (build.ts).
        let doc = this.lines.get(Math.floor(u / 65536)), item = doc.l[via[i]], start = u;
        if (!Array.isArray(item)) {
          const dv = Math.floor(v / 65536);
          doc = this.lines.get(dv);
          if (item) item = doc.l[item - 1];
          else {
            const c = this.cells.get(dv);
            const j = c.adj.get(v % 65536).find((j) => c.e[j + 1] === u && c.e[j + 2] === dm && c.e[j + 3] === flags && Array.isArray(doc.l[j / 4]));
            if (j === undefined) throw new Error(`no edge from ${v} to ${u} of ${dm} decimetres in its cell`);
            item = doc.l[j / 4];
          }
          start = v;
        }
        const c = this.cells.get(Math.floor(start / 65536)), s = (start % 65536) * 3;
        let x = c.n[s], y = c.n[s + 1];
        const between = [];
        for (let k = 2; k < item.length; k += 2) {
          x += item[k];
          y += item[k + 1];
          between.push([x / 1e6, y / 1e6]);
        }
        if (start !== u) between.reverse();
        for (const p of between) line.push(p);
        name = doc.w[item[0] ?? 0] || null;
        ref = doc.w[item[1] ?? 0] || null;
      }
      line.push(this.point(v));
      edges.push({ metres: dm / 10, flags, name, ref, at });
    }
    return { line, edges };
  }

  /** The documents of a point's cell and the eight around it. */
  async block(lon, lat) {
    const around = [];
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) around.push([lon + dx * this.size.lon, lat + dy * this.size.lat]);
    const docs = await this.docsOf(around);
    // The precision-6 cells themselves: a coarse cell is several kilometres
    // across, and a point should snap no further than it would without it.
    docs.within = new Set(around.map(([x, y]) => geohash(y, x, this.precision)));
    return docs;
  }

  /** The vertex nearest a point that a walk may start at, among the loaded cells of `docs` (in the cells of docs.within, if given). */
  nearest(lon, lat, docs, bit) {
    let best = null;
    for (const d of new Set(docs)) {
      if (d === null) continue;
      const cell = this.cells.get(d);
      const n = cell.n;
      const coarse = docs.within && cell.g.length < this.precision;
      for (let i = 0; i < n.length; i += 3) {
        if (!(n[i + 2] & bit)) continue;
        if (coarse && !docs.within.has(geohash(n[i + 1] / 1e6, n[i] / 1e6, this.precision))) continue;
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
  async route(from, to, { wheelchair = false, prefetch = "none", maxCells = 400, maxKm = 20, lines = true } = {}) {
    const credit = { attribution: this.attribution, license: this.license };
    if (metres(from[0], from[1], to[0], to[1]) > maxKm * 1000) {
      return { found: false, reason: `too far: over ${maxKm} km in a straight line`, rounds: this.rounds, cellsRead: this.cells.size, stats: { ...this.stats }, ...credit };
    }
    // The line file opens while the search runs, so that it costs no round.
    const opening = lines ? this.openLines() : null;
    opening?.catch(() => {}); // follow reports it, if it is needed
    // Both ends' blocks in one round: they often share cells.
    const [ba, bb] = await Promise.all([this.block(from[0], from[1]), this.block(to[0], to[1])]);
    await this.load([...ba, ...bb]);
    const bit = wheelchair ? 2 : 1;
    const a = this.nearest(from[0], from[1], ba, bit);
    const b = this.nearest(to[0], to[1], bb, bit);
    const base = { rounds: this.rounds, cellsRead: this.cells.size };
    if (!a || !b) return { found: false, reason: "no path near a point", ...base, stats: { ...this.stats }, ...credit };

    const goal = this.point(b.key);
    const bound = (key) => { const p = this.point(key); return Math.max(0, metres(p[0], p[1], goal[0], goal[1]) - 0.5); };
    const best = new Map([[a.key, 0]]);
    const prev = new Map();
    const heap = new Heap();
    heap.push([bound(a.key), 0, a.key]);
    let expanded = 0;
    let found = false;
    let reason = "not connected";
    while (heap.size) {
      const [, g, key] = heap.pop();
      if (g > best.get(key)) continue;
      if (key === b.key) { found = true; break; }
      expanded++;
      const cell = this.cells.get(Math.floor(key / 65536));
      const e = cell.e;
      // The edges that would improve on what is known, before any cell is read.
      const better = [];
      for (const j of cell.adj.get(key % 65536) ?? []) {
        const f = e[j + 3];
        if (wheelchair && f & NO_WHEELCHAIR) continue;
        const m = e[j + 2] / 10;
        const ng = g + (f & STEPS ? m * 1.5 : m);
        const next = e[j + 1];
        if (ng < (best.get(next) ?? Infinity)) better.push({ next, ng, m, f, j: j / 4 });
      }
      if (!better.length) continue;
      await this.load(better.map((x) => Math.floor(x.next / 65536)), prefetch === "ring" ? cell.r : []);
      if (this.cells.size > maxCells) { reason = `gave up after ${maxCells} cells`; break; }
      for (const { next, ng, m, f, j } of better) {
        if (ng >= (best.get(next) ?? Infinity)) continue;
        best.set(next, ng);
        prev.set(next, { key, m, f, j });
        heap.push([ng + bound(next), ng, next]);
      }
    }
    const result = { found, expanded, cellsRead: this.cells.size, rounds: this.rounds, stats: { ...this.stats }, ends: [a.key, b.key], snapped: [a.m, b.m], ...credit };
    if (!found) return { ...result, reason };
    const path = [b.key], via = [];
    let length = 0, steps = 0, indoor = 0;
    for (let k = b.key; prev.has(k); k = prev.get(k).key) {
      const p = prev.get(k);
      length += p.m;
      if (p.f & STEPS) steps++;
      if (p.f & INDOOR) indoor += p.m;
      path.push(p.key);
      via.push(p.j);
    }
    path.reverse();
    via.reverse();
    const cost = best.get(b.key);
    const walk = { ...result, metres: Math.round(length), cost: Math.round(cost), costExact: cost, steps, indoorMetres: Math.round(indoor), keys: path, via };
    // The search's own reads, apart from the round for the line.
    walk.search = { rounds: this.rounds, bytes: this.index.stats.bytes, requests: this.index.stats.requests };
    if (!lines) return { ...walk, line: path.map((k) => this.point(k)) };
    const { line, edges } = await this.follow(path, via);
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
  async walkAmong(from, targets, { wheelchair = false, maxMetres = 2000 } = {}) {
    const blocks = await Promise.all([from, ...targets].map(([lon, lat]) => this.block(lon, lat)));
    await this.load(blocks.flat());
    const bit = wheelchair ? 2 : 1;
    const a = this.nearest(from[0], from[1], blocks[0], bit);
    if (!a) return targets.map(() => null);
    const ends = targets.map(([lon, lat], i) => this.nearest(lon, lat, blocks[i + 1], bit));
    const wanted = new Map();
    ends.forEach((e, i) => { if (e) { if (!wanted.has(e.key)) wanted.set(e.key, []); wanted.get(e.key).push(i); } });
    const best = new Map([[a.key, 0]]);
    const length = new Map([[a.key, 0]]);
    const prev = new Map();
    const heap = new Heap();
    heap.push([0, 0, a.key]);
    const settled = new Set();
    let left = wanted.size;
    while (heap.size && left) {
      const [, g, key] = heap.pop();
      if (g > best.get(key) || settled.has(key)) continue;
      settled.add(key);
      if (wanted.has(key)) left--;
      if (g > maxMetres * 1.5) break;
      const cell = this.cells.get(Math.floor(key / 65536));
      const e = cell.e;
      const better = [];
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
        length.set(next, length.get(key) + m);
        prev.set(next, [key, j]);
        heap.push([ng, ng, next]);
      }
    }
    return ends.map((e) => {
      if (!e || !settled.has(e.key)) return null;
      // The walk to the vertex, and on to the point itself.
      const total = length.get(e.key) + a.m + e.m;
      if (total > maxMetres) return null;
      const keys = [e.key], via = [];
      for (let k = e.key; prev.has(k); k = prev.get(k)[0]) {
        keys.push(prev.get(k)[0]);
        via.push(prev.get(k)[1]);
      }
      keys.reverse();
      via.reverse();
      return { metres: Math.round(total), line: keys.map((k) => this.point(k)), keys, via };
    });
  }
}
