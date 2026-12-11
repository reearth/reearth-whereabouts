// Writes the driving graph prepare.py made as a mokuji file of cells in three
// levels, as Valhalla tiles its roads: level 0 (motorways and trunk roads) in
// geohash-4 cells (about 39 km by 20 km), level 1 (primary and secondary) in
// geohash-5 (5 km by 5 km), level 2 (the rest) in geohash-6 (1 km by 0.6 km).
//
//   node --max-old-space-size=12288 pipeline/drive-route/build.ts work/drive-route work/drive-route/drive.mokuji
//
// It writes a second file beside it, drive-lines.mokuji (the name with
// "-lines" before ".mokuji"): the lines of the edges, below, bound to
// drive.mokuji by mokuji's pairing (SPEC §6.1, mokuji 0.4.0), so that a
// reader refuses a line file built for another drive file. Kept apart, each
// file stays well under the 512 MB a file Cloudflare caches, and a drive
// that wants no line reads nothing of it.
//
// The drive file follows mokuji's graph-cells profile (its PROFILES.md),
// turn rules included, and the line file its graph-lines, so that
// mokuji/routing alone finds a drive over them that keeps to the turns a car
// may not make, and draws and names it.
//
// A cell is a document keyed `<level><geohash>` ("0xn7", "1xn76u",
// "2xn76ur"), a payload block of its own. A vertex has a key at each level it
// has an edge of, doc * 2^20 + its place in that level's cell, and the cell
// lists, for each of its vertices, the keys the same vertex has at the other
// levels, at no cost: the search climbs from a street to a trunk road there.
//
// Payload, JSON: `n` vertices as [lon * 1e6, lat * 1e6, flags] (bit 1: a car
// may start or end here: in a large strongly connected piece of the network,
// not on a level-0 road; bit 4: the same off motorways, in a piece of the
// edges a drive off motorways may take, OFF_MOTORWAYS.avoid's bits aside; bit 2: a dead
// end, from which a car can drive on to one vertex at most, at any level, so
// that it may turn round there: graph-cells' `turn-back` [2, 2]), `e` the edges
// leaving them as [local from, to key, tenths of a second, decimetres,
// segment] (the segment signed by the way it is driven, as in turns.tsv, and
// 0 unless the edge comes into or goes out of a vertex with a turn not to
// make, or is on a segment between the steps of a rule of more than one:
// elsewhere no one asks which segment it is; graph-cells' `edge-link` 4, the
// edge's link), `h` the edges of `e` a drive
// off motorways keeps off or weighs (edges.tsv's motorway bits, any of them:
// class motorway, its links included, 自動車専用道路, toll roads), by their place
// in `e`, `hb` those bits for each of `h` (1 motorway, 2 自動車専用道路, 4
// toll), only in a cell where one is not 1 alone,
// `u` the other levels' keys as [local, key], `t` the turns a car may not
// make at its vertices as graph-cells' transitions, [local, from segment, to
// segment, -1], `q` the steps of rules of more than one step at its vertices
// as graph-cells' sequences, [local, rule, step, from segment, to segment, -1
// if the last (the move is barred) or else -2], and `r` the documents of the
// eight cells around it at its level.
//
// A cell's vertices are in Z-order over their points, and the cells are in
// geohash order, itself a Z-order. The line file, read only for a drive's
// path once it is found, never by the search, follows mokuji's graph-lines
// profile, with `head` 1: its document d is cell d's, with `l` an item for each
// edge of the cell's `e`, in its order, and `a` the attributes the items name:
//   [attribute, then the line's points strictly between the edge's ends, from
//   its start, as lon * 1e6, lat * 1e6 deltas from the point before (the
//   first from the start's point)], the attribute a place in `a` or -1 for
//   none; or n, 1 or more, for an edge whose line and attribute are those of
//   the edge the other way at place n - 1 of its end's cell, reversed. An
//   edge's way back names its item where neither end is a named junction
//   (each way then has its own, below).
// An attribute is [road's name, the junction at the edge's start, its kind,
// the one at its end, its kind, then route name, network, ref for each
// route on the road], strings or null for none; a junction's kind is
// "signals", "motorway_junction" or "junction". The junctions are OSM's
// named ones, as names.tsv has them.
//
// Everything per vertex and per edge is in typed arrays, and the tsv files are
// read and written as streams, so that all of Japan (10.6 million vertices, 13.8
// million edges) builds in a 12 GB heap.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MokujiBuilder, MokujiIndex, encodeMetadata, geohash, writeParams } from "mokuji";
// What a drive off motorways keeps off and weighs, as the package searches (see the top).
import { OFF_MOTORWAYS } from "../../packages/whereabouts/src/route/drive.ts";

const [dir, outPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!dir || !outPath) {
  console.error("usage: node pipeline/drive-route/build.ts <dir with nodes.tsv and edges.tsv> <out.mokuji>");
  process.exit(2);
}
const PRECISION = [4, 5, 6];
const LOCAL_BITS = 2 ** 20;
const MAIN = 1000; // vertices in a piece of the network a car may start in
const t0 = performance.now();
const log = (what: string) => console.error(`${((performance.now() - t0) / 1000).toFixed(0)} s: ${what}`);

async function eachLine(name: string, f: (fields: string[]) => void) {
  const lines = createInterface({ input: createReadStream(join(dir, name)), crlfDelay: Infinity });
  for await (const line of lines) if (line) f(line.split("\t"));
}
async function countLines(name: string) {
  let n = 0;
  for await (const chunk of createReadStream(join(dir, name))) {
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) n++;
  }
  return n;
}

// Vertices: prepare.py's ids are dense, 0 … N-1.
const N = await countLines("nodes.tsv");
const lon = new Float64Array(N), lat = new Float64Array(N);
await eachLine("nodes.tsv", ([i, x, y]) => {
  lon[+i] = +x;
  lat[+i] = +y;
});
log(`${N} vertices`);

// Edges, a column each.
const M = await countLines("edges.tsv");
const ea = new Int32Array(M), eb = new Int32Array(M), efwd = new Int32Array(M), ebwd = new Int32Array(M);
const edm = new Int32Array(M), eseg = new Int32Array(M), elevel = new Uint8Array(M), emotor = new Uint8Array(M);
{
  let k = 0;
  await eachLine("edges.tsv", ([a, b, fwd, bwd, m, L, seg, motorway]) => {
    ea[k] = +a; eb[k] = +b; efwd[k] = +fwd; ebwd[k] = +bwd;
    edm[k] = Math.round(+m * 10); elevel[k] = +L; eseg[k] = +seg; emotor[k] = +motorway;
    k++;
  });
}
log(`${M} edges`);
const read = (name: string) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
// The lines and names prepare.py wrote: shapes.tsv a line for each edge.
const eroad = new Int32Array(M);
const pstart = new Int32Array(M + 1); // edge → its first point's place in pts (each point two ints)
let pts = new Int32Array(Math.max(1024, M * 4));
{
  let k = 0, at = 0;
  await eachLine("shapes.tsv", (fields) => {
    eroad[k] = +fields[0];
    const xs = fields[1] ? fields[1].split(",") : [];
    if (at + xs.length > pts.length) {
      const grown = new Int32Array(Math.max(pts.length * 2, at + xs.length));
      grown.set(pts);
      pts = grown;
    }
    for (const x of xs) pts[at++] = +x;
    k++;
    pstart[k] = at / 2;
  });
  if (k !== M) throw new Error(`shapes.tsv has ${k} lines, edges.tsv ${M}`);
}
const roads = read("roads.tsv").map((r) => {
  const [, name, routes] = r.split("\t");
  return { name: name || null, routes: JSON.parse(routes) as string[][] };
});
// names.tsv's kinds, 0 to 2, as the line file names them.
const JUNCTION_KINDS = ["signals", "motorway_junction", "junction"];
const junction = new Map<number, [string, string]>(); // vertex → name, kind
for (const r of read("names.tsv")) {
  const [v, kind, name] = r.split("\t");
  junction.set(+v, [name, JUNCTION_KINDS[+kind]]);
}
log(`${pstart[M]} points on the lines, ${roads.length} roads, ${junction.size} junction names`);
// Each once: graph-cells lists a transition once at a vertex.
const turns = [...new Set(read("turns.tsv"))].map((r) => r.split("\t").map(Number)); // vertex from to
const multi = read("multiturns.tsv").map((r) => r.split("\t").map(Number)); // rule step vertex from to last

// Which levels each vertex is at.
const levels = new Uint8Array(N); // bit L
for (let k = 0; k < M; k++) {
  levels[ea[k]] |= 1 << elevel[k];
  levels[eb[k]] |= 1 << elevel[k];
}

// Cells, per level, and the documents in term order.
const cellOf = (v: number, L: number) => `${L}${geohash(lat[v], lon[v], PRECISION[L])}`;
const terms = new Set<string>();
for (let v = 0; v < N; v++) for (let L = 0; L < 3; L++) if (levels[v] & (1 << L)) terms.add(cellOf(v, L));
const cells = [...terms].sort();
terms.clear();
const docOf = new Map(cells.map((c, i) => [c, i]));
const D = cells.length;
// Each vertex's document at each level, and the vertices of each document (in id order, until put in Z-order below).
const docAt = [0, 1, 2].map(() => new Int32Array(N).fill(-1));
const count = new Int32Array(D + 1);
for (let v = 0; v < N; v++) {
  for (let L = 0; L < 3; L++) {
    if (!(levels[v] & (1 << L))) continue;
    const d = docOf.get(cellOf(v, L))!;
    docAt[L][v] = d;
    count[d + 1]++;
  }
}
const memberStart = new Int32Array(D + 1);
for (let d = 0; d < D; d++) memberStart[d + 1] = memberStart[d] + count[d + 1];
const members = new Int32Array(memberStart[D]);
const localAt = [0, 1, 2].map(() => new Int32Array(N).fill(-1));
{
  const fill = memberStart.slice(0, D);
  for (let v = 0; v < N; v++) {
    for (let L = 0; L < 3; L++) {
      const d = docAt[L][v];
      if (d < 0) continue;
      members[fill[d]++] = v;
    }
  }
}
// Each cell's vertices in Z-order over their points (16 bits a coordinate
// across the cell's own extent), so that a run of a cell's vertices is a
// small area.
const spread = (x: number) => {
  x &= 0xffff;
  x = (x | (x << 8)) & 0x00ff00ff;
  x = (x | (x << 4)) & 0x0f0f0f0f;
  x = (x | (x << 2)) & 0x33333333;
  x = (x | (x << 1)) & 0x55555555;
  return x >>> 0;
};
for (let d = 0; d < D; d++) {
  const L = Number(cells[d][0]);
  const vs = Array.from(members.subarray(memberStart[d], memberStart[d + 1]));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const v of vs) {
    x0 = Math.min(x0, lon[v]); x1 = Math.max(x1, lon[v]);
    y0 = Math.min(y0, lat[v]); y1 = Math.max(y1, lat[v]);
  }
  const sx = 65535 / Math.max(x1 - x0, 1e-9), sy = 65535 / Math.max(y1 - y0, 1e-9);
  const z = new Map(vs.map((v) => [v, spread(Math.round((lon[v] - x0) * sx)) * 2 + spread(Math.round((lat[v] - y0) * sy))]));
  vs.sort((a, b) => z.get(a)! - z.get(b)! || a - b);
  vs.forEach((v, i) => {
    members[memberStart[d] + i] = v;
    localAt[L][v] = i;
  });
}
let most = 0;
for (let d = 0; d < D; d++) most = Math.max(most, memberStart[d + 1] - memberStart[d]);
if (most >= LOCAL_BITS) throw new Error(`a cell has ${most} vertices; keys hold ${LOCAL_BITS - 1}`);
const key = (L: number, v: number) => (docAt[L][v] < 0 ? -1 : docAt[L][v] * LOCAL_BITS + localAt[L][v]);
log(`${D} cells`);

// Where a car may start or end: off level 0, in a large strongly connected
// piece of the network, so that it can drive from there to everywhere else in
// it and back. A piece joined only by ignoring the one way streets is not
// enough: the end of a one way street into a pedestrian zone would be in it,
// with no way out. (Turns not to make are not counted, so a car can still be
// shut in by them; the search then says it found no drive.) Kosaraju's, with
// explicit stacks: forward to order the vertices, then backward in that order.
// Off motorways the pieces are those of the edges a drive there may take
// (a toll road's too: weighed, not kept off), since a car there may not
// leave a service area or a pocket of streets by motorway.
const strongPieces = (offMotorways: boolean) => {
  const strong = new Int32Array(N); // vertex → its piece
  const size = new Int32Array(N); // piece → its vertices
  const csr = (forward: boolean) => {
    const at = new Int32Array(N + 1);
    for (let k = 0; k < M; k++) {
      if (offMotorways && emotor[k] & OFF_MOTORWAYS.avoid) continue;
      if (efwd[k] >= 0) at[(forward ? ea[k] : eb[k]) + 1]++;
      if (ebwd[k] >= 0) at[(forward ? eb[k] : ea[k]) + 1]++;
    }
    for (let v = 0; v < N; v++) at[v + 1] += at[v];
    const to = new Int32Array(at[N]);
    const fill = at.slice(0, N);
    for (let k = 0; k < M; k++) {
      if (offMotorways && emotor[k] & OFF_MOTORWAYS.avoid) continue;
      if (efwd[k] >= 0) to[fill[forward ? ea[k] : eb[k]]++] = forward ? eb[k] : ea[k];
      if (ebwd[k] >= 0) to[fill[forward ? eb[k] : ea[k]]++] = forward ? ea[k] : eb[k];
    }
    return [at, to] as const;
  };
  let [at, to] = csr(true);
  const order = new Int32Array(N);
  let done = 0;
  const seen = new Uint8Array(N);
  const stack = new Int32Array(N);
  const next = new Int32Array(N); // each stacked vertex's next edge
  for (let s = 0; s < N; s++) {
    if (seen[s]) continue;
    let top = 0;
    stack[top++] = s;
    seen[s] = 1;
    next[s] = at[s];
    while (top) {
      const v = stack[top - 1];
      if (next[v] < at[v + 1]) {
        const w = to[next[v]++];
        if (!seen[w]) {
          seen[w] = 1;
          next[w] = at[w];
          stack[top++] = w;
        }
      } else {
        order[done++] = v;
        top--;
      }
    }
  }
  [at, to] = csr(false);
  strong.fill(-1);
  let pieces = 0;
  for (let i = N - 1; i >= 0; i--) {
    const s = order[i];
    if (strong[s] >= 0) continue;
    let top = 0;
    stack[top++] = s;
    strong[s] = pieces;
    while (top) {
      const v = stack[--top];
      size[pieces]++;
      for (let j = at[v]; j < at[v + 1]; j++) {
        const w = to[j];
        if (strong[w] < 0) {
          strong[w] = pieces;
          stack[top++] = w;
        }
      }
    }
    pieces++;
  }
  let big = 0;
  for (let c = 0; c < pieces; c++) if (size[c] >= MAIN) big++;
  log(`${pieces} strongly connected pieces${offMotorways ? " off motorways" : ""}, ${big} of ${MAIN} vertices or more`);
  return { strong, size };
};
const main = strongPieces(false);
const mainOff = strongPieces(true);

// Dead ends: the vertices a car can drive on from to one other at most, over
// every level, turns not to make or not.
const firstOn = new Int32Array(N).fill(-1);
const manyOn = new Uint8Array(N);
const onward = (u: number, w: number) => {
  if (firstOn[u] === -1) firstOn[u] = w;
  else if (firstOn[u] !== w) manyOn[u] = 1;
};
for (let k = 0; k < M; k++) {
  if (efwd[k] >= 0) onward(ea[k], eb[k]);
  if (ebwd[k] >= 0) onward(eb[k], ea[k]);
}

// The directed edges each document holds (edge * 2, + 1 against the edge), in edges.tsv's order.
const held = new Int32Array(D + 1);
for (let k = 0; k < M; k++) {
  if (efwd[k] >= 0) held[docAt[elevel[k]][ea[k]] + 1]++;
  if (ebwd[k] >= 0) held[docAt[elevel[k]][eb[k]] + 1]++;
}
for (let d = 0; d < D; d++) held[d + 1] += held[d];
const directed = new Int32Array(held[D]);
{
  const fill = held.slice(0, D);
  for (let k = 0; k < M; k++) {
    if (efwd[k] >= 0) directed[fill[docAt[elevel[k]][ea[k]]]++] = k * 2;
    if (ebwd[k] >= 0) directed[fill[docAt[elevel[k]][eb[k]]]++] = k * 2 + 1;
  }
}
const turning = new Uint8Array(N);
for (const [v] of turns) turning[v] = 1;
for (const [, , v] of multi) turning[v] = 1;
// The segments between a rule's steps: a car stays on one from step to step.
const between = new Set(multi.filter((r) => !r[5]).map((r) => Math.abs(r[4]) - 1));
let maxSpeed = 0;
// Off motorways, for the bound of a drive kept off them: the fastest edge
// not kept off, at its time driven (a weighed edge is slower still).
let maxSpeedOff = 0;
for (let k = 0; k < M; k++) {
  if (efwd[k] >= 0) maxSpeed = Math.max(maxSpeed, edm[k] / 10 / (efwd[k] / 10));
  if (ebwd[k] >= 0) maxSpeed = Math.max(maxSpeed, edm[k] / 10 / (ebwd[k] / 10));
  if (!(emotor[k] & OFF_MOTORWAYS.avoid) && efwd[k] >= 0) maxSpeedOff = Math.max(maxSpeedOff, edm[k] / 10 / (efwd[k] / 10));
  if (!(emotor[k] & OFF_MOTORWAYS.avoid) && ebwd[k] >= 0) maxSpeedOff = Math.max(maxSpeedOff, edm[k] / 10 / (ebwd[k] / 10));
}
// graph-cells' cost-per-km (mokuji's PROFILES.md): tenths of a second that
// every edge takes at least for a kilometre between its ends as the crow
// flies, on a sphere of 6,371 km, between the points as the file writes them.
let costPerKm = Infinity;
{
  const r = Math.PI / 180;
  const at = (x: number) => Math.round(x * 1e6) / 1e6;
  for (let k = 0; k < M; k++) {
    const [x1, y1, x2, y2] = [at(lon[ea[k]]), at(lat[ea[k]]), at(lon[eb[k]]), at(lat[eb[k]])];
    const h = Math.sin(((y2 - y1) * r) / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin(((x2 - x1) * r) / 2) ** 2;
    const km = 2 * 6371 * Math.asin(Math.sqrt(h));
    if (km === 0) continue;
    for (const t of [efwd[k], ebwd[k]]) if (t >= 0) costPerKm = Math.min(costPerKm, t / km);
  }
}

// Turns and steps, by document, as graph-cells' transitions (`t`, -1: not
// to be made) and sequences (`q`, -1 after the last step: the rule's move
// is not made; -2 after the others: the rule goes on). A turn is listed at
// every level the vertex is at: a car can come off a road of one level and
// turn onto one of another.
const tOf = new Map<number, number[]>(), qOf = new Map<number, number[]>();
const push = (m: Map<number, number[]>, d: number, ...xs: number[]) => {
  if (!m.has(d)) m.set(d, []);
  m.get(d)!.push(...xs);
};
for (const [v, from, to] of turns) for (let L = 0; L < 3; L++) if (docAt[L][v] >= 0) push(tOf, docAt[L][v], localAt[L][v], from, to, -1);
for (const [rule, step, v, from, to, last] of multi) for (let L = 0; L < 3; L++) if (docAt[L][v] >= 0) push(qOf, docAt[L][v], localAt[L][v], rule, step, from, to, last ? -1 : -2);

// The eight cells around each, at its level.
function centreOf(cell: string): [number, number] {
  const BASE = "0123456789bcdefghjkmnpqrstuvwxyz";
  const lo = [-180, -90], hi = [180, 90];
  let even = true;
  for (const ch of cell) {
    const v = BASE.indexOf(ch);
    for (let bit = 4; bit >= 0; bit--) {
      const axis = even ? 0 : 1;
      const mid = (lo[axis] + hi[axis]) / 2;
      if ((v >> bit) & 1) lo[axis] = mid; else hi[axis] = mid;
      even = !even;
    }
  }
  return [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
}

// Each directed edge's place among the edges of its start's cell, which the
// line file's items name (see the top).
const placeOf = new Int32Array(2 * M).fill(-1);
for (let d = 0; d < D; d++) for (let j = held[d]; j < held[d + 1]; j++) placeOf[directed[j]] = j - held[d];

const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
let motorwayEdges = 0;
for (let d = 0; d < D; d++) {
  const L = Number(cells[d][0]);
  const gh = cells[d].slice(1);
  const n: number[] = [];
  const u: number[] = [];
  for (let j = memberStart[d]; j < memberStart[d + 1]; j++) {
    const v = members[j], i = j - memberStart[d];
    const snap = (L > 0 && main.size[main.strong[v]] >= MAIN ? 1 : 0) | (!manyOn[v] ? 2 : 0) | (L > 0 && mainOff.size[mainOff.strong[v]] >= MAIN ? 4 : 0);
    n.push(Math.round(lon[v] * 1e6), Math.round(lat[v] * 1e6), snap);
    for (let K = 0; K < 3; K++) if (K !== L && docAt[K][v] >= 0) u.push(i, key(K, v));
  }
  const e: number[] = [];
  const h: number[] = [];
  const hb: number[] = [];
  for (let j = held[d]; j < held[d + 1]; j++) {
    const k = directed[j] >> 1, back = directed[j] & 1;
    const [from, to, cost] = back ? [eb[k], ea[k], ebwd[k]] : [ea[k], eb[k], efwd[k]];
    const named = turning[ea[k]] || turning[eb[k]] || between.has(eseg[k]);
    if (emotor[k]) {
      h.push(e.length / 5);
      hb.push(emotor[k]);
    }
    e.push(localAt[L][from], key(L, to), cost, edm[k], named ? (back ? -(eseg[k] + 1) : eseg[k] + 1) : 0);
  }
  motorwayEdges += h.length;
  const bits = PRECISION[L] * 5;
  const sx = 360 / 2 ** Math.ceil(bits / 2), sy = 180 / 2 ** Math.floor(bits / 2);
  const [x, y] = centreOf(gh);
  const r: number[] = [];
  for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {
    if (!dx && !dy) continue;
    const nd = docOf.get(`${L}${geohash(y + dy * sy, x + dx * sx, PRECISION[L])}`);
    if (nd !== undefined) r.push(nd);
  }
  builder.addDocument(JSON.stringify({ n, e, h, ...(hb.some((b) => b !== 1) ? { hb } : {}), u, t: tOf.get(d) ?? [], q: qOf.get(d) ?? [], r }));
}
// The line file's documents, graph-lines (see the top): an item for each
// edge of each cell's `e`. An edge's line is held by the edge from its a
// (edges.tsv's first vertex) where a car may drive it that way, else by the
// edge from its b; the other way names it, unless an end is a named junction,
// which the attribute says from the edge's start.
const lines = new MokujiBuilder({ docsPerPayloadBlock: 1 });
let geoBytes = 0, geoLargest = 0, linePointers = 0;
for (let d = 0; d < D; d++) {
  const l: (number | number[])[] = [];
  const a: (string | null)[][] = [];
  const attrAt = new Map<string, number>();
  for (let j = held[d]; j < held[d + 1]; j++) {
    const k = directed[j] >> 1, back = directed[j] & 1;
    const [from, to] = back ? [eb[k], ea[k]] : [ea[k], eb[k]];
    const holder = efwd[k] >= 0 ? 0 : 1;
    const junctions = junction.has(ea[k]) || junction.has(eb[k]);
    if (back !== holder && !junctions) {
      l.push(placeOf[k * 2 + holder] + 1);
      linePointers++;
      continue;
    }
    let attr = -1;
    if (eroad[k] >= 0 || junctions) {
      const rd = eroad[k] >= 0 ? roads[eroad[k]] : null;
      const [js, jsKind] = junction.get(from) ?? [null, null];
      const [je, jeKind] = junction.get(to) ?? [null, null];
      const value = [rd?.name ?? null, js, jsKind, je, jeKind, ...(rd?.routes ?? []).flatMap((x) => x.map((s) => s || null))];
      const id = JSON.stringify(value);
      if (!attrAt.has(id)) {
        attrAt.set(id, a.length);
        a.push(value);
      }
      attr = attrAt.get(id)!;
    }
    const item = [attr];
    let px = Math.round(lon[from] * 1e6), py = Math.round(lat[from] * 1e6);
    const n = pstart[k + 1] - pstart[k];
    for (let q = 0; q < n; q++) {
      const at = (pstart[k] + (back ? n - 1 - q : q)) * 2;
      item.push(pts[at] - px, pts[at + 1] - py);
      px = pts[at]; py = pts[at + 1];
    }
    l.push(item);
  }
  const text = JSON.stringify({ l, a });
  geoBytes += text.length;
  geoLargest = Math.max(geoLargest, text.length);
  lines.addDocument(text);
}
cells.forEach((c, d) => builder.addPosting(c, d));
log("documents written");

// Overture's attribution for the transportation theme (its attribution page,
// docs/_generated_attribution.mdx in OvertureMaps/docs, read 2026-12-03), its
// citation, and OSM's for the junction names, which come from OSM itself.
const ATTRIBUTION = "© OpenStreetMap contributors. Available under the Open Database License. Data from TomTom. Overture Maps Foundation, overturemaps.org. Junction names © OpenStreetMap contributors, ODbL.";
// The OSM extract the junction names came from, if junctions.py was run.
const osmSource = (() => {
  try {
    const [uri, sha, stamp] = readFileSync(join(dir, "junctions.source"), "utf8").trim().split("\t");
    return [{ contentHash: "sha2-256:" + sha, uri, ...(stamp ? { retrieved: stamp } : {}) }];
  } catch {
    return [];
  }
})();
const meta = encodeMetadata({
  sources: [{ contentHash: "sha2-256:" + readFileSync(join(dir, "source.sha256"), "utf8").trim(), uri: `s3://overturemaps-us-west-2/release/${readFileSync(join(dir, "release.txt"), "utf8").trim()}/theme=transportation` }, ...osmSource],
  generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), "drive-route": "pipeline/drive-route/build.ts" },
  tokenizerId: "identity",
  // The cells, keys and payload are mokuji's graph-cells (PROFILES.md): `n`
  // [lon, lat, flags], `e` [from, to key, tenths, decimetres, segment], `u`,
  // `r`, and the turn rules as `t` and `q` over the segments as links, with a
  // dead end's flag where a car may turn round; the rest of the payload
  // (`h`, `hb`), and attrs, are this package's.
  profile: {
    id: "graph-cells",
    params: {
      precisions: PRECISION,
      // A level with no cells starts where the next does, or at the end.
      "level-starts": [0, 1, 2].map((L) => {
        const at = cells.findIndex((c) => Number(c[0]) >= L);
        return at < 0 ? cells.length : at;
      }),
      "local-bits": 20,
      "vertex-width": 3,
      "edge-width": 5,
      cost: "ds",
      "edge-link": 4,
      "turn-back": [2, 2],
      // Below the least, so that rounding never makes it more.
      ...(Number.isFinite(costPerKm) ? { "cost-per-km": Math.floor(costPerKm * (1 - 1e-9)) } : {}),
    },
  },
  attrs: {
    // 2: the turn rules as graph-cells' transitions, the line file graph-lines.
    "drive-route": 2,
    "geohash-precisions": PRECISION,
    "local-bits": 20,
    "max-speed-mps-x1000": Math.ceil(maxSpeed * 1000),
    "max-speed-off-motorways-mps-x1000": Math.ceil(maxSpeedOff * 1000),
    // The first document of each level (terms, and so documents, run 0…, 1…, 2…).
    "level-starts": [0, 1, 2].map((L) => cells.findIndex((c) => c[0] === String(L))),
  },
  license: "ODbL-1.0",
  attribution: ATTRIBUTION,
});
const file = await builder.finish(meta);
writeFileSync(outPath, file);
log("file written");
// The line file, bound to the drive file just written.
const linesPath = outPath.replace(/(\.mokuji)?$/, "-lines.mokuji");
let linesBytes = 0;
{
  const written = await MokujiIndex.open({ read: async (o: number, l: number) => file.subarray(o, o + l), size: file.length });
  // Read by number alone; mokuji builds no file without a term.
  lines.addPosting("lines", 0);
  const linesFile = await lines.finish(encodeMetadata({
    sources: [{ contentHash: "sha2-256:" + createHash("sha256").update(file).digest("hex"), uri: "drive.mokuji", bound: { digest: written.digest!, length: file.length } }],
    generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), "drive-route": "pipeline/drive-route/build.ts" },
    tokenizerId: "identity",
    profile: { id: "graph-lines", params: {} },
    attrs: { "drive-lines": 2 },
    license: "ODbL-1.0",
    attribution: ATTRIBUTION,
  }));
  writeFileSync(linesPath, linesFile);
  linesBytes = linesFile.length;
}
log("line file written");
// prepare.py's vertex id → its keys, for check.py and ch.ts.
{
  const out = createWriteStream(join(dir, "keys.tsv"));
  let chunk = "";
  for (let v = 0; v < N; v++) {
    chunk += `${v}\t${key(0, v)}\t${key(1, v)}\t${key(2, v)}\n`;
    if (chunk.length > 1 << 20) {
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
      chunk = "";
    }
  }
  out.end(chunk);
  await new Promise((r) => out.on("finish", r));
}
const perLevel = [0, 1, 2].map((L) => cells.filter((c) => c[0] === String(L)).length);
console.log(JSON.stringify({ vertices: N, edges: M, motorwayEdges, linePointers, linesJsonMB: +(geoBytes / 2 ** 20).toFixed(1), linesLargestJsonKB: Math.round(geoLargest / 1024), linePoints: pstart[M], turns: turns.length, multiTurnRules: new Set(multi.map((r) => r[0])).size, turnVertices: new Set(turns.map((t) => t[0])).size, cells: perLevel, mostInCell: most, maxSpeedKmh: +(maxSpeed * 3.6).toFixed(1), maxSpeedOffMotorwaysKmh: +(maxSpeedOff * 3.6).toFixed(1), bytes: file.length, linesBytes, seconds: Math.round((performance.now() - t0) / 1000) }));
