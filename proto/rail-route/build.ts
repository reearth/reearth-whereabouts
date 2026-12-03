// Builds the rail graph of 国土数値情報 鉄道データ (N02) as a mokuji file:
// a document per station group (N02's グループコード, the code jp-pois gives a
// station as `jp-ksj-n02:<code>`), keyed by that code, with its neighbours
// along each line and on foot as its payload.
//
//   node proto/rail-route/build.ts work/jp-ksj-n02/N02-25_GML.zip work/rail-route/rail.mokuji
//
// N02 draws every station as a section of its line's track (a station's
// geometry is one of the line's sections), so a line's track is a graph whose
// vertices are the sections' ends, and a station sits on the two ends of its
// platform. Two stations are neighbours on a line when the track joins them
// without passing a third.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MokujiBuilder, encodeMetadata, writeParams } from "mokuji";

const [zipPath, outPath] = process.argv.slice(2);
if (!zipPath || !outPath) {
  console.error("usage: node proto/rail-route/build.ts <N02-*_GML.zip> <out.mokuji>");
  process.exit(2);
}

type Coord = [number, number];
type Feature = { properties: Record<string, string>; geometry: { coordinates: Coord[] } };

function member(suffix: string): Feature[] {
  const names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }).split("\n");
  const name = names.find((n) => n.includes("/UTF-8/") && n.endsWith(suffix));
  if (!name) throw new Error(`no UTF-8 ${suffix} in ${zipPath}`);
  const text = execFileSync("unzip", ["-p", zipPath, name], { encoding: "utf8", maxBuffer: 1 << 30 });
  return JSON.parse(text).features;
}

const sections = member("_RailroadSection.geojson");
const stations = member("_Station.geojson");

function metres(a: Coord, b: Coord): number {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}
const lengthOf = (cs: Coord[]) => cs.slice(1).reduce((s, c, i) => s + metres(cs[i], c), 0);

// The point halfway along a platform, as sources/jp-ksj-n02/normalize.py takes it.
function midpoint(cs: Coord[]): Coord {
  const seg = cs.slice(1).map((c, i) => Math.hypot(c[0] - cs[i][0], c[1] - cs[i][1]));
  let half = seg.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < seg.length; i++) {
    if (half <= seg[i] && seg[i] > 0) {
      const t = half / seg[i];
      return [cs[i][0] + (cs[i + 1][0] - cs[i][0]) * t, cs[i][1] + (cs[i + 1][1] - cs[i][1]) * t];
    }
    half -= seg[i];
  }
  return cs[0];
}

// A line is an operator's route name (路線名 N02_003 of 運営会社 N02_004). Its
// railway class (N02_001) is not part of it: 南港ポートタウン線 has sections of
// two classes.
const lineKey = (p: Record<string, string>) => `${p.N02_004}\t${p.N02_003}`;

// An average speed in km/h, stops included, for a line: a guess by kind, since
// N02 has no timetable. 大阪市高速電気軌道's subway is 軌道 (21) in law, like a tram.
const SUBWAY_OPERATORS = new Set(["東京地下鉄", "横浜市", "名古屋市", "京都市", "神戸市", "福岡市", "仙台市", "札幌市", "大阪市高速電気軌道", "北大阪急行電鉄"]);
function speedOf(cls: string, operator: string, name: string): number {
  if (name.includes("新幹線")) return 200;
  if (cls === "13") return 10; // 鋼索鉄道
  if (["14", "15", "16", "22", "23", "24", "25"].includes(cls) && operator !== "札幌市") return 30; // monorails and AGT; 札幌市's subway is 16
  if (SUBWAY_OPERATORS.has(operator) || (operator === "東京都" && /号線/.test(name))) return 33;
  if (cls === "21") {
    if (name === "けいはんな線" || name === "豊川線" || name === "京津線" || name === "石山坂本線") return 35;
    return 15; // 路面電車
  }
  return 50;
}

const lines = new Map<string, { index: number; operator: string; name: string; speed: number }>();
for (const f of sections) {
  const p = f.properties;
  const key = lineKey(p);
  if (!lines.has(key)) lines.set(key, { index: lines.size, operator: p.N02_004, name: p.N02_003, speed: speedOf(p.N02_001, p.N02_004, p.N02_003) });
}

// Station groups: N02's own grouping of same-named stations within 300 m.
type Group = { code: string; name: string; points: Coord[]; point: Coord; doc: number };
const groups = new Map<string, Group>();
for (const f of stations) {
  const p = f.properties;
  const g = groups.get(p.N02_005g) ?? { code: p.N02_005g, name: p.N02_005, points: [], point: [0, 0], doc: -1 };
  if (p.N02_005c === p.N02_005g) g.name = p.N02_005;
  g.points.push(midpoint(f.geometry.coordinates));
  groups.set(p.N02_005g, g);
}
for (const g of groups.values()) {
  g.point = [g.points.reduce((s, c) => s + c[0], 0) / g.points.length, g.points.reduce((s, c) => s + c[1], 0) / g.points.length];
}

// Documents in Hilbert order of their points, so that stations near each other
// share a payload block and a route reads few blocks.
function hilbert(x: number, y: number, order = 16): number {
  let d = 0;
  for (let s = 1 << (order - 1); s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0;
    const ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) { x = s - 1 - x; y = s - 1 - y; }
      [x, y] = [y, x];
    }
  }
  return d;
}
const toCell = (v: number, lo: number, hi: number) => Math.max(0, Math.min(65535, Math.floor(((v - lo) / (hi - lo)) * 65536)));
const ordered = [...groups.values()].sort((a, b) => hilbert(toCell(a.point[0], 122, 154), toCell(a.point[1], 20, 46)) - hilbert(toCell(b.point[0], 122, 154), toCell(b.point[1], 20, 46)));
ordered.forEach((g, i) => (g.doc = i));

// Ride edges: for each line, walk its track from each station until the next.
const ride = new Map<string, { line: number; from: string; to: string; m: number }>();
const byLine = new Map<string, Feature[]>();
for (const f of sections) {
  const k = lineKey(f.properties);
  if (!byLine.has(k)) byLine.set(k, []);
  byLine.get(k)!.push(f);
}
const stationsByLine = new Map<string, Feature[]>();
for (const f of stations) {
  const k = lineKey(f.properties);
  if (!stationsByLine.has(k)) stationsByLine.set(k, []);
  stationsByLine.get(k)!.push(f);
}
const ckey = (c: Coord) => `${c[0]},${c[1]}`;
const MAX_GAP = 200_000; // 奥津軽いまべつ to 木古内 is 75 km

for (const [key, secs] of byLine) {
  const line = lines.get(key)!;
  const adj = new Map<string, { to: string; m: number }[]>();
  const link = (a: string, b: string, m: number) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a)!.push({ to: b, m });
  };
  for (const f of secs) {
    const cs = f.geometry.coordinates;
    const m = lengthOf(cs);
    link(ckey(cs[0]), ckey(cs[cs.length - 1]), m);
    link(ckey(cs[cs.length - 1]), ckey(cs[0]), m);
  }
  const at = new Map<string, { group: string; half: number }[]>();
  const sts = (stationsByLine.get(key) ?? []).map((f) => {
    const cs = f.geometry.coordinates;
    const s = { group: f.properties.N02_005g, half: lengthOf(cs) / 2, ends: [ckey(cs[0]), ckey(cs[cs.length - 1])] };
    for (const e of s.ends) {
      if (!at.has(e)) at.set(e, []);
      at.get(e)!.push(s);
    }
    return s;
  });
  for (const s of sts) {
    // Dijkstra over the track from both ends of the platform, stopping at the
    // first platform of another group on each branch.
    const dist = new Map<string, number>(s.ends.map((e) => [e, 0]));
    const heap: [number, string][] = s.ends.map((e) => [0, e]);
    const done = new Set<string>();
    while (heap.length) {
      heap.sort((a, b) => b[0] - a[0]);
      const [d, v] = heap.pop()!;
      if (done.has(v) || d > MAX_GAP) continue;
      done.add(v);
      const others = (at.get(v) ?? []).filter((t) => t.group !== s.group);
      if (others.length) {
        for (const t of others) {
          const m = d + s.half + t.half;
          const k = `${line.index}\t${s.group}\t${t.group}`;
          const prev = ride.get(k);
          if (!prev || m < prev.m) ride.set(k, { line: line.index, from: s.group, to: t.group, m });
        }
        continue;
      }
      for (const { to, m } of adj.get(v) ?? []) {
        const nd = d + m;
        if (nd < (dist.get(to) ?? Infinity)) {
          dist.set(to, nd);
          heap.push([nd, to]);
        }
      }
    }
  }
}

// Walk edges: groups within 500 m of each other (新宿 and 西武新宿 are not
// one group, and are a walk apart).
const WALK = 500;
const grid = new Map<string, Group[]>();
const cellOf = (c: Coord) => `${Math.floor(c[0] / 0.01)},${Math.floor(c[1] / 0.01)}`;
for (const g of ordered) {
  const k = cellOf(g.point);
  if (!grid.has(k)) grid.set(k, []);
  grid.get(k)!.push(g);
}
const walk = new Map<string, { to: string; m: number }[]>();
for (const g of ordered) {
  const [cx, cy] = cellOf(g.point).split(",").map(Number);
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (const h of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
        if (h === g) continue;
        const m = metres(g.point, h.point);
        if (m > WALK) continue;
        if (!walk.has(g.code)) walk.set(g.code, []);
        walk.get(g.code)!.push({ to: h.code, m });
      }
}

// Payloads. `e` is [line, neighbour doc, metres, tenths of a minute] per line
// a train runs from here; `w` is [neighbour doc, metres] on foot.
const out = new Map<string, { e: number[][]; w: number[][] }>();
for (const g of ordered) out.set(g.code, { e: [], w: [] });
for (const r of ride.values()) {
  const line = [...lines.values()][r.line];
  const minutes = (r.m / 1000 / line.speed) * 60 + 0.5;
  out.get(r.from)!.e.push([r.line, groups.get(r.to)!.doc, Math.round(r.m), Math.round(minutes * 10)]);
}
for (const [code, ws] of walk) for (const w of ws) out.get(code)!.w.push([groups.get(w.to)!.doc, Math.round(w.m)]);

const builder = new MokujiBuilder({});
for (const g of ordered) {
  const o = out.get(g.code)!;
  o.e.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  o.w.sort((a, b) => a[0] - b[0]);
  builder.addDocument(JSON.stringify({ c: g.code, n: g.name, p: [+g.point[0].toFixed(6), +g.point[1].toFixed(6)], e: o.e, w: o.w }));
}
const enc = new TextEncoder();
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(enc.encode(a)), Buffer.from(enc.encode(b)));
for (const g of [...ordered].sort((a, b) => byBytes(a.code, b.code))) builder.addPosting(g.code, g.doc);

const zip = readFileSync(zipPath);
// The edition, from the zip's name as N02 publishes it: N02-25_GML.zip is 2025年度.
const edition = /N02-(\d\d)_GML\.zip$/.exec(zipPath)?.[1];
if (!edition) throw new Error(`${zipPath}: not named N02-<yy>_GML.zip`);
const meta = encodeMetadata({
  sources: [{ contentHash: `sha2-256:${createHash("sha256").update(zip).digest("hex")}`, uri: `https://nlftp.mlit.go.jp/ksj/gml/data/N02/N02-${edition}/N02-${edition}_GML.zip` }],
  generatorParams: { ...writeParams({}), "rail-route": "proto/rail-route/build.ts", "walk-metres": WALK },
  tokenizerId: "identity",
  attrs: {
    "rail-route": 1,
    stations: ordered.length,
    // Each line once, by the index the payloads use: [operator, name, km/h].
    lines: [...lines.values()].map((l) => [l.operator, l.name, l.speed]),
  },
  license: "CC-BY-4.0",
  attribution: `「国土数値情報（鉄道データ）」（国土交通省）（https://nlftp.mlit.go.jp/ksj/gml/datalist/KsjTmplt-N02-20${edition}.html）を加工して作成, CC BY 4.0`,
});
const file = await builder.finish(meta);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, file);

const isolated = ordered.filter((g) => out.get(g.code)!.e.length === 0).length;
console.log(JSON.stringify({ groups: ordered.length, lines: lines.size, rideEdges: ride.size, walkEdges: [...walk.values()].reduce((s, w) => s + w.length, 0), withoutRide: isolated, bytes: file.length }));
