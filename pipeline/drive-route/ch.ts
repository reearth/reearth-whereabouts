// Contraction hierarchies over level 0 (motorways and trunk roads) of the
// driving graph, or with --levels=2 over levels 0 and 1 (main roads too),
// written as a second mokuji file beside drive.mokuji that names its
// vertices by drive.mokuji's own keys: a vertex's level-0 key, or its
// level-1 key where it has none.
//
//   node --max-old-space-size=8192 pipeline/drive-route/ch.ts work/drive-route work/drive-route/drive.mokuji work/drive-route/drive-ch.mokuji [core size] [--no-motorways] [--levels=2]
//
// Over level 0 alone, a drive leaves the hierarchy only within radius[1] of
// its ends, and misses a quicker way by main roads in the middle. Over two
// levels the hierarchy has them. Over two levels, give a core size of
// 20,000: all of Japan has 10,290 vertices a turn rule is about, more than
// 8,000, and a core of those alone is dense (1 million edges) and slow to
// reach.
//
// With --no-motorways, the hierarchy is for drives off motorways, as the
// package's OFF_MOTORWAYS has them (edges.tsv's motorway bits: 1 class
// motorway and its links, 2 自動車専用道路, 4 toll): of level 0 less the
// edges with a bit of `avoid` (1), and with those with a bit of `penalise`
// (2 or 4) weighed at `penalty` (5) times their time. A second file, as the
// shortcuts of one are not those of the other. --avoid-bits=N,
// --penalise-bits=M and --penalty=F build another (which the package
// refuses until a search asks for it); the file says the three as attrs
// "avoid-bits", "penalty-bits" and "penalty".
//
// The vertices are contracted in turn, least important first, until the
// core size (default 8,000) are left: those are the core, with the vertices a
// turn rule is about (a one-step ban, a step of a longer rule, an end of a
// piece of a segment between a rule's steps), which are never contracted.
// Contracting every vertex but those would join nearly every pair of them
// by a shortcut; a larger core stays sparse, and is small enough to be read
// whole. A
// shortcut stands for a path through contracted vertices only, so no rule is
// ever about a vertex inside one, and the core is searched, as now, with the
// segment the car came by and the rules it is along. A shortcut records the
// segment it leaves by and the one it arrives by, and the vertex after its
// start and the one before its end, for the turn rules and U-turns at its
// ends; a path proves a shortcut needless (a witness) only if it leaves and
// arrives by the same segments where an end is a core vertex, and passes a
// core vertex only by a move no rule is about there (not a banned turn, not a
// step of a longer rule, not along a segment between steps, not a U-turn).
//
// Documents: one for each geohash-5 cell with vertices outside the core,
// keyed `c<geohash>`, and last the top, keyed `top`: the core, which every
// long search reaches, read with the first round. An edge names the
// document of its other vertex, so a search follows it without the
// dictionary. Payload, JSON:
//   k  the vertices' keys
//   p  [lon * 1e6, lat * 1e6, the vertex's unpack document less w, flags]
//      (flags: bit 2 a dead end, as in drive.mokuji; bit 4 core)
//   w  the document's first unpack document
//   u  the vertices' keys at the drive file's other levels, as [index into k, key]
//   e  the edges each owns: [vertex, kind, other key, tenths of a second,
//      id, other's document, first segment, last segment, key after the
//      start, key before the end]
//      kind 0: up, from the vertex to a higher one; 1: down, from a higher
//      one (other) to the vertex; 2: between two core vertices, from the
//      vertex. An original edge has its link as first and last: its signed
//      segment where a rule is about it, else 0, as drive.mokuji has it.
//   t, q  the turns and the steps of longer rules at its core vertices, as
//      drive.mokuji's (indices into k): graph-ch's transitions and sequences.
// Then the unpack documents, read only for a drive's path, from
// attrs["unpack-start"] on: each document's edges, by the vertex that owns
// them, ordered along a Z-curve over the vertices' points and cut after
// UNPACK_RECORDS or more (never between two of one vertex's), so that a path,
// which uses a few edges in each cell it crosses, reads a few hundred of them
// there and not the tens of thousands a city's cell owns:
//   s  the shortcuts: [id, first child id, second child id, the children's
//      unpack document] (the children are owned by its middle vertex)
//   o  the original edges: [id, level, the start's key at that level, the
//      end's, the end's lon * 1e6, lat * 1e6, tenths of a second driven
//      (the drive file's cost, whatever the hierarchy weighed it), decimetres, segment, its
//      place among the edges of its start's cell in drive.mokuji (graph-ch's
//      `places`), by which its line is found in the line file
//      (drive-lines.mokuji, bound to the same drive.mokuji)] (the start's
//      point is the step before's end's)
//
// The file follows mokuji's graph-ch profile with `ends` (an edge's segments
// and the vertices after its start and before its end, the hierarchy's names
// of them), `turn-back` [3, 2] (the dead end's flag in `p`) and `places`, so
// that mokuji/routing keeps to drive.mokuji's turn rules through it as over
// drive.mokuji itself.

import { createHash } from "node:crypto";
import { createReadStream, openAsBlob, readFileSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { MokujiBuilder, MokujiIndex, encodeMetadata, geohash, writeParams } from "mokuji";
import { OFF_MOTORWAYS } from "../../packages/whereabouts/src/route/drive.ts";

const args = process.argv.slice(2);
// What is done with edges.tsv's motorway bits (see the top): none of it on motorways.
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const custom = ["avoid-bits", "penalise-bits", "penalty"].some((x) => flag(x) !== undefined);
const noMotorways = args.includes("--no-motorways") || custom;
const base = noMotorways ? OFF_MOTORWAYS : { avoid: 0, penalise: 0, penalty: 1 };
const AVOID = Number(flag("avoid-bits") ?? base.avoid), PENALISE = Number(flag("penalise-bits") ?? base.penalise), PENALTY = Number(flag("penalty") ?? base.penalty);
if (![AVOID, PENALISE].every((x) => Number.isInteger(x) && x >= 0 && x <= 7)) throw new Error("--avoid-bits and --penalise-bits are 0 to 7");
if (!(Number.isInteger(PENALTY) && PENALTY >= 1)) throw new Error("--penalty is a whole number, 1 or more");
// --levels=2: over levels 0 and 1 (main roads too), not level 0 alone.
const LEVELS = Number(args.find((a) => a.startsWith("--levels="))?.slice("--levels=".length) ?? 1);
if (LEVELS !== 1 && LEVELS !== 2) throw new Error("--levels is 1 or 2");
const [dir, drivePath, outPath, coreArg] = args.filter((a) => !a.startsWith("--"));
if (!dir || !drivePath || !outPath) {
  console.error("usage: node pipeline/drive-route/ch.ts <dir> <drive.mokuji> <out drive-ch.mokuji> [core size, default 8000] [--no-motorways [--avoid-bits=N] [--penalise-bits=M] [--penalty=F]] [--levels=2]");
  process.exit(2);
}
const CORE = Number(coreArg ?? 8000);
// drive.mokuji, which this file is bound to: built by build.ts from the same
// keys.tsv as the one read here, and with mokuji 0.4.0 or later.
const driveBlob = await openAsBlob(drivePath);
const drive = await MokujiIndex.open({ read: async (o: number, l: number) => new Uint8Array(await driveBlob.slice(o, o + l).arrayBuffer()), size: driveBlob.size });
// graph-ch is over a graph-cells network: the package searches a hierarchy with mokuji/routing.
if (drive.profile?.id !== "graph-cells") throw new Error(`${drivePath} declares no graph-cells profile: build it again (build.ts)`);
if (!drive.digest) throw new Error(`${drivePath} has no digest: build it with mokuji 0.4.0 or later`);
// Turn rules as graph-cells' transitions (drive-route 2), which this file's are as.
if (Number(drive.attrs["drive-route"]) !== 2 || drive.profile.params["edge-link"] !== 4) throw new Error(`${drivePath} is a drive file of another version: build it again (build.ts, drive-route 2)`);
const UNIT = 2 ** 20;
const CELLS = drive.numDocs;
const t0 = performance.now();
const read = (name: string) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
// The big files are read as streams.
async function eachLine(name: string, f: (fields: string[]) => void) {
  const lines = createInterface({ input: createReadStream(join(dir, name)), crlfDelay: Infinity });
  for await (const line of lines) if (line) f(line.split("\t"));
}

// prepare.py's vertex id → its key here: its level-0 key, or over two
// levels its level-1 key where it has no level-0 one (a vertex is one place
// at every level, so the hierarchy has it once); and its key at each level.
const key0 = new Map<number, number>();
const keysOf = new Map<number, [number, number, number]>(); // its keys at levels 0, 1, 2 (-1 for none)
let N = 0;
await eachLine("keys.tsv", ([v, k0, k1, k2]) => {
  N = Math.max(N, +v + 1);
  const k = +k0 >= 0 ? +k0 : LEVELS === 2 && +k1 >= 0 ? +k1 : -1;
  if (k < 0) return;
  key0.set(+v, k);
  keysOf.set(+v, [+k0, +k1, +k2]);
});
const keyAt = (L: number, v: number) => keysOf.get(v)![L];
const ids = [...key0.keys()];
const index = new Map(ids.map((v, i) => [v, i])); // vertex id → index here
const n = ids.length;
const keyOf = (i: number) => key0.get(ids[i])!;

// Dead ends over every level, as build.ts marks them; the level-0 edges.
const firstOn = new Int32Array(N).fill(-1);
const manyOn = new Uint8Array(N);
const turning = new Set<number>();
for (const row of read("turns.tsv")) turning.add(+row.split("\t")[0]);
const multi = read("multiturns.tsv").map((r) => r.split("\t").map(Number)); // rule step vertex from to last
for (const [, , v] of multi) turning.add(v);
const between = new Set(multi.filter((r) => !r[5]).map((r) => Math.abs(r[4]) - 1));
// The segments (as seg + 1) a rule is about: those that are links in the file.
const linked = new Set<number>();

// Directed edges, growable: original first, then shortcuts.
// An original edge keeps its level (a shortcut has -1), so that a path
// unpacked names its vertices by the keys of the level it drove.
const E = { from: [] as number[], to: [] as number[], cost: [] as number[], dm: [] as number[], first: [] as number[], last: [] as number[], fnext: [] as number[], lprev: [] as number[], c1: [] as number[], c2: [] as number[], mid: [] as number[], level: [] as number[] };
function addEdge(a: number, b: number, cost: number, dm: number, first: number, last: number, fnext: number, lprev: number, c1: number, c2: number, mid: number, level = -1) {
  E.from.push(a); E.to.push(b); E.cost.push(cost); E.dm.push(dm); E.first.push(first); E.last.push(last);
  E.fnext.push(fnext); E.lprev.push(lprev); E.c1.push(c1); E.c2.push(c2); E.mid.push(mid); E.level.push(level);
  return E.from.length - 1;
}
const core = new Uint8Array(n);
let leftOff = 0, weighed = 0;
const driven = new Map<number, number>(); // an original → its tenths of a second driven, its cost in drive.mokuji
// An original's place among the edges of its start's cell in drive.mokuji,
// counted as build.ts writes them: edges.tsv's order, each edge from its a
// and then from its b, motorways included.
const placeOf = new Map<number, number>();
const counted = new Int32Array(CELLS);
await eachLine("edges.tsv", (row) => {
  const [a, b, fwd, bwd, m, L, seg, motorway] = row.map(Number);
  for (const [u, w, t] of [[a, b, fwd], [b, a, bwd]]) {
    if (t < 0) continue;
    if (firstOn[u] === -1) firstOn[u] = w;
    else if (firstOn[u] !== w) manyOn[u] = 1;
  }
  if (between.has(seg)) for (const v of [a, b]) if (index.has(v)) core[index.get(v)!] = 1;
  if (L >= LEVELS) return;
  const fwdPlace = fwd >= 0 ? counted[Math.floor(keyAt(L, a) / UNIT)]++ : -1;
  const bwdPlace = bwd >= 0 ? counted[Math.floor(keyAt(L, b) / UNIT)]++ : -1;
  if (motorway & AVOID) {
    leftOff++;
    return;
  }
  const ia = index.get(a)!, ib = index.get(b)!;
  const dm = Math.round(m * 10);
  // A road weighed: its weight here, its time driven in the unpack document.
  const k = motorway & PENALISE ? PENALTY : 1;
  if (k > 1) weighed++;
  // Its segment, signed by the way it is driven, as its first and last
  // while contracting: a witness and the grouping of a vertex's neighbours
  // tell edges apart by it. The file has the link instead (wire()). prepare.py
  // writes no edge from a vertex to itself, so no vertex has a loop to be
  // kept in the core for.
  const link = seg + 1;
  if (turning.has(a) || turning.has(b) || between.has(seg)) linked.add(link);
  if (fwd >= 0) {
    const e = addEdge(ia, ib, fwd * k, dm, link, link, ib, ia, -1, -1, -1, L);
    driven.set(e, fwd);
    placeOf.set(e, fwdPlace);
  }
  if (bwd >= 0) {
    const e = addEdge(ib, ia, bwd * k, dm, -link, -link, ia, ib, -1, -1, -1, L);
    driven.set(e, bwd);
    placeOf.set(e, bwdPlace);
  }
});
for (const v of turning) if (index.has(v)) core[index.get(v)!] = 1;
// An edge's link as drive.mokuji has it (build.ts): its signed segment where a
// rule is about it, else 0 (graph-ch: an original's ends are its link twice).
const wire = (signed: number) => (linked.has(Math.abs(signed)) ? signed : 0);
const originals = E.from.length;
// The places counted as the drive file's cells have their edges, on a few of
// them: keys.tsv and edges.tsv are this drive.mokuji's.
{
  const upper = (drive.profile.params["level-starts"] as number[])[LEVELS] ?? CELLS;
  const sample = [...new Set([0, 1, Math.floor(upper / 3), Math.floor(upper / 2), upper - 1])].filter((d) => d >= 0 && d < upper);
  const texts = await drive.payloadSpan(sample);
  sample.forEach((d, i) => {
    const edges = JSON.parse(texts[i]).e.length / 5;
    if (edges !== counted[d]) throw new Error(`cell ${d} has ${edges} edges, edges.tsv ${counted[d]}: keys.tsv or edges.tsv is not this drive.mokuji's`);
  });
}
// The moves a rule is about at each core vertex, "from,to" (index here → set).
const ruled = new Map<number, Set<string>>();
const rule = (v: number, a: number, b: number) => {
  const i = index.get(v);
  if (i === undefined) return;
  if (!ruled.has(i)) ruled.set(i, new Set());
  ruled.get(i)!.add(`${a},${b}`);
};
for (const row of read("turns.tsv")) {
  const [v, a, b] = row.split("\t").map(Number);
  rule(v, a, b);
}
for (const [, , v, a, b] of multi) rule(v, a, b);
const free = (x: number, last: number, e: number) =>
  !ruled.get(x)?.has(`${last},${E.first[e]}`) && !(last === E.first[e] && between.has(Math.abs(last) - 1));

const out: number[][] = Array.from({ length: n }, () => []);
const inn: number[][] = Array.from({ length: n }, () => []);
for (let e = 0; e < originals; e++) {
  out[E.from[e]].push(e);
  inn[E.to[e]].push(e);
}
const contracted = new Uint8Array(n);
const rank = new Int32Array(n).fill(-1);
const deleted = new Int32Array(n);
const depth = new Int32Array(n);

class Heap {
  a: [number, number][] = [];
  get size() { return this.a.length; }
  peek() { return this.a[0]; }
  push(x: [number, number]) {
    const a = this.a;
    a.push(x);
    for (let i = a.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop()!;
    if (a.length) {
      a[0] = last;
      for (let i = 0; ;) {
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

// The cheapest alive edges into and out of v, grouped as a witness must
// match them: by the vertex, and by the segment where that vertex is core.
function neighbours(v: number) {
  const ins = new Map<string, number>(), outs = new Map<string, number>();
  for (const e of inn[v]) {
    const u = E.from[e];
    if (contracted[u] || u === v) continue;
    const g = core[u] ? `${u}:${E.first[e]}` : `${u}`;
    if (!ins.has(g) || E.cost[e] < E.cost[ins.get(g)!]) ins.set(g, e);
  }
  for (const e of out[v]) {
    const w = E.to[e];
    if (contracted[w] || w === v) continue;
    const g = core[w] ? `${w}:${E.last[e]}` : `${w}`;
    if (!outs.has(g) || E.cost[e] < E.cost[outs.get(g)!]) outs.set(g, e);
  }
  return { ins: [...ins.values()], outs: [...outs.values()] };
}

// Dijkstra from u over alive vertices but v, leaving u by `first` if u is
// core, and passing core vertices only by moves no rule is about; the
// cheapest arrival at each vertex, and at each core vertex by each last
// segment (and the edge it came by, for U-turns).
function witness(u: number, v: number, first: number | null, limit: number, settle: number) {
  const dist = new Map<number | string, number>();
  const by = new Map<string, number>(); // core state → the edge it came by
  const heap = new Heap();
  const states: (number | string)[] = [];
  const relax = (e: number, g: number) => {
    const w = E.to[e];
    if (contracted[w] || w === v) return;
    const d = g + E.cost[e];
    if (d > limit) return;
    if (w === u) {
      // Back at a core start, by some segment: a witness for a loop, and no further.
      if (core[u] && d < (dist.get(`${u}:${E.last[e]}`) ?? Infinity)) dist.set(`${u}:${E.last[e]}`, d);
      return;
    }
    const k = core[w] ? `${w}:${E.last[e]}` : w;
    if (d < (dist.get(k) ?? Infinity)) {
      dist.set(k, d);
      if (core[w]) by.set(k as string, e);
      states.push(k);
      heap.push([d, states.length - 1]);
    }
  };
  for (const e of out[u]) if (first === null || E.first[e] === first) relax(e, 0);
  let settled = 0;
  while (heap.size && settled < settle) {
    const [d, i] = heap.pop();
    const k = states[i];
    if (d > dist.get(k)!) continue;
    settled++;
    if (typeof k === "number") {
      for (const e of out[k]) relax(e, d);
    } else {
      const x = Number(k.split(":")[0]);
      const came = by.get(k)!;
      for (const e of out[x]) if (free(x, E.last[came], e) && E.fnext[e] !== E.lprev[came]) relax(e, d);
    }
  }
  return (w: number, last: number) => (core[w] ? dist.get(`${w}:${last}`) : dist.get(w)) ?? Infinity;
}

function shortcuts(v: number, settle: number, add: boolean) {
  const { ins, outs } = neighbours(v);
  let count = 0;
  for (const e1 of ins) {
    const u = E.from[e1];
    let most = 0;
    // A loop back to u matters only at a core vertex, where it can get round a turn not to make.
    for (const e2 of outs) if (E.to[e2] !== u || core[u]) most = Math.max(most, E.cost[e2]);
    if (!most) continue;
    const best = witness(u, v, core[u] ? E.first[e1] : null, E.cost[e1] + most, settle);
    for (const e2 of outs) {
      const w = E.to[e2];
      if (w === u && !core[u]) continue;
      // No shortcut turns round in the road at v, which route.js allows only at a dead end.
      if (E.lprev[e1] === E.fnext[e2] && manyOn[ids[v]]) continue;
      const need = E.cost[e1] + E.cost[e2];
      if (best(w, E.last[e2]) <= need) continue;
      count++;
      if (add) {
        const s = addEdge(u, w, need, E.dm[e1] + E.dm[e2], E.first[e1], E.last[e2], E.fnext[e1], E.lprev[e2], e1, e2, v);
        out[u].push(s);
        inn[w].push(s);
      }
    }
  }
  return { count, degree: ins.length + outs.length };
}

const priority = (v: number) => {
  const { count, degree } = shortcuts(v, 60, false);
  return count - degree + deleted[v] + depth[v];
};
const heap = new Heap();
for (let v = 0; v < n; v++) if (!core[v]) heap.push([priority(v), v]);
let order = 0;
const ruledCount = core.reduce((s, c) => s + c, 0);
while (heap.size && n - order > Math.max(CORE, ruledCount)) {
  const [, v] = heap.pop();
  if (contracted[v]) continue;
  const p = priority(v);
  if (heap.size && p > heap.peek()[0]) {
    heap.push([p, v]);
    continue;
  }
  shortcuts(v, 500, true);
  contracted[v] = 1;
  rank[v] = order++;
  if (order % 50000 === 0) console.error(`${Math.round((performance.now() - t0) / 1000)} s: ${order} of ${n} contracted, ${E.from.length - originals} shortcuts`);
  const seen = new Set<number>();
  for (const e of [...inn[v], ...out[v]]) {
    const x = E.from[e] === v ? E.to[e] : E.from[e];
    if (contracted[x] || seen.has(x)) continue;
    seen.add(x);
    deleted[x]++;
    depth[x] = Math.max(depth[x], depth[v] + 1);
  }
}
for (let v = 0; v < n; v++) if (!contracted[v]) core[v] = 1;
const coreCount = core.reduce((s, c) => s + c, 0);
for (let v = 0; v < n; v++) if (core[v]) rank[v] = order++;
const contractMs = performance.now() - t0;

// Where each edge is kept, and which vertices are the top.
const byRank = Array.from({ length: n }, (_, i) => i).sort((a, b) => rank[b] - rank[a]);
const top = core;
const PRECISION = 5;
const lonlat = new Map<number, [number, number]>();
await eachLine("nodes.tsv", ([i, x, y]) => {
  if (index.has(+i)) lonlat.set(+i, [+x, +y]);
});
// A vertex's cell is that of its point as `p` writes it, rounded to 1e-6°,
// so that a reader that computes it from `p` finds the same (graph-ch).
const termOf = (v: number) => {
  if (top[v]) return "top";
  const [x, y] = lonlat.get(ids[v])!.map((c) => Math.round(c * 1e6) / 1e6);
  return `c${geohash(y, x, PRECISION)}`;
};
// "top" even with no core, so that the core is always the last termed document.
const terms = [...new Set([...Array.from({ length: n }, (_, v) => termOf(v)), "top"])].sort();
const docIndex = new Map(terms.map((t, i) => [t, i]));
const TOPDOC = docIndex.get("top")!;
const vdoc = Int32Array.from({ length: n }, (_, v) => docIndex.get(termOf(v))!);
const docOfV = (v: number) => vdoc[v];
const docs = terms.map(() => ({ k: [] as number[], p: [] as number[], u: [] as number[], e: [] as number[], w: 0, t: [] as number[], q: [] as number[], local: new Map<number, number>(), owners: [] as number[] }));
// What unpacking needs, by the vertex that owns it.
const unpackOf = new Map<number, { s: number[][]; o: number[][] }>();
const point = (v: number) => lonlat.get(ids[v])!.map((c) => Math.round(c * 1e6));
for (const v of byRank) {
  const d = docs[docOfV(v)];
  const i = d.k.length;
  d.local.set(v, i);
  d.owners.push(v);
  d.k.push(keyOf(v));
  d.p.push(...point(v), 0, (manyOn[ids[v]] ? 0 : 2) | (core[v] ? 4 : 0));
  // Its keys at the other levels, so that a search can leave the hierarchy
  // for the drive file's cells without reading the drive file's cell of it.
  for (const k of keysOf.get(ids[v])!) if (k >= 0 && k !== keyOf(v)) d.u.push(i, k);
}
let kinds = [0, 0, 0];
for (let e = 0; e < E.from.length; e++) {
  const a = E.from[e], b = E.to[e];
  const kind = core[a] && core[b] ? 2 : rank[b] > rank[a] ? 0 : 1;
  const owner = kind === 1 ? b : a, other = kind === 1 ? a : b;
  kinds[kind]++;
  const d = docs[docOfV(owner)];
  const L = E.level[e];
  d.e.push(d.local.get(owner)!, kind, keyOf(other), E.cost[e], e, docOfV(other), wire(E.first[e]), wire(E.last[e]), keyOf(E.fnext[e]), keyOf(E.lprev[e]));
  // What unpacking needs, in the owner's unpack document: a shortcut's
  // children (owned by its middle vertex, so in the middle's document); an
  // original's level, its ends' keys at that level and their points.
  if (!unpackOf.has(owner)) unpackOf.set(owner, { s: [], o: [] });
  const u = unpackOf.get(owner)!;
  if (L < 0) u.s.push([e, E.c1[e], E.c2[e], E.mid[e]]);
  else {
    // graph-ch's original edge, the drive file's numbers past its first
    // three (decimetres, segment), and its place there last (`places`).
    u.o.push([e, L, keyAt(L, ids[a]), keyAt(L, ids[b]), ...point(b), driven.get(e)!, E.dm[e], wire(E.first[e]), placeOf.get(e)!]);
  }
}
// Cut each document's owners into unpack documents (see the top).
const UNPACK_RECORDS = 250;
const zorder = (v: number) => {
  const [x, y] = point(v);
  let z = 0n;
  const X = BigInt(x + 180_000_000), Y = BigInt(y + 90_000_000);
  for (let bit = 0n; bit < 29n; bit++) z |= (((X >> bit) & 1n) << (2n * bit + 1n)) | (((Y >> bit) & 1n) << (2n * bit));
  return z;
};
const unpackDocOf = new Int32Array(n).fill(-1);
const unpackGroups: number[][] = []; // unpack document (less terms.length) → its owners
for (const d of docs) {
  d.w = terms.length + unpackGroups.length;
  const owners = d.owners.filter((v) => unpackOf.has(v)).map((v) => [v, zorder(v)] as const).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  let group: number[] = [], count = 0;
  for (const [v] of owners) {
    group.push(v);
    unpackDocOf[v] = terms.length + unpackGroups.length;
    const u = unpackOf.get(v)!;
    count += u.s.length + u.o.length;
    if (count >= UNPACK_RECORDS) { unpackGroups.push(group); group = []; count = 0; }
  }
  if (group.length) unpackGroups.push(group);
  for (const v of d.owners) if (unpackDocOf[v] >= 0) d.p[d.local.get(v)! * 4 + 2] = unpackDocOf[v] - d.w;
}
// Each once, as build.ts lists them.
for (const row of new Set(read("turns.tsv"))) {
  const [v, a, b] = row.split("\t").map(Number);
  const i = index.get(v);
  if (i === undefined) continue;
  const d = docs[docOfV(i)];
  d.t.push(d.local.get(i)!, a, b, -1);
}
for (const [rule, step, v, a, b, last] of multi) {
  const i = index.get(v);
  if (i === undefined) continue;
  const d = docs[docOfV(i)];
  d.q.push(d.local.get(i)!, rule, step, a, b, last ? -1 : -2);
}

const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
const sizes: number[] = [];
docs.forEach((d) => {
  const text = JSON.stringify({ k: d.k, p: d.p, w: d.w, u: d.u, e: d.e, t: d.t, q: d.q });
  sizes.push(text.length);
  builder.addDocument(text);
});
// The unpack documents, after the others, named by their numbers alone.
const unpackSizes: number[] = [];
for (const group of unpackGroups) {
  const s: number[] = [], o: number[] = [];
  for (const v of group) {
    const u = unpackOf.get(v)!;
    for (const [e, c1, c2, mid] of u.s) s.push(e, c1, c2, unpackDocOf[mid]);
    for (const r of u.o) o.push(...r);
  }
  const text = JSON.stringify({ s, o });
  unpackSizes.push(text.length);
  builder.addDocument(text);
}
terms.forEach((t, i) => builder.addPosting(t, i));
// The file names drive.mokuji's keys, so it is bound to that drive.mokuji
// (mokuji's SPEC §6.1, read at the start): the package refuses to read the
// two together otherwise.
const driveHash = createHash("sha256").update(readFileSync(drivePath)).digest("hex");
const meta = encodeMetadata({
  sources: [{ contentHash: "sha2-256:" + driveHash, uri: "drive.mokuji", bound: { digest: drive.digest, length: statSync(drivePath).size } }],
  generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), "drive-route": "pipeline/drive-route/ch.ts" },
  tokenizerId: "identity",
  // A graph-ch file (mokuji's PROFILES.md), over the drive file's own costs,
  // or off motorways over their weights (`costs: weighed`), which a search
  // weighs the streets near the ends alike by (drive-rules.ts); with the
  // edges' ends, the dead ends' flag and the originals' places (see the top).
  profile: {
    id: "graph-ch",
    params: { levels: LEVELS, precision: PRECISION, "unpack-start": terms.length, "vertex-width": 4, "edge-width": 10, "original-width": 10, ends: 1, "turn-back": [3, 2], places: 1, ...(noMotorways ? { costs: "weighed" } : {}) },
  },
  // 7: graph-ch's ends, turn-back and places, over drive-route 2.
  attrs: { "drive-ch": 7, levels: LEVELS, "unpack-start": terms.length, motorways: !noMotorways, ...(noMotorways ? { "avoid-bits": AVOID, "penalty-bits": PENALISE, penalty: PENALTY } : {}), "top-doc": TOPDOC, "local-bits": 20, "geohash-precision": PRECISION },
  license: "ODbL-1.0",
  // The drive file's credit: this file is made from it.
  attribution: drive.attribution ?? undefined,
});
const file = await builder.finish(meta);
writeFileSync(outPath, file);
console.log(JSON.stringify({
  levels: LEVELS, vertices: n, motorwayEdgesLeftOff: leftOff, weighed, core: coreCount, ruled: ruledCount, originals, shortcuts: E.from.length - originals, up: kinds[0], down: kinds[1], coreEdges: kinds[2],
  topJsonKB: Math.round(sizes[TOPDOC] / 1024), unpackDocs: unpackGroups.length, unpackJsonKB: Math.round(unpackSizes.reduce((a, b) => a + b, 0) / 1024), cells: terms.length - 1, largestCellJsonKB: Math.round(Math.max(...sizes.filter((_, i) => i !== TOPDOC)) / 1024),
  bytes: file.length, contractSeconds: +(contractMs / 1000).toFixed(1),
}));
