// Driving routes with the contraction hierarchy proto/drive-route/ch.ts
// writes over level 0, or over levels 0 and 1. Ported from the prototype's
// ch.js, the same search over the same files.
//
// Below, "level 0" is the hierarchy's levels, and a level-0 vertex is a
// vertex in the hierarchy (by its level-0 key, or over two levels its
// level-1 key where it has none). Over two levels, the main roads' radius is
// the streets', 3 km.
//
// Near the two ends the search is drive.ts's: streets within radius[2] of an
// end, main roads within radius[1]; level 0's edges there are the
// hierarchy's, taken up or down whatever the phase (down near the start into
// its vertices within radius[1] of it). Beyond them it keeps to the
// hierarchy: from any level-0 vertex up (to a higher-ranked vertex, by an
// edge or a shortcut), across the core, and down, but only down towards the
// destination: into the vertices from which the level-0 vertices within
// radius[1] of it can be reached going up, found before the search starts.
// That is one search forwards, so the turn rules are kept to as drive.ts
// keeps them, at every vertex and at both ends of every shortcut (which
// passes through no vertex a rule is about), with the segment a shortcut
// leaves by and the one it arrives by.
//
// What is read: in the first round, the cells near the ends (drive.ts's, but
// not level 0's) with the hierarchy's cells under them and its core, whole;
// then the hierarchy's cells the climb from the destination reaches, a round
// each step; then the cells the search reaches; then the unpack documents of
// the path's edges' cells, and of the cells its shortcuts unpack through, a
// round each depth; last, in one round, the line file's documents of the
// path's pieces, for its line along the roads, their names and the
// junctions' (drive.ts's `detail`). The line file, like the hierarchy, has
// to be bound to the drive file, so the three are read together only if
// they were built together.

import { MokujiIndex, geohash } from "mokuji";
import type { OpenOptions } from "mokuji";
import { DriveGraph, onward } from "./drive.ts";
import type { DriveCell, DriveGraphOpenOptions, DrivePiece, DriveResult, DriveSearchOptions, DriveStats, RoundCounter, Snap } from "./drive.ts";
import { Groups, Heap, METRES_A_DEGREE, apartByLatitude, attrs, lap, metres, packed } from "./shared.ts";
import { States } from "./states.ts";
import type { FileSource, LonLat, Numbers, Phases } from "./shared.ts";

const rad = Math.PI / 180;

// Numbers an edge in the hierarchy: vertex, kind, other, cost, first, last,
// fnext, lprev, id, other's document. What unpacking needs is in the unpack
// documents (the owner's is its cell's w plus its flags >> 3): a shortcut's
// id, c1, c2 and the children's unpack document; an
// original's id, dm, level, its ends' keys at that level, its end's point,
// its segment, and its owner's place in the drive file's run of vertices
// (drive.ts's geoPosOf), which says its document in the line file.
const W = 10;

/** A cell of the hierarchy, as read, with what the search looks up in it. */
export interface CHCell {
  k: Numbers;
  p: Numbers;
  w: number;
  e: Numbers;
  doc: number;
  local: Map<number, number>;
  /** A vertex's edges up and across the core, by their offsets in `e`. */
  out: Groups;
  /** A vertex's edges down into it, by their offsets in `e`. */
  into: Groups;
  /** A vertex's keys at the drive file's other levels. */
  up: Groups;
  ban: Map<number, Set<string>>;
  multi: Map<number, number[][]>;
}

/** A hierarchy cell as its JSON has it; `k`, `p`, `w` and `e` are CHCell's.
 * Read into a CHCell and dropped (DriveCH.loadCH). */
interface CHDoc {
  k: number[];
  p: number[];
  w: number;
  e: number[];
  u: number[];
  t: number[];
  m: number[];
}

/** A hierarchy cell from its document's JSON, kept as typed arrays and
 * Groups, as DriveGraph keeps its cells. */
function chCell(text: string, d: number): CHCell {
  const { k, p, w, e, u, t, m } = JSON.parse(text) as CHDoc;
  const local = new Map<number, number>();
  k.forEach((key, j) => local.set(key, j));
  const edges = e.length / W;
  const ofKind = (kind: "out" | "into") => {
    const mine = (j: number) => (e[j * W + 1] === 1) === (kind === "into");
    const offsets: number[] = [];
    for (let j = 0; j < edges; j++) if (mine(j)) offsets.push(j * W);
    return new Groups(offsets.length, (x) => e[offsets[x]], (x) => offsets[x]);
  };
  const ban = new Map<number, Set<string>>();
  for (let j = 0; j < t.length; j += 3) {
    if (!ban.has(t[j])) ban.set(t[j], new Set());
    ban.get(t[j])!.add(`${t[j + 1]},${t[j + 2]}`);
  }
  const multi = new Map<number, number[][]>();
  for (let j = 0; j < m.length; j += 6) {
    if (!multi.has(m[j])) multi.set(m[j], []);
    multi.get(m[j])!.push(m.slice(j + 1, j + 6));
  }
  return {
    k: packed(k),
    p: packed(p),
    w,
    e: packed(e),
    doc: d,
    local,
    out: ofKind("out"), // vertex → offsets of its edges up and across the core
    into: ofKind("into"), // vertex → offsets of the edges down into it
    up: new Groups(u.length / 2, (j) => u[j * 2], (j) => u[j * 2 + 1]), // vertex → its keys at the drive file's other levels
    ban,
    multi,
  };
}

/** A hierarchy file's core document, checked to be a hierarchy of the
 * version read here. */
function topDocOf(ch: MokujiIndex): number {
  const a = attrs(ch);
  if (!a["drive-ch"]) throw new Error("not a drive-ch file");
  if (Number(a["drive-ch"]) !== 4) throw new Error("a drive-ch file of another version: build it again");
  return Number(a["top-doc"]);
}

/** A hierarchy's core, read (DriveCH.readCore): the cell of its top
 * vertices, which every search over the hierarchy reads whole in its first
 * round, 3 MB stored and 9.5 MB of JSON for Japan's drive-ch2. A server
 * keeps it and gives it to the DriveCH of each request (driveOver), which
 * then reads it neither from the file nor from its JSON. Nothing changes it. */
export interface CHCore {
  /** The hierarchy file it was read from. */
  file: MokujiIndex;
  cell: CHCell;
}

/** What a search needs of a vertex: from its drive cell if read, else from the hierarchy. */
interface VertexInfo {
  p: LonLat;
  dead: number;
  ban: Set<string> | undefined;
  multi: number[][] | undefined;
  level: number;
  cell?: DriveCell;
  i?: number;
}

type Unpacked = { shortcut: number[]; original?: undefined } | { original: number[]; shortcut?: undefined };

/** A step of a path before it is unpacked: an edge of the drive file or of the hierarchy. */
interface PathStep {
  from?: number;
  to?: number;
  key?: number;
  dm?: number;
  seg?: number;
  ch?: { doc: number; id: number };
  level?: number;
  change?: boolean;
  rec?: number[];
}

export class DriveCH implements RoundCounter {
  graph: DriveGraph;
  ch: MokujiIndex;
  topDoc: number;
  /** The core, read already, or null to read it with the first round. */
  core: CHCore | null;
  unpackCells = new Map<number, Map<number, Unpacked>>();
  unit: number;
  chCells = new Map<number, CHCell>();
  keyDoc = new Map<number, number>(); // level-0 key → its document here, as far as known
  precision: number;
  /** The levels the hierarchy is over: level 0, or levels 0 and 1. */
  levels: number;
  /** Whether it is for drives on motorways (or off them). */
  motorways: boolean;
  rounds = 0;

  /** `options.lines`: the line file's source, as DriveGraph.open takes it. */
  static async open(driveSource: FileSource, chSource: FileSource, options: DriveGraphOpenOptions = {}): Promise<DriveCH> {
    const { lines: _lines, ...rest } = options;
    const [graph, ch] = await Promise.all([DriveGraph.open(driveSource, options), MokujiIndex.open(chSource, { residentDictionary: true, ...rest })]);
    return new DriveCH(graph, ch);
  }

  /** A hierarchy file, opened as DriveCH reads it. */
  static openFile(chSource: FileSource, options: OpenOptions = {}): Promise<MokujiIndex> {
    return MokujiIndex.open(chSource, { residentDictionary: true, ...options });
  }

  /** The core of a hierarchy file opened by openFile, read, to be given to
   * every DriveCH over the file. */
  static async readCore(ch: MokujiIndex): Promise<CHCore> {
    const top = topDocOf(ch);
    const [text] = await ch.payloadSpan([top]);
    return { file: ch, cell: chCell(text, top) };
  }

  /** `core`: the hierarchy's core, read by readCore from this file. */
  constructor(graph: DriveGraph, ch: MokujiIndex, core: CHCore | null = null) {
    const a = attrs(ch);
    this.topDoc = topDocOf(ch);
    // The hierarchy names drive.mokuji's keys: read with another drive.mokuji,
    // it would name other vertices and give wrong drives without an error.
    if (!graph.index.digest) throw new Error("drive.mokuji has no digest: build it with mokuji 0.4.0 or later, and the hierarchy against it");
    if (!ch.boundTo(graph.index)) throw new Error("this hierarchy was not built against this drive.mokuji (or before mokuji 0.4.0): build it again");
    if (core && core.file !== ch) throw new Error("a hierarchy's core read from another file");
    this.graph = graph;
    this.ch = ch;
    this.core = core;
    this.unit = graph.unit;
    this.precision = Number(a["geohash-precision"]);
    // The levels the hierarchy is over: level 0, or levels 0 and 1. A vertex
    // is in it by its level-0 key, or its level-1 key where it has none.
    this.levels = Number(a.levels ?? 1);
    this.motorways = Boolean(a.motorways ?? true);
  }

  /** What its searches spent, by phase: its graph's. */
  get phases(): Phases {
    return this.graph.phases;
  }

  get stats(): DriveStats {
    const a = this.graph.stats, b = this.ch.stats;
    return { requests: a.requests + b.requests, bytes: a.bytes + b.bytes, chBytes: b.bytes, linesBytes: a.linesBytes };
  }

  /** The hierarchy's cells of these documents, read at once. The core is
   * not read again where the DriveCH was given it (`core`). */
  async loadCH(docs: (number | null)[]): Promise<void> {
    const want = [...new Set(docs)].filter((d): d is number => d !== null && !this.chCells.has(d));
    if (!want.length) return;
    const core = this.core?.cell;
    const read = want.filter((d) => d !== core?.doc);
    const t = performance.now();
    const texts = read.length ? await this.ch.payloadSpan(read) : [];
    const parse = lap(this.phases, "io", t);
    const textOf = new Map(read.map((d, i) => [d, texts[i]]));
    for (const d of want) this.keep(d === core?.doc ? core : chCell(textOf.get(d)!, d));
    lap(this.phases, "parse", parse);
  }

  /** A cell, kept: the documents of the keys it names noted, its vertices'
   * first, then its edges' other ends', as read. */
  private keep(c: CHCell): void {
    for (let j = 0; j < c.k.length; j++) this.keyDoc.set(c.k[j], c.doc);
    for (let o = 0; o < c.e.length; o += W) this.keyDoc.set(c.e[o + 2], c.e[o + 9]);
    this.chCells.set(c.doc, c);
  }

  /** These unpack documents, read at once: one round. */
  async loadUnpack(docs: number[]): Promise<void> {
    const want = [...new Set(docs)].filter((d) => !this.unpackCells.has(d));
    if (!want.length) return;
    this.rounds++;
    const t = performance.now();
    const texts = await this.ch.payloadSpan(want);
    const parse = lap(this.phases, "io", t);
    want.forEach((d, i) => {
      const { s, o } = JSON.parse(texts[i]) as { s: number[]; o: number[] };
      const byId = new Map<number, Unpacked>();
      for (let j = 0; j < s.length; j += 4) byId.set(s[j], { shortcut: s.slice(j + 1, j + 4) });
      for (let j = 0; j < o.length; j += 9) byId.set(o[j], { original: o.slice(j + 1, j + 9) });
      this.unpackCells.set(d, byId);
    });
    lap(this.phases, "parse", parse);
  }

  /** Drive cells and hierarchy cells, read at once: one round. */
  async load(driveDocs: (number | null)[], chDocs: (number | null)[]): Promise<void> {
    const g = this.graph;
    const needDrive = driveDocs.some((d) => d !== null && !g.cells.has(d));
    const needCH = chDocs.some((d) => d !== null && !this.chCells.has(d));
    if (!needDrive && !needCH) return;
    this.rounds++;
    await Promise.all([needDrive ? g.load(driveDocs) : null, needCH ? this.loadCH(chDocs) : null]);
  }

  /** The hierarchy's document of a level-0 key, if an edge or a document read has named it. */
  chDocOf(key: number): number | null {
    return this.keyDoc.get(key) ?? null;
  }

  /** The documents of level-0 keys no edge has named yet, by their cells (their drive cells are read). */
  async resolve(keys: number[]): Promise<void> {
    const unknown = keys.filter((k) => !this.keyDoc.has(k));
    if (!unknown.length) return;
    const terms = unknown.map((k) => {
      const p = this.info(k)!.p;
      return `c${geohash(p[1], p[0], this.precision)}`;
    });
    const entries = await this.ch.exactMany(terms);
    unknown.forEach((k, i) => {
      const e = entries[i];
      if (e) this.keyDoc.set(k, (e.inline ?? this.ch.implied(e)).docs[0]);
    });
  }

  /** The hierarchy's documents within `r` metres of a point. */
  async coverCH([lon, lat]: LonLat, r: number): Promise<number[]> {
    const bits = this.precision * 5;
    const s = { lon: 360 / 2 ** Math.ceil(bits / 2), lat: 180 / 2 ** Math.floor(bits / 2) };
    const dLat = r / METRES_A_DEGREE, dLon = r / (METRES_A_DEGREE * Math.cos(lat * rad));
    const terms: string[] = [];
    for (let y = lat - dLat - s.lat; y <= lat + dLat + s.lat; y += s.lat)
      for (let x = lon - dLon - s.lon; x <= lon + dLon + s.lon; x += s.lon) terms.push(`c${geohash(y, x, this.precision)}`);
    const entries = await this.ch.exactMany([...new Set(terms)]);
    return entries.filter((e) => e !== null).map((e) => (e.inline ?? this.ch.implied(e)).docs[0]);
  }

  chVertex(key: number): { c: CHCell; i: number } | null {
    const doc = this.chDocOf(key);
    const c = doc === null ? undefined : this.chCells.get(doc);
    if (!c) return null;
    const i = c.local.get(key);
    return i === undefined ? null : { c, i };
  }

  /** Whether a key is a vertex's key in the hierarchy (as far as its drive cell or an edge here says). */
  isCH(key: number): boolean {
    const g = this.graph;
    const level = g.levelOfDoc(Math.floor(key / this.unit));
    if (level === 0) return true;
    if (level >= this.levels) return false;
    const cell = g.cells.get(Math.floor(key / this.unit));
    if (cell) return !cell.up.some(key % this.unit, (k) => g.levelOfDoc(Math.floor(k / this.unit)) === 0);
    // Every key an edge here names is a vertex's key in the hierarchy.
    return this.keyDoc.has(key);
  }

  /** What a search needs of a vertex: from its drive cell if read, else from the hierarchy. */
  info(key: number): VertexInfo | null {
    const g = this.graph;
    const doc = Math.floor(key / this.unit);
    const cell = g.cells.get(doc);
    if (cell) {
      const i = key % this.unit;
      return { p: [cell.n[i * 3] / 1e6, cell.n[i * 3 + 1] / 1e6], dead: cell.n[i * 3 + 2] & 2, ban: cell.ban.get(i), multi: cell.multi.get(i), level: cell.level, cell, i };
    }
    const v = this.chVertex(key);
    if (!v) return null;
    return { p: [v.c.p[v.i * 3] / 1e6, v.c.p[v.i * 3 + 1] / 1e6], dead: v.c.p[v.i * 3 + 2] & 2, ban: v.c.ban.get(v.i), multi: v.c.multi.get(v.i), level: g.levelOfDoc(doc) };
  }

  /** Whether info(key) is not null, as cheaply as the search needs it asked. */
  known(key: number): boolean {
    if (this.graph.cells.has(Math.floor(key / this.unit))) return true;
    const doc = this.keyDoc.get(key);
    const c = doc === undefined ? undefined : this.chCells.get(doc);
    return c !== undefined && c.local.has(key);
  }

  /** Whether a rule is about a vertex (info(key)'s `ban` or `multi`): a turn
   * not to make there, or a step of a longer rule. */
  hasRule(key: number): boolean {
    const cell = this.graph.cells.get(Math.floor(key / this.unit));
    if (cell) {
      const i = key % this.unit;
      return cell.ban.has(i) || cell.multi.has(i);
    }
    const v = this.chVertex(key);
    if (!v) throw new Error(`no vertex ${key} read`);
    return v.c.ban.has(v.i) || v.c.multi.has(v.i);
  }

  /** The quickest drive between two points ([lon, lat]). `radius` defaults
   * to the hierarchy's; `motorways` has to be the hierarchy's own. */
  async route(from: LonLat, to: LonLat, options: Omit<DriveSearchOptions, "prefetch"> = {}): Promise<DriveResult> {
    // Over two levels, the hierarchy has the main roads: the drive file's are
    // needed only as near the ends as the streets.
    const radius = options.radius ?? (this.levels === 2 ? [Infinity, 3000, 3000] : [Infinity, 10000, 3000]);
    // A hierarchy is of level 0 with or without its motorways, and drives only one way.
    const motorways = options.motorways ?? true;
    if (this.motorways !== motorways) throw new Error(`this hierarchy is for drives ${motorways ? "off" : "on"} motorways`);
    const r = await this.routeWithin(from, to, { ...options, radius });
    // As drive.ts: a drive not found is searched again with the radii tripled.
    // Over two levels the main roads' radius is the streets' (3 km), and an end
    // snapped to a main road further off than that is reached only by the
    // drive file's main roads: the retry gives them 30 km at least, as far as
    // a retry over level 0 alone does.
    if (!r.found && r.reason === "not connected") {
      const wider = radius.map((x) => x * 3);
      if (this.levels === 2) wider[1] = Math.max(wider[1], 30000);
      return { ...(await this.routeWithin(from, to, { ...options, radius: wider })), retried: true };
    }
    return r;
  }

  async routeWithin(
    from: LonLat,
    to: LonLat,
    { radius, turns = true, maxCells = 3000, motorways = true, detail = true }: Omit<DriveSearchOptions, "prefetch" | "radius"> & { radius: number[] },
  ): Promise<DriveResult> {
    const g = this.graph;
    const t0 = performance.now();
    const reach = radius[1];
    if (detail && g.hasDetail) g.openLines().catch(() => {});
    const [da, db] = await Promise.all([g.snap(from[0], from[1]), g.snap(to[0], to[1])]);
    if (!Number.isFinite(radius[1]) || !Number.isFinite(radius[2])) throw new Error("the hierarchy needs finite radii for levels 1 and 2");
    const allowed = (await g.allowedNear([from, to], radius))!;
    const nearCH = [...new Set([...(await this.coverCH(from, reach)), ...(await this.coverCH(to, reach))])];
    // The first round: the ends' cells, the main roads and streets near them,
    // the hierarchy's cells near them, and the core. The drive file's level-0
    // cells are not read: the hierarchy has level 0's edges, and its cells
    // its vertices' keys at the other levels.
    await this.load([...da, ...db, ...allowed], [...nearCH, this.topDoc]);
    const a = g.nearest(from[0], from[1], da, motorways);
    const b = g.nearest(to[0], to[1], db, motorways);
    const t1 = lap(this.phases, "ends", t0);
    if (!a || !b) return { found: false, reason: "no road near a point", rounds: this.rounds, stats: this.stats };

    // The way down: from the level-0 vertices near the destination, up, and
    // the edges down that climb used.
    const down = new Map<number, { c: CHCell; o: number }[]>(); // higher key → edges down from it
    const entries: number[] = [];
    for (const d of [...nearCH, this.topDoc]) {
      const c = this.chCells.get(d)!;
      for (let i = 0; i < c.k.length; i++) {
        const lat = c.p[i * 3 + 1] / 1e6;
        if (!apartByLatitude(lat, to[1], reach) && metres(c.p[i * 3] / 1e6, lat, to[0], to[1]) <= reach) entries.push(c.k[i]);
      }
    }
    const seen = new Set(entries);
    let frontier = entries;
    let climbRounds = 0;
    while (frontier.length) {
      const before = this.rounds;
      await this.load([], frontier.map((k) => this.chDocOf(k)));
      climbRounds += this.rounds - before;
      const next: number[] = [];
      for (const k of frontier) {
        const v = this.chVertex(k);
        for (const o of v?.c.into.get(v.i) ?? []) {
          const higher = v!.c.e[o + 2];
          if (!down.has(higher)) down.set(higher, []);
          down.get(higher)!.push({ c: v!.c, o });
          if (!seen.has(higher)) {
            seen.add(higher);
            next.push(higher);
          }
        }
      }
      frontier = next;
    }

    // Near the start, the edges down into the vertices there, as near the
    // destination: with the drive file's level-0 cells left unread, these
    // stand for its level-0 (and over two levels level-1) edges near the ends.
    const downNear = new Map<number, { c: CHCell; o: number }[]>(); // higher key → edges down
    for (const d of [...nearCH, this.topDoc]) {
      const c = this.chCells.get(d)!;
      for (let i = 0; i < c.k.length; i++) {
        const lat = c.p[i * 3 + 1] / 1e6;
        if (apartByLatitude(lat, from[1], reach) || metres(c.p[i * 3] / 1e6, lat, from[0], from[1]) > reach) continue;
        for (const o of c.into.get(i) ?? []) {
          const higher = c.e[o + 2];
          if (!downNear.has(higher)) downNear.set(higher, []);
          downNear.get(higher)!.push({ c, o });
        }
      }
    }
    lap(this.phases, "climb", t1);

    const r = await this.search(a, b, { from, to, radius, allowed: new Set(allowed), down, downNear, turns, maxCells, motorways, detail });
    return { ...r, snapped: [a.m, b.m], climbRounds, downVertices: seen.size, rounds: this.rounds, stats: this.stats, ...g.credit };
  }

  async search(
    a: Snap,
    b: Snap,
    { from, to, radius, allowed, down, downNear, turns, maxCells, motorways, detail }: {
      from: LonLat; to: LonLat; radius: number[]; allowed: Set<number>;
      down: Map<number, { c: CHCell; o: number }[]>; downNear: Map<number, { c: CHCell; o: number }[]>;
      turns: boolean; maxCells: number; motorways: boolean; detail: boolean;
    },
  ): Promise<Omit<DriveResult, "rounds" | "stats">> {
    const g = this.graph;
    const t0 = performance.now();
    const unit = this.unit;
    const goalInfo = this.info(b.key)!;
    const goal = goalInfo.p;
    const perMetre = (10 / (motorways ? g.maxSpeed : g.maxSpeedOff)) * 0.99;
    const bound = (p: LonLat) => metres(p[0], p[1], goal[0], goal[1]) * perMetre;
    const goalKeys = new Set([b.key, ...(goalInfo.cell!.up.get(goalInfo.i!) ?? [])]);
    const near = (p: LonLat, level: number) => Math.min(metres(p[0], p[1], from[0], from[1]), metres(p[0], p[1], to[0], to[1])) <= radius[level];
    // A state is a key, the segment it came by where a rule is about it (0
    // elsewhere), the key it came from, the longer rules it is part way
    // along, and the phase; ignoring the turns, the key and the phase. Each
    // is numbered, and kept by its number (states.ts).
    const states = new States();
    /** The state of these parts, or -1 if none has been met; with `make`, made if none. */
    const stateOf = (key: number, seg: number, back: number[], along: number[][], phase: string, make = false): number => {
      let s = 0, b = -1, al = "";
      if (turns) {
        s = this.hasRule(key) ? seg : 0;
        b = back[0] ?? -1;
        if (along.length) al = along.map((x) => x.join(".")).join(",");
      }
      const p = phase === "d" ? 1 : 0;
      return make ? states.make(key, s, b, al, p) : states.find(key, s, b, al, p);
    };
    const bestOf = (id: number) => (id < 0 ? Infinity : states.best[id]);
    // The keys of a vertex at every level, from its drive cell or its cell here, as far as either is read.
    // Kept once its drive cell is read, after which they do not change; the
    // arrays are shared by the moves, which only read them.
    const keysOf = new Map<number, number[]>();
    const allKeys = (key: number) => {
      const known = keysOf.get(key);
      if (known) return known;
      const cell = g.cells.get(Math.floor(key / unit));
      if (cell) {
        const keys = [key, ...(cell.up.get(key % unit) ?? [])];
        keysOf.set(key, keys);
        return keys;
      }
      const v = this.chVertex(key);
      return v ? [key, ...(v.c.up.get(v.i) ?? [])] : [key];
    };

    type Move = { next: number; cost: number; dm?: number; seg: number; change?: boolean; back: number[]; along: number[][]; phase: string; ch?: { doc: number; id: number }; first?: number };
    const s0 = stateOf(a.key, 0, [], [], "u", true);
    states.best[s0] = 0;
    const heap = new Heap<[number, number, number, number, number, number[], number[][], string]>();
    heap.push([bound(this.info(a.key)!.p), 0, a.key, 0, s0, [], [], "u"]);
    let expanded = 0, banned = 0, uturns = 0, shortcutsUsed = 0;
    let found: number | null = null;
    let reason = "not connected";
    const cellsBefore = g.cells.size + this.chCells.size;
    while (heap.size) {
      const [, gc, key, seg, state, back, along, phase] = heap.pop();
      if (gc > states.best[state]) continue;
      if (goalKeys.has(key)) {
        found = state;
        break;
      }
      expanded++;
      const f = this.info(key)!;
      const ban = turns ? f.ban : undefined;
      const moves: Move[] = [];
      const check = (out: number, fnext: number) => {
        if (ban?.has(`${seg},${out}`)) {
          banned++;
          return null;
        }
        const next = turns ? onward(along, f.multi, seg, out) : [];
        if (!next) {
          banned++;
          return null;
        }
        if (turns && !f.dead && back.includes(fnext)) {
          uturns++;
          return null;
        }
        return next;
      };
      if (f.cell) {
        // Other levels of this vertex, at no cost; down only near an end (checked below).
        for (const k of f.cell.up.get(f.i!) ?? []) moves.push({ next: k, cost: 0, seg, change: true, back, along, phase });
        // The drive file's edges: level 0's within radius[1] of an end, as main roads'.
        if (near(f.p, f.level === 0 ? 1 : f.level)) {
          const here = allKeys(key);
          for (const j of f.cell.out.get(f.i!) ?? []) {
            if (!motorways && f.cell.motor.has(j)) continue;
            const out = f.cell.e[j + 4];
            const next = f.cell.e[j + 1];
            const ok = check(out, next);
            if (ok) moves.push({ next, cost: f.cell.e[j + 2], dm: f.cell.e[j + 3], seg: out, back: here, along: ok, phase });
          }
        }
      }
      if (this.isCH(key)) {
        const v = this.chVertex(key);
        // Other levels of this vertex, as its drive cell would give them.
        if (!f.cell) for (const k of v?.c.up.get(v.i) ?? []) moves.push({ next: k, cost: 0, seg, change: true, back, along, phase });
        const edge = (c: CHCell, o: number, next: number, isDown: boolean) => {
          const e = c.e;
          const ok = check(e[o + 4], e[o + 6]);
          if (!ok) return;
          moves.push({ next, cost: e[o + 3], dm: 0, seg: e[o + 5], back: allKeys(e[o + 7]), along: ok, phase: isDown ? "d" : phase, ch: { doc: c.w + (c.p[e[o] * 3 + 2] >> 3), id: e[o + 8] }, first: e[o + 4] });
        };
        // Up only before going down, but either way within radius[1] of an
        // end, as the drive file's edges there are: down near the start
        // keeps the phase, as a drive edge does.
        const nearEnd = near(f.p, 1);
        if (phase === "u" || nearEnd) for (const o of v?.c.out.get(v.i) ?? []) edge(v!.c, o, v!.c.e[o + 2], false);
        for (const ref of down.get(key) ?? []) edge(ref.c, ref.o, ref.c.k[ref.c.e[ref.o]], true);
        if (nearEnd) for (const ref of downNear.get(key) ?? []) edge(ref.c, ref.o, ref.c.k[ref.c.e[ref.o]], false);
      }
      const isZero = (k: number) => this.isCH(k);
      // Off the hierarchy, a drive may go up it again when it comes back to it.
      const phaseOf = (m: Move) => (isZero(m.next) ? m.phase : "u");
      // Whether each move's next key is in the hierarchy, until the cells
      // below are read (which can tell more of a key at level 1).
      const better: Move[] = [];
      const zero: Move[] = [];
      const off: Move[] = [];
      for (const m of moves) {
        const z = isZero(m.next);
        if (!z && !allowed.has(Math.floor(m.next / unit))) continue;
        const known = this.known(m.next) ? bestOf(stateOf(m.next, m.seg, m.back, m.along, z ? m.phase : "u")) : Infinity;
        if (!(gc + m.cost < known)) continue;
        better.push(m);
        (z ? zero : off).push(m);
      }
      if (!better.length) continue;
      // A level-0 vertex reached by a drive edge may be named by no edge here:
      // its document is then found by its point, from its drive cell.
      const unnamed = zero.filter((m) => this.chDocOf(m.next) === null);
      const driveDocs = [...off, ...unnamed.filter((m) => !this.info(m.next))].map((m) => Math.floor(m.next / unit));
      const chDocs = zero.map((m) => this.chDocOf(m.next));
      // Most moves need nothing read: no round, and no turn of the event loop.
      if (driveDocs.some((d) => !g.cells.has(d)) || chDocs.some((d) => d !== null && !this.chCells.has(d))) await this.load(driveDocs, chDocs);
      if (unnamed.length) {
        await this.resolve(unnamed.map((m) => m.next));
        await this.load([], unnamed.map((m) => this.chDocOf(m.next)));
      }
      if (g.cells.size + this.chCells.size - cellsBefore > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (const m of better) {
        const nf = this.info(m.next);
        if (!nf) continue;
        // Descending is allowed only where the lower level may be used.
        if (m.change && nf.level > f.level && !near(nf.p, nf.level)) continue;
        const ng = gc + m.cost;
        const nextPhase = phaseOf(m);
        const ns = stateOf(m.next, m.seg, m.back, m.along, nextPhase, true);
        if (ng >= states.best[ns]) continue;
        states.best[ns] = ng;
        states.prev[ns] = state;
        states.prevDm[ns] = m.dm ?? 0;
        states.prevSeg[ns] = m.change ? 0 : m.seg;
        states.prevDoc[ns] = m.ch ? m.ch.doc : -1;
        states.prevId[ns] = m.ch ? m.ch.id : -1;
        states.prevLevel[ns] = nf.level;
        states.prevChange[ns] = m.change ? 1 : 0;
        heap.push([ng + bound(nf.p), ng, m.next, m.seg, ns, m.back, m.along, nextPhase]);
      }
    }
    const t1 = lap(this.phases, "search", t0);
    const result = { found: found !== null, motorways, expanded, banned, uturns, cellsRead: g.cells.size + this.chCells.size, ends: [a.key, b.key] as [number, number] };
    if (found === null) return { ...result, reason };

    // The steps, each an edge of the drive file or of the hierarchy.
    const steps: PathStep[] = [];
    for (let st = found; states.prev[st] >= 0; st = states.prev[st]) {
      const key = states.key[states.prev[st]];
      const ch = states.prevDoc[st] >= 0 ? { doc: states.prevDoc[st], id: states.prevId[st] } : undefined;
      steps.push({ from: key, to: states.key[st], key, dm: states.prevDm[st], seg: states.prevSeg[st], ch, level: states.prevLevel[st], change: states.prevChange[st] === 1 });
    }
    steps.reverse();
    // Unpack the shortcuts, reading their owners' unpack documents, then
    // their middle vertices', a round each depth.
    let unpackRounds = 0;
    let todo = steps;
    let first = true;
    for (;;) {
      const need = todo.filter((s) => s.ch && !s.rec).map((s) => s.ch!.doc);
      if (!need.length) break;
      const before = this.rounds;
      await this.loadUnpack(need);
      unpackRounds += this.rounds - before;
      const next: PathStep[] = [];
      for (const s of todo) {
        if (!s.ch || s.rec) {
          next.push(s);
          continue;
        }
        const rec = this.unpackCells.get(s.ch.doc)!.get(s.ch.id)!;
        if (first && rec.shortcut) shortcutsUsed++;
        if (rec.original) next.push({ ...s, rec: rec.original });
        else next.push({ ch: { doc: rec.shortcut[2], id: rec.shortcut[0] } }, { ch: { doc: rec.shortcut[2], id: rec.shortcut[1] } });
      }
      first = false;
      todo = next;
    }
    const t2 = lap(this.phases, "unpack", t1);
    // An original edge is named by the keys of the level it is on, its
    // segment and points from its record; the drive file's steps as found.
    type Flat = { from: number; to: number; seg: number; dm: number; level: number; geo?: number; change?: boolean };
    const flat: Flat[] = [];
    const points = new Map<number, LonLat>(); // a key → its point, where the drive file's cell of it may not be read
    for (const s of todo) {
      if (!s.rec) {
        flat.push(s as Flat);
        continue;
      }
      const [dm, level, fromKey, toKey, x2, y2, seg, geo] = s.rec;
      points.set(toKey, [x2 / 1e6, y2 / 1e6]);
      flat.push({ from: fromKey, to: toKey, seg, dm, level, geo });
    }
    // Where one step ends at a vertex by one level's key and the next starts
    // by another's, the change of level is a step of its own, with no segment.
    const keys = [flat[0]?.from ?? a.key];
    const segs: number[] = [];
    for (const s of flat) {
      if (s.from !== keys[keys.length - 1]) {
        keys.push(s.from);
        segs.push(0);
      }
      keys.push(s.to);
      segs.push(s.seg);
    }
    const levels = [0, 0, 0];
    for (const s of flat) if (s.dm) levels[s.level] += s.dm / 10000;
    const line: LonLat[] = [];
    for (const k of keys) {
      const pt = this.info(k)?.p ?? points.get(k) ?? this.pointCH(k);
      if (!pt) continue;
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    const km = levels[0] + levels[1] + levels[2];
    const cost = states.best[found];
    const out: Omit<DriveResult, "rounds" | "stats"> = { ...result, seconds: Math.round(cost / 10), costExact: cost, km: +km.toFixed(2), metres: Math.round(km * 1000), kmByLevel: levels.map((x) => +x.toFixed(1)), line, keys, segs, shortcutsUsed, unpackRounds };
    if (detail && g.hasDetail) {
      // The pieces driven, with their ends' points: an original's end is in
      // its record, and its start is the step before's end (the first, the
      // start's, whose drive cell is read). A drive edge's document is from
      // its owner's drive cell; an original's from its record.
      const pieces: DrivePiece[] = [];
      let here = this.info(flat[0]?.from ?? a.key)?.p ?? null;
      for (const s of flat) {
        const pa = this.info(s.from)?.p ?? points.get(s.from) ?? this.pointCH(s.from) ?? here;
        const pb = this.info(s.to)?.p ?? points.get(s.to) ?? this.pointCH(s.to);
        here = pb;
        if (s.change) continue;
        const pos = s.geo !== undefined ? s.geo : g.geoPosOf(Math.min(s.from, s.to));
        if (!pa || !pb) throw new Error(`no point for a step of the path (${s.from} → ${s.to})`);
        pieces.push({ from: s.from, to: s.to, dm: s.dm, a: pa, b: pb, pos });
      }
      Object.assign(out, await g.detail(pieces, this));
    }
    lap(this.phases, "detail", t2);
    return out;
  }

  pointCH(key: number | undefined): LonLat | null {
    if (key === undefined) return null;
    const v = this.chVertex(key);
    if (!v) return null;
    return [v.c.p[v.i * 3] / 1e6, v.c.p[v.i * 3 + 1] / 1e6];
  }
}
