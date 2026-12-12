// How well POI completion finds what is near, and what it costs: for every
// (place, typed prefix) pair of a test set, the answer three ways, from files
// on disk, the way /v1/autocomplete answers them (packages/whereabouts/src/complete.ts):
//
//   none   no point given: the nationwide first ten, as before near=
//   A      the nationwide first --a-k reranked by distance (a baseline,
//          never served): what a reader without the near index could do
//   C      near=: the near index around the point, merged with the
//          nationwide candidates (what is served)
//
// and, by reading every POI the prefix matches, the nearest one, to see
// which of them finds it.
//
//   node scripts/measure-near.ts <manifest.json> [--limit 10] [--a-k 50]
//        [--scale 1000] [--far 0.1] [--far-scale 1000000] [--per-cell 10] [--precisions 5,6]
//        [--ring 2] [--cost] [--out report.json]
//
// --cost also measures range reads and round trips per keystroke, every
// prefix of every query at every place, in two passes (cold, then warm), as
// scripts/measure-cost.ts does: each read takes DELAY ms, so run one
// measurement at a time.

import { open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { parseArgs } from "node:util";
import { complete } from "../src/dataset.ts";
import { load } from "./compare-builds.ts";
import { metres } from "@reearth/whereabouts/internal/geohash";
import { idPrefixOf, parsePlace } from "@reearth/whereabouts/internal/complete";
import type { CompleteOptions, Completed, Place, Point } from "@reearth/whereabouts/internal/complete";
import { MokujiIndex } from "mokuji";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "10" },
    "a-k": { type: "string", default: "50" },
    // Stations spread out, as the Worker answers POIs (packages/whereabouts/src/complete.ts).
    "spread-stations": { type: "boolean", default: false },
    scale: { type: "string" },
    far: { type: "string" },
    "far-scale": { type: "string" },
    "per-cell": { type: "string" },
    precisions: { type: "string" },
    ring: { type: "string" },
    cost: { type: "boolean", default: false },
    out: { type: "string" },
  },
});
const [manifestPath] = positionals;
const limit = Number(values.limit);
const nearOpts: CompleteOptions = {
  ...(values["spread-stations"] ? { spreadStations: true } : {}),
  ...(values.scale ? { nearScale: Number(values.scale) } : {}),
  ...(values.far ? { nearFar: Number(values.far) } : {}),
  ...(values["far-scale"] ? { nearFarScale: Number(values["far-scale"]) } : {}),
  ...(values["per-cell"] ? { nearPerCell: Number(values["per-cell"]) } : {}),
  ...(values.precisions ? { nearPrecisions: values.precisions.split(",").map(Number) } : {}),
  ...(values.ring ? { nearRing: Number(values.ring) } : {}),
};

// Where people are: a station or a shopping street in each city.
export const PLACES: Record<string, [lat: number, lon: number]> = {
  "Sapporo": [43.0687, 141.3508],
  "Sendai": [38.2601, 140.8824],
  "Tokyo Shibuya": [35.6580, 139.7016],
  "Yokohama": [35.4660, 139.6223],
  "Nagoya": [35.1709, 136.8815],
  "Kyoto": [35.0037, 135.7681],
  "Osaka Namba": [34.6664, 135.5010],
  "Hiroshima": [34.3929, 132.4590],
  "Fukuoka Tenjin": [33.5902, 130.3990],
  "Naha": [26.2149, 127.6792],
};
export const QUERIES = ["セブン", "ローソン", "スタバ", "マクドナルド", "駅", "郵便局", "病院", "ラーメン", "イオン", "公園",
  "ファミリーマート", "スターバックス", "すき家", "starbucks"];
// Famous places typed from far away, which the nationwide candidates must
// still bring: [place, typed, the name expected].
export const FAMOUS: [place: string, typed: string, expected: string][] = [
  ["Osaka Namba", "東京タワ", "東京タワー"],
  ["Osaka Namba", "東京タワー", "東京タワー"],
  ["Sapporo", "羽田空港", "羽田空港"],
  ["Fukuoka Tenjin", "東京スカイツリ", "東京スカイツリー"],
  ["Naha", "東京ディズニーランド", "東京ディズニーランド"],
  ["Tokyo Shibuya", "大阪城", "大阪城"],
  ["Tokyo Shibuya", "金閣", "金閣寺"],
  ["Nagoya", "札幌駅", "札幌駅"],
  ["Kyoto", "仙台駅", "仙台駅"],
  ["Hiroshima", "新大阪駅", "新大阪駅"],
];

const DELAY = 20;
const CHUNK = 64 * 1024;
const cache = new Map<string, Promise<Uint8Array>>();
const counts = { reads: 0, misses: 0 };
let memo = new Map<string, Promise<Uint8Array>>();
const handles: FileHandle[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let delay = 0;

async function opener(path: string): Promise<MokujiIndex> {
  const file = await open(path);
  handles.push(file);
  const chunk = (i: number) => {
    const k = `${path}:${i}`;
    let got = cache.get(k);
    if (!got) {
      counts.misses += 1;
      cache.set(k, (got = (async () => {
        const buf = new Uint8Array(CHUNK);
        const { bytesRead } = await file.read(buf, 0, CHUNK, i * CHUNK);
        return buf.subarray(0, bytesRead);
      })()));
    }
    return got;
  };
  const read = async (offset: number, length: number) => {
    counts.reads += 1;
    const first = Math.floor(offset / CHUNK);
    const last = Math.floor((offset + length - 1) / CHUNK);
    const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, j) => chunk(first + j)));
    if (delay) await sleep(delay);
    const out = new Uint8Array(length);
    let at = 0;
    for (const [j, part] of parts.entries()) {
      const from = j === 0 ? offset - first * CHUNK : 0;
      const piece = part.subarray(from, Math.min(part.length, from + length - at));
      out.set(piece, at);
      at += piece.length;
    }
    return out;
  };
  const { size } = await file.stat();
  return MokujiIndex.open({
    size,
    read: (offset, length) => {
      const k = `${path}:${offset}:${length}`;
      let got = memo.get(k);
      if (!got) memo.set(k, (got = read(offset, length)));
      return got;
    },
  });
}

const dataset = await load(manifestPath, opener);
const main = dataset.collection.segments[0];

/** Every POI the prefix matches, by reading all of them: the ground truth. */
async function everyMatch(q: string): Promise<Place[]> {
  const normalized = main.normalize(q);
  const entries = await main.prefix(normalized, Infinity);
  const postings = await main.postingsSpan(entries);
  const docs = [...new Set(postings.flatMap((p) => p.docs))].sort((a, b) => a - b);
  const out: Place[] = [];
  for (let i = 0; i < docs.length; i += 4096) {
    const payloads = await main.payloadSpan(docs.slice(i, i + 4096));
    for (const p of payloads) out.push(parsePlace(p, { idPrefix: idPrefixOf(main) }));
  }
  return out;
}

type Mode = "none" | "A" | "C";

const answer = (mode: Mode, q: string, point: Point): Promise<Completed> => {
  if (mode === "none") return complete(dataset, q, limit, values["spread-stations"] ? { spreadStations: true } : {});
  if (mode === "A") {
    return complete(dataset, q, Number(values["a-k"]), { near: point, nearIndex: false, ...nearOpts })
      .then((r) => ({ ...r, places: r.places.slice(0, limit) }));
  }
  return complete(dataset, q, limit, { near: point, ...nearOpts });
};

/** One way's answer for a (place, prefix) pair. */
interface ModeRow {
  top1_m: number | null;
  within2km: number;
  nearest_at: number | null;
  top: string[];
}

/** One (place, prefix) pair, with each way's answer. */
type Pair = {
  city: string;
  q: string;
  matches: number;
  nearest_m: number | null;
  matches_within_2km: number;
} & Record<Mode, ModeRow>;

const MODES: Mode[] = ["none", "A", "C"];
const pairs: Pair[] = [];
const truthCache = new Map<string, Place[]>();
for (const [city, [lat, lon]] of Object.entries(PLACES)) {
  const point = { lat, lon };
  for (const q of QUERIES) {
    let truth = truthCache.get(q);
    if (!truth) truthCache.set(q, (truth = await everyMatch(q)));
    let nearest: { d: number; source: string | null; name: string } | null = null;
    let within2 = 0;
    for (const p of truth) {
      const d = metres(lat, lon, p.lat, p.lon);
      if (!nearest || d < nearest.d) nearest = { d, source: p.source, name: p.name };
      if (d <= 2000) within2 += 1;
    }
    const byMode = async (mode: Mode): Promise<ModeRow> => {
      memo = new Map();
      const r = await answer(mode, q, point);
      const ds = r.places.map((p) => metres(lat, lon, p.lat, p.lon));
      // The nearest is found when a result is at its distance (a namesake
      // at the same spot counts) or is that very record.
      const found = r.places.findIndex((p, i) => p.source === nearest?.source || Math.abs(ds[i] - (nearest?.d ?? -1)) < 1);
      return {
        top1_m: ds.length ? Math.round(ds[0]) : null,
        within2km: ds.filter((d) => d <= 2000).length,
        nearest_at: found >= 0 ? found + 1 : null,
        top: r.places.slice(0, 3).map((p, i) => `${p.name} ${Math.round(ds[i])}m`),
      };
    };
    // One way after another, in MODES' order, each with its own memo.
    const row: Pair = { city, q, matches: truth.length, nearest_m: nearest ? Math.round(nearest.d) : null, matches_within_2km: within2,
      none: await byMode("none"), A: await byMode("A"), C: await byMode("C") };
    pairs.push(row);
  }
}

const median = (xs: (number | null)[]) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const pct = (xs: (number | null)[], p: number) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((s.length * p) / 100))] : null;
};
const summary: Record<string, unknown> = {};
for (const mode of MODES) {
  const rows = pairs.filter((r) => r.matches > 0);
  summary[mode] = {
    pairs: rows.length,
    top1_m_median: median(rows.map((r) => r[mode].top1_m)),
    top1_m_p75: pct(rows.map((r) => r[mode].top1_m), 75),
    top1_within_2km: rows.filter((r) => { const m = r[mode].top1_m; return m != null && m <= 2000; }).length,
    top10_within_2km_mean: Number((rows.reduce((a, r) => a + r[mode].within2km, 0) / rows.length).toFixed(2)),
    nearest_first: rows.filter((r) => r[mode].nearest_at === 1).length,
    nearest_in_top10: rows.filter((r) => r[mode].nearest_at != null).length,
  };
}
// Pairs with a match within 2 km: the ones where near= has something to find.
const local = pairs.filter((r) => r.matches_within_2km > 0);
const localSummary: Record<string, unknown> = { pairs: local.length };
summary.local = localSummary;
for (const mode of MODES) {
  localSummary[mode] = {
    top1_within_2km: local.filter((r) => { const m = r[mode].top1_m; return m != null && m <= 2000; }).length,
    top10_within_2km_mean: Number((local.reduce((a, r) => a + r[mode].within2km, 0) / local.length).toFixed(2)),
    nearest_in_top10: local.filter((r) => r[mode].nearest_at != null).length,
  };
}
// How often A misses the nearest matching POI that C finds.
summary.A_misses_what_C_finds = pairs.filter((r) => r.C.nearest_at != null && r.A.nearest_at == null).length;
summary.C_misses_what_A_finds = pairs.filter((r) => r.A.nearest_at != null && r.C.nearest_at == null).length;

const famous: { city: string; q: string; expected: string; found: string | null; at: number | null; none_at: number | null; top: string[] }[] = [];
for (const [city, q, expected] of FAMOUS) {
  const [lat, lon] = PLACES[city];
  memo = new Map();
  const r = await complete(dataset, q, limit, { near: { lat, lon }, ...nearOpts });
  const none = await complete(dataset, q, limit, values["spread-stations"] ? { spreadStations: true } : {});
  // Where near= puts the expected place, or, when the data has no record of
  // that name, the first result without near=.
  const target = none.places.find((p) => p.name === expected) ?? none.places[0];
  const at = r.places.findIndex((p) => p.source === target?.source);
  famous.push({ city, q, expected, found: target?.name ?? null, at: at >= 0 ? at + 1 : null, none_at: ((target ? none.places.indexOf(target) : -1) + 1) || null,
    top: r.places.slice(0, 3).map((p) => `${p.name} ${Math.round(metres(lat, lon, p.lat, p.lon) / 1000)}km`) });
}
summary.famous_first = famous.filter((f) => f.at === 1).length;
summary.famous_in_top3 = famous.filter((f) => f.at && f.at <= 3).length;
summary.famous_of = famous.length;

let cost: Record<string, unknown> | null = null;
if (values.cost) {
  delay = DELAY;
  const costs: Record<string, unknown> = {};
  cost = costs;
  const keystrokes: { q: string; point: Point }[] = [];
  for (const [city, [lat, lon]] of Object.entries(PLACES)) {
    for (const q of QUERIES) {
      const chars = Array.from(q);
      for (let n = 1; n <= chars.length; n++) keystrokes.push({ q: chars.slice(0, n).join(""), point: { lat, lon } });
    }
  }
  const stat = (xs: number[]) => ({ mean: Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)), p50: pct(xs, 50), p90: pct(xs, 90), p99: pct(xs, 99) });
  for (const mode of ["none", "C"] as const) {
    cache.clear();
    const passes: Record<string, unknown> = {};
    costs[mode] = passes;
    for (const pass of ["first", "second"]) {
      const reads: number[] = [], misses: number[] = [], rounds: number[] = [];
      for (const { q, point } of keystrokes) {
        const before = { ...counts };
        memo = new Map();
        const t0 = performance.now();
        await answer(mode, q, point);
        rounds.push(Math.floor((performance.now() - t0) / DELAY));
        reads.push(counts.reads - before.reads);
        misses.push(counts.misses - before.misses);
      }
      passes[pass] = { reads: stat(reads), chunk_misses: stat(misses), round_trips: stat(rounds) };
    }
  }
  costs.keystrokes = keystrokes.length;
}

const report = { manifest: manifestPath, limit, a_k: Number(values["a-k"]), near: nearOpts, summary, famous, cost, pairs };
console.log(JSON.stringify({ near: nearOpts, summary, famous: famous.map((f) => `${f.city} ${f.q} (${f.found}): ${f.at ?? "-"} (none ${f.none_at ?? "-"}) ${f.top.join(", ")}`), cost }, null, 2));
if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2));
