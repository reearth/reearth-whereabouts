// Driving routes over the three levels pipeline/drive-route/build.ts writes, reading a cell when
// the search first needs it. Runs in Node and in the page.
//
// A* in tenths of a second over (vertex, level) states, bounded by the
// straight line at the file's fastest edge, less 1%: the line is measured on
// a sphere and the roads on the spheroid, which differ by up to 0.3% here. Near the two ends every level is
// searched; farther out, the search keeps to the roads of higher levels:
// level 2 (streets) within `radius[2]` metres of an end, level 1 within
// `radius[1]`, level 0 everywhere. A state at a level it may not use here
// only climbs. This is Valhalla's hierarchy, and like it, not exact: a route
// that would leave the main roads far from both ends is not found that way.
// Because the radii say where each level may be used, every street and
// main-road cell the search may need is known before it starts, and read in
// one round with the cells the ends snap in; only level 0 is read as the
// search reaches it (with the eight around it, when reached from level 0).
// The radii are measured from the points asked for, for the cells read and
// for the edges used alike. If no route is found, the search runs again with the
// radii tripled. With every radius infinite (`flat`), every cell is read as
// the search reaches it, as A* over the whole graph.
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
// expanded. With `motorways: false`, the edges the file marks as on a
// motorway are not driven: a drive by ordinary roads alone.
//
// Once a drive is found, its line along the roads, the names of the roads
// and the junctions it passes are read from the line file
// (drive-lines.mokuji, build.ts), in one round, for the path's pieces alone.
// The line file is opened on the first drive that wants them, while the
// search runs, and refused unless it is bound to this drive file;
// `detail: false` reads nothing of it. The search never reads it.


import { MokujiIndex, geohash } from "mokuji";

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

const JUNCTION_KINDS = ["signals", "motorway_junction", "junction"];

function cellSize(precision) {
  const bits = precision * 5;
  return { lon: 360 / 2 ** Math.ceil(bits / 2), lat: 180 / 2 ** Math.floor(bits / 2) };
}

export class DriveGraph {
  /**
   * @param {string | Blob | import("mokuji").Source} source
   * `options.lines`: the line file's source. By default, for a URL or path
   * whose name ends in .mokuji, the same with "-lines" before it, and none
   * there (404) is no line; a Blob or Source has to be given its line file.
   * null reads none: drives come without their line, roads and junctions.
   * The other options are the line file's too.
   */
  static async open(source, { lines, ...options } = {}) {
    const index = await MokujiIndex.open(source, { residentDictionary: true, ...options });
    const guessed = lines === undefined;
    if (guessed) lines = typeof source === "string" && /\.mokuji(?=$|[?#])/.test(source) ? source.replace(/\.mokuji(?=$|[?#])/, "-lines.mokuji") : null;
    return new DriveGraph(index, { source: lines, guessed, options });
  }

  constructor(index, lines = { source: null }) {
    if (!index.attrs?.["drive-route"]) throw new Error("not a drive-route file");
    this.index = index;
    this.precisions = index.attrs["geohash-precisions"].map(Number);
    this.unit = 2 ** Number(index.attrs["local-bits"]);
    this.maxSpeed = Number(index.attrs["max-speed-mps-x1000"]) / 1000; // metres a second
    // Off motorways, the fastest edge left (files before it have none: the fastest of all).
    const off = index.attrs["max-speed-off-motorways-mps-x1000"];
    this.maxSpeedOff = off === undefined ? this.maxSpeed : Number(off) / 1000;
    // Off motorways, a vertex a car may start or end at is bit 4 (files before it have none: bit 1).
    this.offFlag = off === undefined ? 1 : 4;
    this.cells = new Map(); // doc → { level, n, e, u, t, m, r, out, ban, multi, up }
    // Documents are in term order and terms begin with the level, so each
    // level is a run of documents, starting where `level-starts` says.
    this.levelStarts = index.attrs["level-starts"].map(Number);
    this.rounds = 0;
    // A drive file from before the line file held its geometry documents
    // after the cells ("geo-start"); it is read without them.
    this.linesSource = index.attrs["geo-start"] === undefined ? lines : { source: null };
    this.linesIndex = null; // the line file, once open
    this.linesOpening = null;
  }

  /**
   * The line file, opened once, and only if it is bound to this drive file;
   * null where there is none. A failed read is tried again on the next drive.
   */
  openLines() {
    const { source, guessed, options } = this.linesSource;
    if (source === null || source === undefined) return Promise.resolve(null);
    this.linesOpening ??= MokujiIndex.open(source, options).then(
      (lines) => {
        if (!lines.attrs?.["drive-lines"] || lines.attrs["geo-chunk"] === undefined) throw new Error("not a drive-lines file");
        if (!this.index.digest || !lines.boundTo(this.index)) throw new Error("this line file was not built with this drive.mokuji: build them again together");
        return (this.linesIndex = lines);
      },
      (e) => {
        // None beside the drive file; any other failure is reported.
        if (guessed && /\bstatus 404\b/.test(String(e?.message))) return null;
        this.linesOpening = null;
        throw e;
      },
    );
    return this.linesOpening;
  }

  /** The credit and license a result carries: the file's own. */
  get credit() { return { attribution: this.index.attribution ?? null, license: this.index.license ?? null }; }

  /** What was read, of the drive file and of the line file (linesBytes) once it is open. */
  get stats() {
    const a = this.index.stats, b = this.linesIndex?.stats;
    return b ? { ...a, requests: a.requests + b.requests, bytes: a.bytes + b.bytes, linesBytes: b.bytes } : { ...a, linesBytes: 0 };
  }
  get attribution() { return this.index.attribution; }
  get license() { return this.index.license; }
  /** Whether there is a line file to read (drive files from before it have none). */
  get hasDetail() { return this.linesSource.source !== null && this.linesSource.source !== undefined && this.index.attrs["geo-chunk"] !== undefined; }

  /** A key's place in the run of all the cells' vertices, which says its geometry document and its place there; from its cell (which has to be read). */
  geoPosOf(owner) {
    const cell = this.cells.get(Math.floor(owner / this.unit));
    if (!cell || cell.g === undefined) return null;
    return cell.g + (owner % this.unit);
  }

  /**
   * The line, roads and junctions of a path, read from the geometry
   * documents in one round. `pieces` are the path's edges in order, each
   * { from, to, dm, a, b, pos }: its keys (at its level), decimetres, the
   * points of its two ends as [lon, lat], and its owner's (the end with the
   * smaller key) place in the run of the cells' vertices (geoPosOf), or
   * null. Counts a round on `counter`.
   */
  async detail(pieces, counter = this) {
    const lines = await this.openLines();
    if (!lines) return null;
    const chunk = Number(lines.attrs["geo-chunk"]);
    for (const x of pieces) x.doc = x.pos === null || x.pos === undefined || x.pos < 0 ? null : Math.floor(x.pos / chunk);
    const docs = [...new Set(pieces.map((x) => x.doc).filter((d) => d !== null))];
    const bytesBefore = lines.stats.bytes;
    const read = new Map();
    if (docs.length) {
      counter.rounds++;
      const texts = await lines.payloadSpan(docs);
      docs.forEach((d, i) => {
        const { p, w, j, s } = JSON.parse(texts[i]);
        const byEnds = new Map();
        for (const rec of p) {
          const k = `${rec[0]}:${rec[1]}`;
          if (!byEnds.has(k)) byEnds.set(k, []);
          byEnds.get(k).push(rec);
        }
        const names = new Map();
        for (let x = 0; x < j.length; x += 3) names.set(j[x], { name: s[j[x + 1]], kind: JUNCTION_KINDS[j[x + 2]] });
        const roads = w.map((r) => {
          const routes = [];
          for (let x = 1; x < r.length; x += 3) routes.push({ name: s[r[x]] ?? null, network: s[r[x + 1]] ?? null, ref: s[r[x + 2]] ?? null });
          return { name: s[r[0]] ?? null, routes };
        });
        read.set(d, { byEnds, names, roads });
      });
    }
    const geometry = [];
    const steps = [];
    const junctions = [];
    let unmatched = 0;
    const at = (pt) => {
      const last = geometry[geometry.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) geometry.push(pt);
      return geometry.length - 1;
    };
    // A junction of several vertices (a divided road's, each named) is passed once.
    const junctionAt = (doc, key, i) => {
      const jn = doc?.names.get(key);
      const last = junctions[junctions.length - 1];
      if (jn && !(last && last.name === jn.name)) junctions.push({ ...jn, at: i });
    };
    for (const x of pieces) {
      const owner = Math.min(x.from, x.to);
      const doc = read.get(x.doc);
      const recs = doc ? doc.byEnds.get(`${x.pos % chunk}:${Math.max(x.from, x.to) - owner}`) ?? [] : [];
      // Two pieces between the same two vertices are told apart by their length.
      const rec = recs.find((r) => r[2] === x.dm);
      const start = at(x.a);
      junctionAt(doc, x.from, start);
      let road = null;
      if (rec) {
        // The points from the owner, as integers; reversed when driven from the other end.
        const o = owner === x.from ? x.a : x.b;
        let px = Math.round(o[0] * 1e6), py = Math.round(o[1] * 1e6);
        const inner = [];
        for (let q = 4; q < rec.length; q += 2) {
          px += rec[q];
          py += rec[q + 1];
          inner.push([px / 1e6, py / 1e6]);
        }
        if (owner !== x.from) inner.reverse();
        for (const pt of inner) at(pt);
        road = rec[3] >= 0 ? doc.roads[rec[3]] : null;
      } else unmatched++;
      const end = at(x.b);
      junctionAt(doc, x.to, end);
      steps.push({ keys: [x.from, x.to], dm: x.dm, line: [start, end], name: road?.name ?? null, routes: road?.routes ?? [] });
    }
    // Consecutive steps on one road, with its name and numbers, as one.
    const roads = [];
    for (const st of steps) {
      const last = roads[roads.length - 1];
      const same = last && last.name === st.name && JSON.stringify(last.routes) === JSON.stringify(st.routes);
      if (same) {
        last.dm += st.dm;
        last.line[1] = st.line[1];
      } else roads.push({ name: st.name, routes: st.routes, dm: st.dm, line: [...st.line] });
    }
    for (const r of roads) {
      r.km = +(r.dm / 10000).toFixed(2);
      delete r.dm;
    }
    return { geometry, steps, roads, junctions, unmatched, geoDocsRead: docs.length, detailBytes: lines.stats.bytes - bytesBefore };
  }

  async docsOf(level, points) {
    const p = this.precisions[level];
    const entries = await this.index.exactMany(points.map(([lon, lat]) => `${level}${geohash(lat, lon, p)}`));
    return entries.map((e) => (e ? (e.inline ?? this.index.implied(e)).docs[0] : null));
  }

  async load(docs, extra = []) {
    const missing = (ds) => ds.filter((d) => d !== null && !this.cells.has(d));
    if (!missing(docs).length) return;
    const want = [...new Set([...missing(docs), ...missing(extra)])];
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    want.forEach((d, i) => {
      const cell = JSON.parse(texts[i]);
      cell.level = this.levelOfDoc(d);
      cell.out = new Map();
      for (let j = 0; j < cell.e.length; j += 5) {
        if (!cell.out.has(cell.e[j])) cell.out.set(cell.e[j], []);
        cell.out.get(cell.e[j]).push(j);
      }
      cell.ban = new Map(); // local → "from,to" of the turns not to make there
      for (let j = 0; j < cell.t.length; j += 3) {
        if (!cell.ban.has(cell.t[j])) cell.ban.set(cell.t[j], new Set());
        cell.ban.get(cell.t[j]).add(`${cell.t[j + 1]},${cell.t[j + 2]}`);
      }
      cell.multi = new Map(); // local → [rule, step, from, to, last] of the rules of more than one step there
      const m = cell.m ?? [];
      for (let j = 0; j < m.length; j += 6) {
        if (!cell.multi.has(m[j])) cell.multi.set(m[j], []);
        cell.multi.get(m[j]).push(m.slice(j + 1, j + 6));
      }
      cell.motor = new Set((cell.h ?? []).map((x) => x * 5)); // offsets in e of the motorway edges
      cell.up = new Map();
      for (let j = 0; j < cell.u.length; j += 2) {
        if (!cell.up.has(cell.u[j])) cell.up.set(cell.u[j], []);
        cell.up.get(cell.u[j]).push(cell.u[j + 1]);
      }
      this.cells.set(d, cell);
    });
  }

  levelOfDoc(d) { return d >= this.levelStarts[2] ? 2 : d >= this.levelStarts[1] ? 1 : 0; }

  /** The documents of a level's cells within `r` metres of a point, by a grid of points a cell apart. */
  async cover(level, [lon, lat], r) {
    const s = cellSize(this.precisions[level]);
    const dLat = r / 111320, dLon = r / (111320 * Math.cos(lat * rad));
    const points = [];
    for (let y = lat - dLat - s.lat; y <= lat + dLat + s.lat; y += s.lat)
      for (let x = lon - dLon - s.lon; x <= lon + dLon + s.lon; x += s.lon) points.push([x, y]);
    return (await this.docsOf(level, points)).filter((d) => d !== null);
  }

  point(key) {
    const cell = this.cells.get(Math.floor(key / this.unit));
    const i = (key % this.unit) * 3;
    return [cell.n[i] / 1e6, cell.n[i + 1] / 1e6];
  }

  /** The documents of the street and main-road cells around a point (3 × 3 at each). */
  async snap(lon, lat) {
    const docs = [];
    for (const level of [2, 1]) {
      const s = cellSize(this.precisions[level]);
      const around = [];
      for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) around.push([lon + dx * s.lon, lat + dy * s.lat]);
      docs.push(...(await this.docsOf(level, around)));
    }
    return docs;
  }

  nearest(lon, lat, docs, motorways = true) {
    const flag = motorways ? 1 : this.offFlag;
    let best = null;
    for (const d of new Set(docs)) {
      if (d === null) continue;
      const n = this.cells.get(d).n;
      for (let i = 0; i < n.length; i += 3) {
        if (!(n[i + 2] & flag)) continue;
        const m = metres(lon, lat, n[i] / 1e6, n[i + 1] / 1e6);
        if (!best || m < best.m) best = { key: d * this.unit + i / 3, m };
      }
    }
    return best;
  }

  /** The quickest drive between two points ([lon, lat]) by the graph's estimate. */
  async route(from, to, { prefetch = "ring", radius = [Infinity, 10000, 3000], maxCells = 3000, turns = true, motorways = true, detail = true } = {}) {
    // The line file is opened while the search runs, if wanted.
    if (detail && this.hasDetail) this.openLines().catch(() => {});
    const [da, db] = await Promise.all([this.snap(from[0], from[1]), this.snap(to[0], to[1])]);
    // With finite radii, the cells of levels 1 and 2 near the ends come in the same round.
    const allowed = await this.allowedNear([from, to], radius);
    await this.load([...da, ...db, ...(allowed ?? [])]);
    const a = this.nearest(from[0], from[1], da, motorways);
    const b = this.nearest(to[0], to[1], db, motorways);
    if (!a || !b) return { found: false, reason: "no road near a point", rounds: this.rounds, cellsRead: this.cells.size, stats: { ...this.stats } };
    let r = await this.search(a, b, { from, to, prefetch, radius, maxCells, allowed, turns, motorways, detail });
    if (!r.found && !r.reason.startsWith("gave up") && Number.isFinite(radius[2])) {
      const wider = radius.map((x) => x * 3);
      const allowed2 = await this.allowedNear([from, to], wider);
      await this.load(allowed2);
      r = { ...(await this.search(a, b, { from, to, prefetch, radius: wider, maxCells, allowed: allowed2, turns, motorways, detail })), retried: true };
    }
    return { ...r, snapped: [a.m, b.m], ...this.credit };
  }

  /** The level-1 and level-2 cells the radii let a search use, or null when they are infinite. */
  async allowedNear(ends, radius) {
    if (!Number.isFinite(radius[1]) || !Number.isFinite(radius[2])) return null;
    const docs = [];
    for (const level of [1, 2]) for (const p of ends) docs.push(...(await this.cover(level, p, radius[level])));
    return [...new Set(docs)];
  }

  async search(a, b, { from, to, prefetch, radius, maxCells, allowed, turns, motorways = true, detail = true }) {
    const allowedSet = allowed ? new Set(allowed) : null;
    // maxCells counts the cells read as the search goes, not those read for the ends.
    const before = this.cells.size;
    const goal = this.point(b.key);
    const [start, end] = [from, to];
    const perMetre = (10 / (motorways ? this.maxSpeed : this.maxSpeedOff)) * 0.99; // tenths of a second a metre, at the fastest
    const bound = (p) => metres(p[0], p[1], goal[0], goal[1]) * perMetre;
    // A vertex is one place at every level: the goal is reached at any of its keys.
    const goalKeys = new Set([b.key, ...(this.cells.get(Math.floor(b.key / this.unit)).up.get(b.key % this.unit) ?? [])]);
    const near = (p, level) => level === 0 || Math.min(metres(p[0], p[1], start[0], start[1]), metres(p[0], p[1], end[0], end[1])) <= radius[level];
    // Keeping to the turns, a state is a key, the segment it came by where that
    // matters (a vertex with a turn a car may not make or a step of a longer
    // rule; 0 elsewhere), the key of the vertex it came from (for U-turns; -1
    // at the start), and the longer rules it is part way along, as [rule, next
    // step] (which fix the segment it is on). Ignoring them, the key alone.
    const stateOf = (key, seg, back, along) => {
      if (!turns) return key;
      const c = this.cells.get(Math.floor(key / this.unit));
      const l = key % this.unit;
      return `${key}:${c.ban.has(l) || c.multi.has(l) ? seg : 0}:${back[0] ?? -1}:${along.map((x) => x.join(".")).join(",")}`;
    };
    // Where the rules a car is along go, driving from `seg` onto `out` at a
    // vertex with these steps: null if that is a rule's last step. A rule is
    // kept along its segment, but not past the vertex of its next step.
    const onward = (along, steps, seg, out) => {
      const next = [];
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
    };

    const s0 = stateOf(a.key, 0, [], []);
    const best = new Map([[s0, 0]]);
    const prev = new Map();
    const heap = new Heap();
    // Each entry carries the keys of the vertex it came from (at every level), for U-turns.
    heap.push([bound(this.point(a.key)), 0, a.key, 0, s0, [], []]);
    let expanded = 0;
    let banned = 0;
    let uturns = 0;
    let found = null;
    let reason = "not connected";
    while (heap.size) {
      const [, g, key, seg, state, back, along] = heap.pop();
      if (g > best.get(state)) continue;
      if (goalKeys.has(key)) { found = state; break; }
      expanded++;
      const doc = Math.floor(key / this.unit);
      const cell = this.cells.get(doc);
      const i = key % this.unit;
      const p = [cell.n[i * 3] / 1e6, cell.n[i * 3 + 1] / 1e6];
      const ban = turns ? cell.ban.get(i) : undefined;
      const moves = [];
      // Other levels of this vertex, at no cost, keeping the segment it came by:
      // upward always, downward only near an end.
      for (const k of cell.up.get(i) ?? []) moves.push({ next: k, cost: 0, seg, change: true, back, along });
      if (near(p, cell.level)) {
        const here = [key, ...(cell.up.get(i) ?? [])];
        const edges = [];
        for (const j of cell.out.get(i) ?? []) {
          if (!motorways && cell.motor.has(j)) continue;
          const out = cell.e[j + 4];
          if (ban?.has(`${seg},${out}`)) { banned++; continue; }
          const next = turns ? onward(along, cell.multi.get(i), seg, out) : [];
          if (!next) { banned++; continue; }
          edges.push({ next: cell.e[j + 1], cost: cell.e[j + 2], dm: cell.e[j + 3], seg: out, back: here, along: next });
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
      await this.load(better.map((m) => Math.floor(m.next / this.unit)), prefetch === "ring" && cell.level === 0 ? cell.r : prefetch === "ring" && !allowedSet ? cell.r : []);
      if (this.cells.size - before > maxCells) { reason = `gave up after ${maxCells} cells`; break; }
      for (const m of better) {
        const ng = g + m.cost;
        const ns = stateOf(m.next, m.seg, m.back, m.along);
        if (ng >= (best.get(ns) ?? Infinity)) continue;
        const nc = this.cells.get(Math.floor(m.next / this.unit));
        const ni = m.next % this.unit;
        // Descending is allowed only where the lower level may be used.
        if (m.change && !near([nc.n[ni * 3] / 1e6, nc.n[ni * 3 + 1] / 1e6], nc.level) && nc.level > cell.level) continue;
        best.set(ns, ng);
        prev.set(ns, { state, key, dm: m.dm ?? 0, seg: m.change ? 0 : m.seg, change: Boolean(m.change) });
        heap.push([ng + bound([nc.n[ni * 3] / 1e6, nc.n[ni * 3 + 1] / 1e6]), ng, m.next, m.seg, ns, m.back, m.along]);
      }
    }
    const result = { found: found !== null, motorways, expanded, banned, uturns, cellsRead: this.cells.size, rounds: this.rounds, stats: { ...this.stats }, ends: [a.key, b.key] };
    if (found === null) return { ...result, reason };
    const keyOf = (st) => (typeof st === "number" ? st : Number(st.split(":")[0]));
    const path = [keyOf(found)];
    const segs = [];
    const levels = [0, 0, 0];
    const pieces = []; // the edges driven, last first: a change of level is none
    for (let st = found; prev.has(st); st = prev.get(st).state) {
      const p = prev.get(st);
      path.push(p.key);
      segs.push(p.seg);
      if (!p.change) pieces.push({ from: p.key, to: keyOf(st), dm: p.dm });
      // A change of level is no move (no decimetres); an edge is at its cell's level.
      if (p.dm) levels[this.cells.get(Math.floor(keyOf(st) / this.unit)).level] += p.dm / 10000;
    }
    path.reverse();
    segs.reverse();
    // Consecutive keys of one vertex are one point.
    const line = [];
    for (const k of path) {
      const pt = this.point(k);
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    const km = levels[0] + levels[1] + levels[2];
    const out = { ...result, seconds: Math.round(best.get(found) / 10), costExact: best.get(found), km: +km.toFixed(2), kmByLevel: levels.map((x) => +x.toFixed(1)), line, keys: path, segs };
    if (detail && this.hasDetail) {
      pieces.reverse();
      for (const x of pieces) {
        x.a = this.point(x.from);
        x.b = this.point(x.to);
        x.pos = this.geoPosOf(Math.min(x.from, x.to));
      }
      Object.assign(out, await this.detail(pieces), { rounds: this.rounds, stats: { ...this.stats } });
    }
    return out;
  }

}
