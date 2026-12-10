// Driving routes with the contraction hierarchy pipeline/drive-route/ch.ts
// writes over level 0, or over levels 0 and 1. Ported from the prototype's
// ch.js, the same search, over the files of drive-ch 4 and 5.
//
// A hierarchy for drives on motorways that declares mokuji's graph-ch
// profile (drive-ch 5, searchedByMokuji) is searched by mokuji/routing's
// RoutingHierarchy, through DriveGraph.routeOver, with the drive's rules at
// its edges too (drive-rules.ts: a shortcut's segments and vertices at its
// ends, as below). One off motorways is of costs weighed, which graph-ch does
// not describe, and one from before declares none: this file's own search,
// which the rest of this comment describes, reads them.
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
import { RoutingHierarchy } from "mokuji/routing";
import type { HierarchyCore } from "mokuji/routing";
import { DriveGraph, KEEP_OFF_ALL, OFF_MOTORWAYS, onward } from "./drive.ts";
import type { DriveCell, DriveGraphOpenOptions, DrivePiece, DriveResult, DriveSearchOptions, DriveStats, OffMotorways, RoundCounter, Snap } from "./drive.ts";
import { Groups, KeyMap, METRES_A_DEGREE, SlotHeap, apartByLatitude, attrs, lap, metres, packed } from "./shared.ts";
import { States } from "./states.ts";
import type { FileSource, LonLat, Numbers, Phases } from "./shared.ts";

const rad = Math.PI / 180;

// No keys, and no rules along: shared by the moves that have them, which only read them.
const EMPTY_KEYS: number[] = [];
const EMPTY_RULES: number[][] = [];

// Numbers an edge in the hierarchy: vertex, kind, other, cost, id, other's
// document, then first, last, fnext, lprev; the first six are mokuji's
// graph-ch, as are a vertex's first three in `p` (lon, lat, its unpack
// document less w), then its flags. What unpacking needs is in the unpack
// documents (the owner's is its cell's w plus that): a shortcut's id, c1, c2
// and the children's unpack document; an original's id, level, its ends'
// keys at that level, its end's point, then dm, its segment, and its owner's
// place in the drive file's run of vertices (drive.ts's geoPosOf), which says
// its document in the line file.
const W = 10;
const PW = 4;

/** A cell of the hierarchy, as read, with what the search looks up in it. */
export interface CHCell {
  k: Numbers;
  p: Numbers;
  w: number;
  e: Numbers;
  doc: number;
  /** A vertex's place in `k`, by its key. */
  local: KeyMap;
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
function chCell(text: string, d: number, version: number): CHCell {
  const doc = JSON.parse(text) as CHDoc;
  if (version === 4) fromVersion4(doc);
  const { k, p, w, e, u, t, m } = doc;
  const local = new KeyMap(k.length);
  for (let j = 0; j < k.length; j++) local.set(k[j], j);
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

/** A drive-ch 4 cell in drive-ch 5's order, in place: 4 had the unpack
 * offset in `p`'s flags >> 3, and `e`'s id and other's document last. Read
 * for one cycle of builds, so that a Worker deployed before the files are
 * rebuilt reads the files served, and the files after it the Worker before;
 * drop it once no folder of 4 is kept. */
function fromVersion4(doc: CHDoc): void {
  const p: number[] = [];
  for (let j = 0; j < doc.p.length; j += 3) p.push(doc.p[j], doc.p[j + 1], doc.p[j + 2] >> 3, doc.p[j + 2] & 7);
  const e: number[] = [];
  for (let j = 0; j < doc.e.length; j += W) e.push(...doc.e.slice(j, j + 4), doc.e[j + 8], doc.e[j + 9], ...doc.e.slice(j + 4, j + 8));
  doc.p = p;
  doc.e = e;
}

/** The version of a hierarchy file, checked to be one read here. */
function versionOf(ch: MokujiIndex): number {
  const a = attrs(ch);
  if (!a["drive-ch"]) throw new Error("not a drive-ch file");
  const v = Number(a["drive-ch"]);
  if (v !== 4 && v !== 5) throw new Error("a drive-ch file of another version: build it again");
  return v;
}

/** A hierarchy file's core document, checked to be a hierarchy of a
 * version read here. */
function topDocOf(ch: MokujiIndex): number {
  versionOf(ch);
  return Number(attrs(ch)["top-doc"]);
}

/** A hierarchy's core, read (DriveCH.readCore): the cell of its top
 * vertices, which every search over the hierarchy reads whole in its first
 * round, 3 MB stored and 9.5 MB of JSON for Japan's drive-ch2. A server
 * keeps it and gives it to the DriveCH of each request (driveOver), which
 * then reads it neither from the file nor from its JSON. Nothing changes it. */
export interface CHCore {
  /** The hierarchy file it was read from. */
  file: MokujiIndex;
  /** As this file's own search reads it; null for a file mokuji searches. */
  cell: CHCell | null;
  /** As mokuji reads it, for a file it searches (searchedByMokuji). */
  routing?: HierarchyCore;
}

/** Whether mokuji/routing searches a hierarchy file: one that declares
 * graph-ch (drive-ch 5, over a drive file that declares graph-cells), for
 * drives on motorways. Off them a hierarchy is of costs weighed (ch.ts),
 * which graph-ch does not describe, and this file's search reads it. */
export function searchedByMokuji(ch: MokujiIndex): boolean {
  return ch.profile?.id === "graph-ch" && Boolean(attrs(ch).motorways ?? true);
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

/** A hierarchy edge unpacked: a shortcut's two children, or an original
 * edge's record and what its weight adds to its time driven. */
type Unpacked = { shortcut: number[]; original?: undefined } | { original: number[]; extra: number; shortcut?: undefined };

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
  /** What its weight adds to its time driven: a drive edge's from the
   * search, an original's from its unpack record. */
  extra?: number;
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
  keyDoc = new KeyMap(); // level-0 key → its document here, as far as known
  precision: number;
  /** The levels the hierarchy is over: level 0, or levels 0 and 1. */
  levels: number;
  /** Whether it is for drives on motorways (or off them). */
  motorways: boolean;
  /** Off motorways, what it was built with, and what the search does with
   * the drive file's edges near the ends: OFF_MOTORWAYS, or KEEP_OFF_ALL
   * for a hierarchy built before the bits. */
  offMotorways: OffMotorways;
  /** mokuji's search through the hierarchy (searchedByMokuji), or null. */
  hierarchy: RoutingHierarchy | null = null;

  /** Rounds of reads: this class's own and, through mokuji's search, its
   * reads of the hierarchy and of the drive file. */
  get rounds(): number {
    return this.ownRounds + (this.hierarchy ? this.hierarchy.rounds + this.graph.rounds : 0);
  }
  set rounds(n: number) {
    this.ownRounds = n - (this.hierarchy ? this.hierarchy.rounds + this.graph.rounds : 0);
  }
  private ownRounds = 0;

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
    if (searchedByMokuji(ch)) return { file: ch, cell: null, routing: await RoutingHierarchy.readCore(ch) };
    const top = topDocOf(ch);
    const [text] = await ch.payloadSpan([top]);
    return { file: ch, cell: chCell(text, top, versionOf(ch)) };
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
    if (searchedByMokuji(ch)) {
      if (!graph.routing) throw new Error("a hierarchy that declares graph-ch over a drive file that declares no graph-cells: build them again together");
      this.hierarchy = new RoutingHierarchy(ch, graph.routing, core?.routing);
      if (core && !core.routing) throw new Error("a hierarchy's core read for this file's own search, which mokuji's searches");
    } else if (core && !core.cell) throw new Error("a hierarchy's core read for mokuji's search, which does not search this file");
    this.unit = graph.unit;
    this.precision = Number(a["geohash-precision"]);
    // The levels the hierarchy is over: level 0, or levels 0 and 1. A vertex
    // is in it by its level-0 key, or its level-1 key where it has none.
    this.levels = Number(a.levels ?? 1);
    this.motorways = Boolean(a.motorways ?? true);
    // Off motorways, the drive file's edges near the ends are taken as the
    // hierarchy's were, and as a drive without it (DriveGraph) takes them:
    // one built otherwise (ch.ts --avoid-bits, --penalise-bits, --penalty)
    // is refused. One without the attrs, or keeping off every bit and
    // weighing none (as this branch's first build wrote), is KEEP_OFF_ALL.
    this.offMotorways = KEEP_OFF_ALL;
    if (a["avoid-bits"] !== undefined) {
      const built = { avoid: Number(a["avoid-bits"]), penalise: Number(a["penalty-bits"] ?? 0), penalty: Number(a.penalty ?? 1) };
      const same = (p: OffMotorways) => built.avoid === p.avoid && built.penalise === p.penalise && (built.penalise === 0 || built.penalty === p.penalty);
      if (same(OFF_MOTORWAYS)) this.offMotorways = OFF_MOTORWAYS;
      else if (!same(KEEP_OFF_ALL))
        throw new Error(`a hierarchy that keeps off motorway bits ${built.avoid} and weighs bits ${built.penalise} at ${built.penalty} times, not a drive off motorways (${JSON.stringify(OFF_MOTORWAYS)})`);
    }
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
    const version = versionOf(this.ch);
    for (const d of want) this.keep(d === core?.doc ? core : chCell(textOf.get(d)!, d, version));
    lap(this.phases, "parse", parse);
  }

  /** A cell, kept: the documents of the keys it names noted, its vertices'
   * first, then its edges' other ends', as read. */
  private keep(c: CHCell): void {
    for (let j = 0; j < c.k.length; j++) this.keyDoc.set(c.k[j], c.doc);
    for (let o = 0; o < c.e.length; o += W) this.keyDoc.set(c.e[o + 2], c.e[o + 5]);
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
    const version = versionOf(this.ch);
    want.forEach((d, i) => {
      // `c`: [id, tenths of a second driven] of the originals weighed (off
      // motorways, a road weighed at `penalty` times its time).
      const { s, o, c } = JSON.parse(texts[i]) as { s: number[]; o: number[]; c?: number[] };
      const byId = new Map<number, Unpacked>();
      const driven = new Map<number, number>();
      for (let j = 0; j < (c ?? []).length; j += 2) driven.set(c![j], c![j + 1]);
      for (let j = 0; j < s.length; j += 4) byId.set(s[j], { shortcut: s.slice(j + 1, j + 4) });
      // Kept in the order the search reads, which is drive-ch 4's: dm, level,
      // the keys, the point, segment, place.
      const v4 = version === 4;
      for (let j = 0; j < o.length; j += 9) byId.set(o[j], { original: v4 ? o.slice(j + 1, j + 9) : [o[j + 6], ...o.slice(j + 1, j + 6), o[j + 7], o[j + 8]], extra: (driven.get(o[j]) ?? 0) * (this.offMotorways.penalty - 1) });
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
    const doc = this.keyDoc.find(key);
    return doc < 0 ? null : doc;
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
    return { p: [v.c.p[v.i * PW] / 1e6, v.c.p[v.i * PW + 1] / 1e6], dead: v.c.p[v.i * PW + 3] & 2, ban: v.c.ban.get(v.i), multi: v.c.multi.get(v.i), level: g.levelOfDoc(doc) };
  }

  /** Whether info(key) is not null, as cheaply as the search needs it asked. */
  known(key: number): boolean {
    if (this.graph.cells.has(Math.floor(key / this.unit))) return true;
    const doc = this.keyDoc.get(key);
    const c = doc === undefined ? undefined : this.chCells.get(doc);
    return c !== undefined && c.local.has(key);
  }

  /** The quickest drive between two points ([lon, lat]). `radius` defaults
   * to the hierarchy's; `motorways` has to be the hierarchy's own. */
  async route(from: LonLat, to: LonLat, options: Omit<DriveSearchOptions, "prefetch" | "offMotorways"> = {}): Promise<DriveResult> {
    // Over two levels, the hierarchy has the main roads: the drive file's are
    // needed only as near the ends as the streets.
    const radius = options.radius ?? (this.levels === 2 ? [Infinity, 3000, 3000] : [Infinity, 10000, 3000]);
    // A hierarchy is of level 0 with or without its motorways, and drives only one way.
    const motorways = options.motorways ?? true;
    if (this.motorways !== motorways) throw new Error(`this hierarchy is for drives ${motorways ? "off" : "on"} motorways`);
    if (this.hierarchy) return this.routeThrough(this.hierarchy, from, to, { ...options, radius });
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

  /** route() through mokuji's search (searchedByMokuji): DriveGraph's, with
   * the drive's rules at the hierarchy's edges too (drive-rules.ts). */
  private routeThrough(
    hierarchy: RoutingHierarchy,
    from: LonLat,
    to: LonLat,
    { radius, turns = true, maxCells = 3000, motorways = true, detail = true }: Omit<DriveSearchOptions, "prefetch" | "radius"> & { radius: number[] },
  ): Promise<DriveResult> {
    const g = this.graph;
    const t0 = performance.now();
    const L = hierarchy.params.levels;
    if (radius.slice(L).some((r) => !Number.isFinite(r))) throw new Error(`the hierarchy needs finite radii for levels ${L} and on`);
    // On motorways only: no rule weighs a step, and the time driven is the cost (routeOver).
    if (!motorways) throw new Error("mokuji's search through a hierarchy is for drives on motorways");
    if (detail && g.hasDetail) g.openLines().catch(() => {});
    // Over two levels the drive file's level-1 cells near the ends are read
    // (routeOver's allowedNear) though the hierarchy follows level 1: as the
    // package's own search reads them, so rounds and bytes compare.
    return g.routeOver(g.routing!, from, to, { prefetch: "none", radius, maxCells, turns, motorways, offMotorways: OFF_MOTORWAYS, detail }, t0, {
      hierarchy,
      // Its core, and its cells within the reach of the levels below it
      // about the points asked for (cellsNear). mokuji covers the vertices
      // they snap to as well: where one is far from its point, its search
      // reads a round more.
      ahead: async (r) => {
        const reach = Math.max(...r.slice(L));
        const near = await Promise.all([from, to].map((p) => hierarchy.cellsNear(p, reach)));
        return [...new Set([hierarchy.core, ...near.flat()])];
      },
      wider: (r) => {
        const wider = r.map((x) => x * 3);
        if (L === 2) wider[1] = Math.max(wider[1], 30000);
        return wider;
      },
      counter: this,
      stats: () => this.stats,
    });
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
        const lat = c.p[i * PW + 1] / 1e6;
        if (!apartByLatitude(lat, to[1], reach) && metres(c.p[i * PW] / 1e6, lat, to[0], to[1]) <= reach) entries.push(c.k[i]);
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
        const lat = c.p[i * PW + 1] / 1e6;
        if (apartByLatitude(lat, from[1], reach) || metres(c.p[i * PW] / 1e6, lat, from[0], from[1]) > reach) continue;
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
    const offMotorways = this.offMotorways;
    const keyDoc = this.keyDoc;
    const chCells = this.chCells;
    const chLevels = this.levels;
    // What the search asks of a key, looked up once and without an object:
    // probe() sets these. Its vertex, from its drive cell if read, else from
    // its cell here, as info() gives it; whether it is found (known()); whether
    // it is a vertex of the hierarchy, found or not: every level-0 key is, and
    // a key of a level the hierarchy has is unless its drive cell gives it a
    // level-0 key, or, its drive cell not read, unless no edge here names it;
    // and whether a rule is about it (info()'s `ban` or `multi`: a turn not to
    // make there, or a step of a longer rule).
    let atCell: DriveCell | undefined, atI = 0, atC: CHCell | undefined, atLon = 0, atLat = 0, atLevel = 0;
    let atFound = false, atCH = false, atRule = false;
    const probe = (key: number): boolean => {
      const doc = Math.floor(key / unit);
      const level = g.levelOfDoc(doc);
      const cell = g.cells.get(doc);
      if (cell) {
        const i = key % unit;
        atCell = cell;
        atC = undefined;
        atI = i;
        atLon = cell.n[i * 3] / 1e6;
        atLat = cell.n[i * 3 + 1] / 1e6;
        atLevel = cell.level;
        atRule = cell.ban.has(i) || cell.multi.has(i);
        if (level === 0) atCH = true;
        else if (level >= chLevels) atCH = false;
        else {
          atCH = true;
          for (let x = cell.up.start(i), xe = cell.up.end(i); x < xe; x++) {
            if (g.levelOfDoc(Math.floor(cell.up.at(x) / unit)) === 0) {
              atCH = false;
              break;
            }
          }
        }
        return (atFound = true);
      }
      const d = keyDoc.find(key);
      // Every key an edge here names is a vertex's key in the hierarchy.
      atCH = level === 0 || (level < chLevels && d >= 0);
      const c = d < 0 ? undefined : chCells.get(d);
      const i = c ? c.local.find(key) : -1;
      if (i < 0) return (atFound = false);
      atCell = undefined;
      atC = c;
      atI = i;
      atLon = c!.p[i * PW] / 1e6;
      atLat = c!.p[i * PW + 1] / 1e6;
      atLevel = level;
      atRule = c!.ban.has(i) || c!.multi.has(i);
      return (atFound = true);
    };
    probe(b.key);
    const goalLon = atLon, goalLat = atLat;
    const perMetre = (10 / (motorways ? g.maxSpeed : g.maxSpeedOff)) * 0.99;
    const bound = (lon: number, lat: number) => metres(lon, lat, goalLon, goalLat) * perMetre;
    // A vertex is one place at every level: the goal is reached at any of its keys (a few).
    const goalKeys = [b.key, ...(atCell!.up.get(atI) ?? [])];
    const near = (lon: number, lat: number, level: number) => Math.min(metres(lon, lat, from[0], from[1]), metres(lon, lat, to[0], to[1])) <= radius[level];
    // A state is a key, the segment it came by where a rule is about it (0
    // elsewhere), the key it came from, the longer rules it is part way
    // along, and the phase (0 up, 1 down); ignoring the turns, the key and
    // the phase. Each is numbered, and kept by its number (states.ts).
    const states = new States();
    /** The state of these parts, or -1 if none has been met; with `make`,
     * made if none. `rule`: whether a rule is about the key (probe's `atRule`). */
    const stateOf = (key: number, rule: boolean, seg: number, back: number[], along: number[][], phase: number, make = false): number => {
      let s = 0, b = -1, al = "";
      if (turns) {
        s = rule ? seg : 0;
        b = back[0] ?? -1;
        if (along.length) al = along.map((x) => x.join(".")).join(",");
      }
      return make ? states.make(key, s, b, al, phase) : states.find(key, s, b, al, phase);
    };
    // The keys of a vertex at every level, from its drive cell or its cell here, as far as either is read.
    // Kept once its drive cell is read, after which they do not change; the
    // arrays are shared by the moves, which only read them.
    // From its cell here, kept too, but given only while its drive cell is
    // not read: a cell here never changes, and names a key's vertex once
    // found. Each by an index into `keyLists`.
    const keyLists: number[][] = [];
    const keysOf = new KeyMap(1024), keysOfCH = new KeyMap(1024);
    const list = (key: number, groups: Groups, i: number) => {
      const keys = [key];
      for (let x = groups.start(i), xe = groups.end(i); x < xe; x++) keys.push(groups.at(x));
      return keyLists.push(keys) - 1;
    };
    const allKeys = (key: number): number[] => {
      const known = keysOf.find(key);
      if (known >= 0) return keyLists[known];
      const cell = g.cells.get(Math.floor(key / unit));
      if (cell) {
        const x = list(key, cell.up, key % unit);
        keysOf.set(key, x);
        return keyLists[x];
      }
      const ch = keysOfCH.find(key);
      if (ch >= 0) return keyLists[ch];
      const d = keyDoc.find(key);
      const c = d < 0 ? undefined : chCells.get(d);
      const i = c ? c.local.find(key) : -1;
      if (i < 0) return [key];
      const x = list(key, c!.up, i);
      keysOfCH.set(key, x);
      return keyLists[x];
    };
    // The edges down from a key (the climb's, and near the start), by an index into lists.
    const listsOf = (m: Map<number, { c: CHCell; o: number }[]>) => {
      const index = new KeyMap(m.size);
      const lists: { c: CHCell; o: number }[][] = [];
      for (const [k, list] of m) index.set(k, lists.push(list) - 1);
      return { index, lists };
    };
    const downs = listsOf(down), downsNear = listsOf(downNear);

    // The heap, and its entries' parts by their slots: the cost so far, the
    // key, the segment, the state, the phase, the keys it came from and the
    // rules it is along.
    const heap = new SlotHeap();
    let cap = 1024;
    let sG = new Float64Array(cap), sKey = new Float64Array(cap), sSeg = new Float64Array(cap), sState = new Int32Array(cap), sPhase = new Uint8Array(cap);
    const sBack: number[][] = [], sAlong: number[][][] = [];
    const grow = () => {
      cap *= 2;
      const more = <T extends Float64Array | Int32Array | Uint8Array>(a: T): T => {
        const b = new (a.constructor as new (n: number) => T)(cap);
        b.set(a);
        return b;
      };
      sG = more(sG);
      sKey = more(sKey);
      sSeg = more(sSeg);
      sState = more(sState);
      sPhase = more(sPhase);
    };
    const push = (f: number, gc: number, key: number, seg: number, state: number, back: number[], along: number[][], phase: number) => {
      const s = heap.push(f);
      if (s === cap) grow();
      sG[s] = gc;
      sKey[s] = key;
      sSeg[s] = seg;
      sState[s] = state;
      sPhase[s] = phase;
      sBack[s] = back;
      sAlong[s] = along;
    };

    // A vertex's moves, in parallel arrays used again for every vertex
    // expanded: where to, the cost, decimetres, the segment, whether a
    // change of level, the keys it comes from, the rules it is along, its
    // phase, and the hierarchy's unpack document and id of its edge (-1 for none).
    const mNext: number[] = [], mCost: number[] = [], mExtra: number[] = [], mDm: number[] = [], mSeg: number[] = [], mChange: boolean[] = [];
    const mBack: number[][] = [], mAlong: number[][][] = [], mPhase: number[] = [], mChDoc: number[] = [], mChId: number[] = [];
    let nm = 0;
    const move = (next: number, cost: number, dm: number, seg: number, change: boolean, back: number[], along: number[][], phase: number, chDoc: number, chId: number, extra = 0) => {
      mNext[nm] = next;
      mCost[nm] = cost;
      mExtra[nm] = extra;
      mDm[nm] = dm;
      mSeg[nm] = seg;
      mChange[nm] = change;
      mBack[nm] = back;
      mAlong[nm] = along;
      mPhase[nm] = phase;
      mChDoc[nm] = chDoc;
      mChId[nm] = chId;
      nm++;
    };
    // The moves that improve on what is known, by their place in the arrays: all, and those into the hierarchy and off it.
    const better: number[] = [], zero: number[] = [], off: number[] = [];
    // What probe() said of a better move's key, and its state (-1 if none
    // was met), kept for when nothing is read before the moves are made.
    const bFound: boolean[] = [], bCH: boolean[] = [], bRule: boolean[] = [], bLon: number[] = [], bLat: number[] = [], bLevel: number[] = [], bId: number[] = [];

    probe(a.key);
    const s0 = stateOf(a.key, atRule, 0, [], [], 0, true);
    states.best[s0] = 0;
    push(bound(atLon, atLat), 0, a.key, 0, s0, [], [], 0);
    let expanded = 0, banned = 0, uturns = 0, shortcutsUsed = 0;
    let found: number | null = null;
    let reason = "not connected";
    const cellsBefore = g.cells.size + chCells.size;
    while (heap.size > 0) {
      const slot = heap.pop();
      const gc = sG[slot], key = sKey[slot], seg = sSeg[slot], state = sState[slot], phase = sPhase[slot];
      const back = sBack[slot], along = sAlong[slot];
      sBack[slot] = EMPTY_KEYS;
      sAlong[slot] = EMPTY_RULES;
      if (gc > states.best[state]) continue;
      if (goalKeys.includes(key)) {
        found = state;
        break;
      }
      expanded++;
      if (!probe(key)) throw new Error(`no vertex ${key} read`);
      const fCH = atCH;
      const fCell = atCell, fC = atC, fI = atI, fLon = atLon, fLat = atLat, fLevel = atLevel;
      // A vertex's flags: third in the drive file's `n`, fourth in the hierarchy's `p`.
      const fDead = (fCell ? fCell.n[fI * 3 + 2] : fC!.p[fI * PW + 3]) & 2;
      const fBan = fCell ? fCell.ban.get(fI) : fC!.ban.get(fI);
      const fMulti = fCell ? fCell.multi.get(fI) : fC!.multi.get(fI);
      const ban = turns ? fBan : undefined;
      nm = 0;
      const check = (out: number, fnext: number): number[][] | null => {
        if (ban?.has(`${seg},${out}`)) {
          banned++;
          return null;
        }
        // No rule along and none here: onward() would give none.
        const next = !turns || (!along.length && !fMulti) ? EMPTY_RULES : onward(along, fMulti, seg, out);
        if (!next) {
          banned++;
          return null;
        }
        if (turns && !fDead && back.includes(fnext)) {
          uturns++;
          return null;
        }
        return next;
      };
      if (fCell) {
        // Other levels of this vertex, at no cost; down only near an end (checked below).
        const up = fCell.up;
        for (let x = up.start(fI), xe = up.end(fI); x < xe; x++) move(up.at(x), 0, 0, seg, true, back, along, phase, -1, -1);
        // The drive file's edges: level 0's within radius[1] of an end, as main roads'.
        if (near(fLon, fLat, fLevel === 0 ? 1 : fLevel)) {
          const here = allKeys(key);
          const outs = fCell.out, e = fCell.e;
          for (let x = outs.start(fI), xe = outs.end(fI); x < xe; x++) {
            const j = outs.at(x);
            let cost = e[j + 2], extra = 0;
            if (!motorways) {
              const bits = fCell.motor.get(j);
              if (bits !== undefined) {
                if (bits & offMotorways.avoid) continue;
                if (bits & offMotorways.penalise) {
                  extra = cost * (offMotorways.penalty - 1);
                  cost += extra;
                }
              }
            }
            const out = e[j + 4];
            const next = e[j + 1];
            const ok = check(out, next);
            if (ok) move(next, cost, e[j + 3], out, false, here, ok, phase, -1, -1, extra);
          }
        }
      }
      if (fCH) {
        // Its cell here, as chVertex finds it.
        const d = keyDoc.find(key);
        const vc = d < 0 ? undefined : chCells.get(d);
        const vi = vc ? vc.local.find(key) : -1;
        // Other levels of this vertex, as its drive cell would give them.
        if (!fCell && vi >= 0) {
          const up = vc!.up;
          for (let x = up.start(vi), xe = up.end(vi); x < xe; x++) move(up.at(x), 0, 0, seg, true, back, along, phase, -1, -1);
        }
        const edge = (c: CHCell, o: number, next: number, isDown: boolean) => {
          const e = c.e;
          const ok = check(e[o + 6], e[o + 8]);
          if (!ok) return;
          move(next, e[o + 3], 0, e[o + 7], false, allKeys(e[o + 9]), ok, isDown ? 1 : phase, c.w + c.p[e[o] * PW + 2], e[o + 4]);
        };
        // Up only before going down, but either way within radius[1] of an
        // end, as the drive file's edges there are: down near the start
        // keeps the phase, as a drive edge does.
        const nearEnd = near(fLon, fLat, 1);
        if ((phase === 0 || nearEnd) && vi >= 0) {
          const outs = vc!.out, e = vc!.e;
          for (let x = outs.start(vi), xe = outs.end(vi); x < xe; x++) {
            const o = outs.at(x);
            edge(vc!, o, e[o + 2], false);
          }
        }
        const di = downs.index.find(key);
        if (di >= 0) for (const ref of downs.lists[di]) edge(ref.c, ref.o, ref.c.k[ref.c.e[ref.o]], true);
        if (nearEnd) {
          const ni = downsNear.index.find(key);
          if (ni >= 0) for (const ref of downsNear.lists[ni]) edge(ref.c, ref.o, ref.c.k[ref.c.e[ref.o]], false);
        }
      }
      // Whether each move's next key is in the hierarchy, until the cells
      // below are read (which can tell more of a key at level 1).
      better.length = zero.length = off.length = 0;
      for (let m = 0; m < nm; m++) {
        const next = mNext[m];
        probe(next);
        const z = atCH;
        if (!z && !allowed.has(Math.floor(next / unit))) continue;
        let known = Infinity, id = -1;
        if (atFound) {
          id = stateOf(next, atRule, mSeg[m], mBack[m], mAlong[m], z ? mPhase[m] : 0);
          if (id >= 0) known = states.best[id];
        }
        if (!(gc + mCost[m] < known)) continue;
        bFound[m] = atFound;
        bCH[m] = z;
        bRule[m] = atRule;
        bLon[m] = atLon;
        bLat[m] = atLat;
        bLevel[m] = atLevel;
        bId[m] = id;
        better.push(m);
        (z ? zero : off).push(m);
      }
      if (!better.length) continue;
      // A level-0 vertex reached by a drive edge may be named by no edge here:
      // its document is then found by its point, from its drive cell.
      // Most moves need nothing read: no round, and no turn of the event
      // loop; asked first without making the lists.
      let read = false, unnamedAny = false;
      for (const m of off) if (!g.cells.has(Math.floor(mNext[m] / unit))) read = true;
      for (const m of zero) {
        const d = keyDoc.find(mNext[m]);
        if (d >= 0) {
          if (!chCells.has(d)) read = true;
        } else {
          unnamedAny = true;
          if (!this.known(mNext[m])) read = true;
        }
      }
      // Reading cells can tell more of a key: then each is probed again.
      const fresh = read || unnamedAny;
      if (fresh) {
        const unnamed = zero.filter((m) => keyDoc.find(mNext[m]) < 0);
        const driveDocs = [...off, ...unnamed.filter((m) => !this.known(mNext[m]))].map((m) => Math.floor(mNext[m] / unit));
        const chDocs = zero.map((m) => this.chDocOf(mNext[m]));
        if (read) await this.load(driveDocs, chDocs);
        if (unnamed.length) {
          await this.resolve(unnamed.map((m) => mNext[m]));
          await this.load([], unnamed.map((m) => this.chDocOf(mNext[m])));
        }
      }
      if (g.cells.size + chCells.size - cellsBefore > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (const m of better) {
        const next = mNext[m];
        let nLon: number, nLat: number, nLevel: number, nCH: boolean, nRule: boolean;
        if (fresh) {
          if (!probe(next)) continue;
          (nLon = atLon), (nLat = atLat), (nLevel = atLevel), (nCH = atCH), (nRule = atRule);
        } else {
          if (!bFound[m]) continue;
          (nLon = bLon[m]), (nLat = bLat[m]), (nLevel = bLevel[m]), (nCH = bCH[m]), (nRule = bRule[m]);
        }
        // Descending is allowed only where the lower level may be used.
        if (mChange[m] && nLevel > fLevel && !near(nLon, nLat, nLevel)) continue;
        const ng = gc + mCost[m];
        // Off the hierarchy, a drive may go up it again when it comes back to it.
        const nextPhase = nCH ? mPhase[m] : 0;
        // A state met already is the same state (none is ever dropped).
        const ns = !fresh && bId[m] >= 0 ? bId[m] : stateOf(next, nRule, mSeg[m], mBack[m], mAlong[m], nextPhase, true);
        if (ng >= states.best[ns]) continue;
        states.best[ns] = ng;
        states.prev[ns] = state;
        states.prevDm[ns] = mDm[m];
        states.prevSeg[ns] = mChange[m] ? 0 : mSeg[m];
        states.prevDoc[ns] = mChDoc[m];
        states.prevId[ns] = mChId[m];
        states.prevLevel[ns] = nLevel;
        states.prevChange[ns] = mChange[m] ? 1 : 0;
        states.prevExtra[ns] = mExtra[m];
        push(ng + bound(nLon, nLat), ng, next, mSeg[m], ns, mBack[m], mAlong[m], nextPhase);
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
      steps.push({ from: key, to: states.key[st], key, dm: states.prevDm[st], seg: states.prevSeg[st], ch, level: states.prevLevel[st], change: states.prevChange[st] === 1, extra: states.prevExtra[st] });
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
        if (rec.original) next.push({ ...s, rec: rec.original, extra: rec.extra });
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
    let extra = 0;
    for (const s of todo) extra += s.extra ?? 0;
    const line: LonLat[] = [];
    for (const k of keys) {
      const pt = this.info(k)?.p ?? points.get(k) ?? this.pointCH(k);
      if (!pt) continue;
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    const km = levels[0] + levels[1] + levels[2];
    const cost = states.best[found];
    const out: Omit<DriveResult, "rounds" | "stats"> = { ...result, seconds: Math.round((cost - extra) / 10), costExact: cost, km: +km.toFixed(2), metres: Math.round(km * 1000), kmByLevel: levels.map((x) => +x.toFixed(1)), line, keys, segs, shortcutsUsed, unpackRounds };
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
    return [v.c.p[v.i * PW] / 1e6, v.c.p[v.i * PW + 1] / 1e6];
  }
}
