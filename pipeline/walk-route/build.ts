// Writes the walking graph prepare.py made as a mokuji file of cells: a
// document per geohash cell (precision 6, about 1.0 km by 0.6 km in Tokyo),
// keyed by the cell, holding its vertices and every edge that touches one of
// them. Where a precision-5 cell (4 by 8 of those) has at most COARSE
// vertices, it is one document instead: for all of Japan, 76,643 documents
// rather than 485,045, most of them countryside with a few vertices, and the
// payload offsets read on opening (8 bytes a document) 0.6 MB rather than
// 3.7. The line documents below double the documents, and so those offsets.
//
//   node --max-old-space-size=12288 pipeline/walk-route/build.ts work/walk-jp work/walk-jp/walk.mokuji
//
// The file follows mokuji's graph-cells profile (PROFILES.md), one level
// with its precision-5 cells as coarse cells, and mokuji/routing searches it.
// A cell's term is 0 (the level) and its geohash. A vertex is named by its
// cell's document and its place in the cell (doc * 65536 + local), so
// following an edge into another cell reads that cell's payload directly,
// without the dictionary. Each cell is a payload block of its own: a route
// reads the cells it passes through and no others.
//
// Payload, JSON: `g` the cell (5 or 6 characters), `n` the vertices as a flat list of
// [lon * 1e6, lat * 1e6, snap], and `e`
// the edges as a flat list of [local from, to key, cost, flags, added] (the
// cost is the length in decimetres, or where the ends as written are further
// apart, their distance, and steps half as much again: costOf below; `added`
// is what the cost adds to the length, nearly always 0), `u` none (one level), and `r`
// the documents of the cells around it that have paths, for a reader that
// reads them all in one round. A point's document is its precision-6 cell's,
// or where there is none, its precision-5 cell's.
//
// Each cell also has a line document, in a second file beside the first
// (walk.mokuji's is walk-lines.mokuji), as the same document number. It is
// read only for the path a search found, after the search, and only by a
// reader that wants the line; it is a file of its own so that the walk file
// stays the size it was, and opening it reads no more offsets. The line file
// is bound to the walk file (mokuji's SPEC §6.1: a source naming the walk
// file's digest and length), and the package refuses a pair that is not. It
// follows mokuji's graph-lines profile (head 1), so that mokuji/routing's
// RoutingLines draws and names a walk: JSON `l`, one item for each edge in
// the cell's `e`, in the same order, and `a`, the attributes those items
// name, each [name, ref] (null for none). An edge's item is in the cell of
// the end prepare.py gave first (its a), the edge from a:
//   [attribute, dx, dy, dx, dy, ...]  the way's name and ref as a place in
//                                     `a` (-1 for neither), and the points
//                                     between the edge's ends, lon and lat *
//                                     1e6, each as the step from the one
//                                     before, the first from a;
// and in its other end's cell, the same edge from b is a number: 0 when its
// item is that of the first edge from a to b among a's (in the order of
// `e`), graph-lines' rule for 0, which is nearly always; else 1 + the place
// of the edge from a among the edges of a's cell. Pointing at every item
// would make the file 1.9 MB larger in the 23 wards, not 0.2.
//
//   node pipeline/walk-route/build.ts work/walk-route work/walk-route/walk.mokuji   # and walk-lines.mokuji
//
// The graph is held in typed arrays and the files read a line at a time, so
// that all of Japan (tens of millions of edges) fits: a cell is a 30-bit
// number until it is written, and the edges are sorted into their cells by
// counting.

import { createReadStream, createWriteStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { MokujiBuilder, MokujiIndex, encodeMetadata, geohash, writeParams } from "mokuji";
import { metres } from "mokuji/routing";

const [dir, outPath] = process.argv.slice(2);
if (!dir || !outPath) {
  console.error("usage: node pipeline/walk-route/build.ts <dir with nodes.tsv and edges.tsv> <out.mokuji>");
  process.exit(2);
}
const PRECISION = 6;
const STEPS = 1, NO_WHEELCHAIR = 2, INDOOR = 4;
// `snap` bits: 1 a point may be snapped here (an outdoor edge, in a piece of
// the network of at least MAIN vertices, so that a walk does not start on a
// footway in a park joined to nothing), 2 the same in the network of the edges
// a wheelchair can take (or a wheelchair would start on a footbridge).
const MAIN = 500;
// At most as many vertices as the densest precision-6 cells in Tokyo have
// (2,224 in the 23 wards), so that no block is larger than those.
const COARSE = 2000;

async function eachLine(name: string, f: (fields: string[]) => void) {
  for await (const line of createInterface({ input: createReadStream(join(dir, name)), crlfDelay: Infinity })) {
    if (line) f(line.split("\t"));
  }
}
function countLines(name: string) {
  const buf = readFileSync(join(dir, name));
  let n = 0;
  for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1)) n++;
  return n;
}

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
/** The geohash cell as a number, bit for bit mokuji's geohash() (so in the same order). */
function cellNumber(lat: number, lon: number) {
  let lonLo = -180, lonHi = 180, latLo = -90, latHi = 90, code = 0;
  for (let i = 0; i < PRECISION * 5; i++) {
    if (i % 2 === 0) {
      const mid = (lonLo + lonHi) / 2;
      code = code * 2 + (lon >= mid ? 1 : 0);
      if (lon >= mid) lonLo = mid; else lonHi = mid;
    } else {
      const mid = (latLo + latHi) / 2;
      code = code * 2 + (lat >= mid ? 1 : 0);
      if (lat >= mid) latLo = mid; else latHi = mid;
    }
  }
  return code;
}
const cellName = (code: number, precision: number) => {
  let s = "";
  for (let i = precision - 1; i >= 0; i--) s += BASE32[Math.floor(code / 32 ** i) % 32];
  return s;
};

const N = countLines("nodes.tsv");
const lon = new Float64Array(N), lat = new Float64Array(N);
const cellOf = new Int32Array(N);
let nodeRows = 0;
await eachLine("nodes.tsv", ([i, x, y]) => {
  nodeRows++;
  lon[+i] = +x;
  lat[+i] = +y;
  cellOf[+i] = cellNumber(+y, +x);
});
if (nodeRows !== N) throw new Error(`nodes.tsv: ${nodeRows} rows in ${N} lines`);

// A vertex's cell: its precision-5 cell's, if that is coarse, else its own.
const inCoarse = new Map<number, number>();
for (let v = 0; v < N; v++) inCoarse.set(cellOf[v] >> 5, (inCoarse.get(cellOf[v] >> 5) ?? 0) + 1);
const nameOf = (code: number) => (inCoarse.get(code >> 5)! <= COARSE ? cellName(code >> 5, PRECISION - 1) : cellName(code, PRECISION));
// Cells in geohash order are the documents in term order.
const cells = [...new Set(Array.from(new Set(cellOf), nameOf))].sort();
const docOfCell = new Map(cells.map((c, i) => [c, i]));
const D = cells.length;
const docOf = new Int32Array(N);
{
  const byCode = new Map<number, number>();
  for (let v = 0; v < N; v++) {
    let d = byCode.get(cellOf[v]);
    if (d === undefined) byCode.set(cellOf[v], (d = docOfCell.get(nameOf(cellOf[v]))!));
    docOf[v] = d;
  }
}
// The vertices of each cell, in id order: members[start[d] .. start[d + 1]).
const vstart = new Int32Array(D + 1);
for (let v = 0; v < N; v++) vstart[docOf[v] + 1]++;
for (let d = 0; d < D; d++) vstart[d + 1] += vstart[d];
const members = new Int32Array(N);
const local = new Int32Array(N);
{
  const fill = vstart.slice(0, D);
  for (let v = 0; v < N; v++) {
    local[v] = fill[docOf[v]] - vstart[docOf[v]];
    members[fill[docOf[v]]++] = v;
  }
}
let most = 0;
for (let d = 0; d < D; d++) most = Math.max(most, vstart[d + 1] - vstart[d]);
if (most >= 65536) throw new Error(`a cell has ${most} vertices; keys hold 65535`);
const keyOf = (v: number) => docOf[v] * 65536 + local[v];

const E = countLines("edges.tsv");
const ea = new Int32Array(E), eb = new Int32Array(E), edm = new Int32Array(E), ef = new Uint8Array(E);
{
  let e = 0;
  await eachLine("edges.tsv", ([a, b, m, f]) => {
    ea[e] = +a;
    eb[e] = +b;
    edm[e] = Math.round(+m * 10);
    ef[e] = +f;
    e++;
  });
  if (e !== E) throw new Error(`edges.tsv: ${e} rows in ${E} lines`);
}

// The points between each edge's ends and its way's name and ref (prepare.py's
// pieces.u32, points.i32 and names.txt), for the line documents. A directory
// without them gets a file without line documents.
const withLines = existsSync(join(dir, "pieces.u32"));
const asArray = <T>(make: (b: ArrayBuffer, o: number, n: number) => T, name: string, size: number) => {
  const buf = readFileSync(join(dir, name));
  return make(buf.buffer, buf.byteOffset, buf.length / size);
};
const piece = withLines ? asArray((b, o, n) => new Uint32Array(b, o, n), "pieces.u32", 4) : new Uint32Array(0);
const points = withLines ? asArray((b, o, n) => new Int32Array(b, o, n), "points.i32", 4) : new Int32Array(0);
const names = withLines ? readFileSync(join(dir, "names.txt"), "utf8").split("\n") : [];
if (withLines && piece.length !== 3 * E) throw new Error(`pieces.u32: ${piece.length / 3} pieces for ${E} edges`);
// Where each edge's points start in points.i32, in points.
const pointStart = new Int32Array(withLines ? E + 1 : 0);
for (let e = 0; e < pointStart.length - 1; e++) pointStart[e + 1] = pointStart[e] + piece[3 * e];
if (withLines && 2 * pointStart[E] !== points.length) throw new Error(`points.i32: ${points.length / 2} points, pieces.u32 says ${pointStart[E]}`);

// The pieces of the network, all of it or only what a wheelchair can take.
function pieces(take: (f: number) => boolean) {
  const parent = Int32Array.from({ length: N }, (_, i) => i);
  const find = (x: number) => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  for (let e = 0; e < E; e++) if (take(ef[e])) parent[find(ea[e])] = find(eb[e]);
  const size = new Int32Array(N);
  for (let v = 0; v < N; v++) size[find(v)]++;
  return (v: number) => size[find(v)];
}
const pieceOf = pieces(() => true);
const chairPieceOf = pieces((f) => !(f & NO_WHEELCHAIR));

const snap = new Uint8Array(N);
for (let e = 0; e < E; e++) {
  const a = ea[e], b = eb[e], f = ef[e];
  if (!(f & INDOOR) && pieceOf(a) >= MAIN) {
    snap[a] |= 1;
    snap[b] |= 1;
    if (!(f & NO_WHEELCHAIR) && chairPieceOf(a) >= MAIN) {
      snap[a] |= 2;
      snap[b] |= 2;
    }
  }
}
// Each edge at each of its ends, sorted into the end's cell by counting, in
// the order of edges.tsv: an edge from a is (e << 1), from b (e << 1 | 1).
const estart = new Int32Array(D + 1);
for (let e = 0; e < E; e++) {
  estart[docOf[ea[e]] + 1]++;
  estart[docOf[eb[e]] + 1]++;
}
for (let d = 0; d < D; d++) estart[d + 1] += estart[d];
const edgesAt = new Int32Array(2 * E);
// Each edge's place among the edges of a's cell, where the edge from a is.
const placeFromA = new Int32Array(E);
{
  const fill = estart.slice(0, D);
  for (let e = 0; e < E; e++) {
    const d = docOf[ea[e]];
    placeFromA[e] = fill[d] - estart[d];
    edgesAt[fill[d]++] = e << 1;
    edgesAt[fill[docOf[eb[e]]]++] = (e << 1) | 1;
  }
}

// The cells around each: those holding the centres of the precision-6
// cells just outside it (8 for a precision-6 cell, 28 for a coarse one).
function boundsOf(cell: string): [number, number, number, number] {
  let lo = [-180, -90], hi = [180, 90], even = true;
  for (const ch of cell) {
    const v = BASE32.indexOf(ch);
    for (let bit = 4; bit >= 0; bit--) {
      const axis = even ? 0 : 1;
      const mid = (lo[axis] + hi[axis]) / 2;
      if ((v >> bit) & 1) lo[axis] = mid; else hi[axis] = mid;
      even = !even;
    }
  }
  return [lo[0], lo[1], hi[0], hi[1]];
}
const bits = PRECISION * 5;
const sizeLon = 360 / 2 ** Math.ceil(bits / 2), sizeLat = 180 / 2 ** Math.floor(bits / 2);
const docAt = (lon: number, lat: number) => docOfCell.get(geohash(lat, lon, PRECISION)) ?? docOfCell.get(geohash(lat, lon, PRECISION - 1));
const ringOf = (d: number) => {
  const [x0, y0, x1, y1] = boundsOf(cells[d]);
  const nx = Math.round((x1 - x0) / sizeLon), ny = Math.round((y1 - y0) / sizeLat);
  const out = new Set<number>();
  for (let i = -1; i <= nx; i++) for (let j = -1; j <= ny; j++) {
    if (i >= 0 && i < nx && j >= 0 && j < ny) continue;
    const n = docAt(x0 + (i + 0.5) * sizeLon, y0 + (j + 0.5) * sizeLat);
    if (n !== undefined && n !== d) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
};

// An edge's cost, in decimetres walked on the flat: its length, or where the
// points as written (to 1e-6°) are further apart than that, their distance,
// rounded up; steps half as much again, rounded up. The length is measured
// along the way from the points before rounding, so an edge's ends as
// written may be up to a few centimetres further apart than it is long:
// graph-cells has every edge cost at least its ends' distance, for a
// search's bound (cost-per-km). What the cost adds to the length is kept
// after the flags, for the metres a walk is said to be.
const written = (v: number): [number, number] => [Math.round(lon[v] * 1e6) / 1e6, Math.round(lat[v] * 1e6) / 1e6];
const costOf = (i: number) => {
  const flat = Math.max(edm[i], Math.ceil(metres(written(ea[i]), written(eb[i])) * 10));
  return ef[i] & STEPS ? Math.ceil(flat * 1.5) : flat;
};
// The least cost a kilometre, rounded down and a hair below, as mokuji's
// writeGraph records it: 0 (left out) where an edge between two points costs nothing.
let perKm = Infinity;
for (let i = 0; i < E; i++) {
  const m = metres(written(ea[i]), written(eb[i]));
  if (m > 0) perKm = Math.min(perKm, (costOf(i) * 1000) / m);
}
const costPerKm = Number.isFinite(perKm) ? Math.floor(perKm * (1 - 1e-9)) : 0;

const options = { docsPerPayloadBlock: 1 };
const builder = new MokujiBuilder(options);
for (let d = 0; d < D; d++) {
  const n: number[] = [];
  for (let j = vstart[d]; j < vstart[d + 1]; j++) {
    const v = members[j];
    n.push(Math.round(lon[v] * 1e6), Math.round(lat[v] * 1e6), snap[v]);
  }
  const e: number[] = [];
  for (let j = estart[d]; j < estart[d + 1]; j++) {
    const x = edgesAt[j], i = x >> 1;
    const [from, to] = x & 1 ? [eb[i], ea[i]] : [ea[i], eb[i]];
    e.push(local[from], keyOf(to), costOf(i), ef[i], costOf(i) - edm[i]);
  }
  builder.addDocument(JSON.stringify({ g: cells[d], n, e, u: [], r: ringOf(d) }));
}
// Edges from a to b after the first of them (edges.tsv's order, which is
// the order of `e` in a's cell): their edge from b names its item's place
// (1 + it), for a reader takes the first one's for 0 (graph-lines).
const twin = new Uint8Array(withLines ? E : 0);
if (withLines) {
  const order = Uint32Array.from({ length: E }, (_, i) => i).sort((x, y) => ea[x] - ea[y] || eb[x] - eb[y] || x - y);
  for (let x = 1; x < E; x++) if (ea[order[x]] === ea[order[x - 1]] && eb[order[x]] === eb[order[x - 1]]) twin[order[x]] = 1;
}
// Geohash cells are ASCII, so string order is byte order; a cell's term is
// its level, 0, and its geohash (graph-cells).
cells.forEach((c, d) => builder.addPosting(`0${c}`, d));

const source = JSON.parse(readFileSync(join(dir, "source.json"), "utf8"));
const region = source.file === "japan-latest.osm.pbf" ? "asia" : "asia/japan";
const meta = encodeMetadata({
  sources: [{ contentHash: `sha2-256:${source.sha256}`, uri: `https://download.geofabrik.de/${region}/${source.file}` }],
  generatorParams: { ...writeParams(options), "walk-route": "pipeline/walk-route/build.ts" },
  tokenizerId: "identity",
  profile: {
    id: "graph-cells",
    params: {
      precisions: [PRECISION],
      "coarse-precisions": [PRECISION - 1],
      "level-starts": [0],
      "local-bits": 16,
      "vertex-width": 3,
      "edge-width": 5,
      cost: "dm",
      ...(costPerKm > 0 ? { "cost-per-km": costPerKm } : {}),
    },
  },
  attrs: { "walk-route": 3, "geohash-precision": PRECISION, "coarse-precision": PRECISION - 1 },
  license: "ODbL-1.0",
  attribution: "© OpenStreetMap contributors",
});
const file = await builder.finish(meta);
{
  const out = createWriteStream(outPath);
  out.end(file);
  await new Promise((r) => out.on("finish", r));
}
const linePath = outPath.replace(/(\.mokuji)?$/, "-lines.mokuji");
let lineFile: Uint8Array | null = null;
// The line documents, in the line file: document d for cell d.
const lineBuilder = new MokujiBuilder(options);
let lineBytes = 0;
if (withLines) for (let d = 0; d < D; d++) {
  const l: (number | number[])[] = [];
  const a: (string | null)[][] = [];
  const attrAt = new Map<string, number>(); // name and ref, as lines of names.txt → its place in a
  const attrOf = (name: number, ref: number) => {
    if (!name && !ref) return -1;
    const id = `${name},${ref}`;
    let k = attrAt.get(id);
    if (k === undefined) {
      attrAt.set(id, (k = a.length));
      a.push([names[name] || null, names[ref] || null]);
    }
    return k;
  };
  for (let j = estart[d]; j < estart[d + 1]; j++) {
    const x = edgesAt[j], i = x >> 1;
    if (x & 1) {
      l.push(twin[i] ? placeFromA[i] + 1 : 0);
      continue;
    }
    const [name, ref] = [piece[3 * i + 1], piece[3 * i + 2]];
    const item = [attrOf(name, ref)];
    let px = Math.round(lon[ea[i]] * 1e6), py = Math.round(lat[ea[i]] * 1e6);
    for (let p = pointStart[i]; p < pointStart[i + 1]; p++) {
      const qx = Math.round(points[2 * p] / 10), qy = Math.round(points[2 * p + 1] / 10);
      item.push(qx - px, qy - py);
      px = qx;
      py = qy;
    }
    l.push(item);
  }
  const text = JSON.stringify({ l, a });
  lineBytes += Buffer.byteLength(text);
  lineBuilder.addDocument(text);
}
if (withLines) {
  cells.forEach((c, d) => lineBuilder.addPosting(c, d));
  // Read from the bytes in hand, not copied into a Blob.
  const walk = await MokujiIndex.open({ read: async (offset: number, length: number) => file.subarray(offset, offset + length), size: file.length });
  if (!walk.digest) throw new Error("the walk file has no digest");
  lineFile = await lineBuilder.finish(encodeMetadata({
    sources: [
      { contentHash: `sha2-256:${createHash("sha256").update(file).digest("hex")}`, uri: basename(outPath), bound: { digest: walk.digest, length: file.length } },
      { contentHash: `sha2-256:${source.sha256}`, uri: `https://download.geofabrik.de/${region}/${source.file}` },
    ],
    generatorParams: { ...writeParams(options), "walk-route": "pipeline/walk-route/build.ts" },
    tokenizerId: "identity",
    profile: { id: "graph-lines", params: {} },
    // 2: graph-lines.
    attrs: { "walk-lines": 2, "geohash-precision": PRECISION, "coarse-precision": PRECISION - 1 },
    license: "ODbL-1.0",
    attribution: "© OpenStreetMap contributors",
  }));
  const out = createWriteStream(linePath);
  out.end(lineFile);
  await new Promise((r) => out.on("finish", r));
} else if (existsSync(linePath)) {
  // Bound to the walk file it was built with, which this one replaces.
  console.error(`${linePath} is left from another build, and the package will refuse it with this walk file: remove it`);
}
// Which key each of prepare.py's vertex ids became, to check routes against
// another router over edges.tsv (check.py).
{
  const out = createWriteStream(join(dir, "keys.tsv"));
  for (let v = 0; v < N; v += 100_000) {
    const rows: string[] = [];
    for (let u = v; u < Math.min(N, v + 100_000); u++) rows.push(`${u}\t${keyOf(u)}\n`);
    if (!out.write(rows.join(""))) await new Promise((r) => out.once("drain", r));
  }
  out.end();
  await new Promise((r) => out.on("finish", r));
}
console.log(JSON.stringify({ cells: D, vertices: N, edges: E, mostInCell: most, bytes: file.length, lineBytes: lineFile?.length ?? 0, lineJsonBytes: lineBytes }));
