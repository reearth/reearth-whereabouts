// Whether a POI build answers as it should before it is published: each
// query of scripts/pois-expect.json asked of the files on disk the way
// /v1/autocomplete?types=poi answers (packages/whereabouts/src/complete.ts), and its first
// results compared with what is expected. A failure stops the monthly
// update (.github/workflows/update-jp-pois.yml) before anything is uploaded.
//
//   node scripts/check-pois.ts build/jp-pois/manifest.json [scripts/pois-expect.json]
//
// An entry has `q`, optionally `near` ([lat, lon]), and `first` (the first
// result's name) or `top` (the first names, each the one given, in order).
// `first` is a prefix of the name unless `exact` is set: a name typed in
// full must find that place itself, not one named after it (札幌市役所 is not
// 札幌市役所観光文化局スポーツ部東区体育館, which a prefix let through on
// 2026-11-20). With `at` ([lat, lon]) and `km`, the first result must be
// that close to the point instead, whatever its name: an airport is found
// as one of several records at it (成田空港 is Overture's 成田空港 or
// GeoNames' 成田国際空港), not as one filed 800 km away.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "./compare-builds.ts";
import { complete } from "../src/dataset.ts";
import type { CompleteOptions } from "@reearth/whereabouts/internal/complete";

type Point = [lat: number, lon: number];

/** One expectation, as the header describes: `at` is looked at first, then
 * `top`, then `first`. */
type Expectation = { q: string; near?: Point; first?: string; exact?: boolean } & (
  | { at: Point; km: number; top?: string[] }
  | { at?: undefined; top: string[] }
  | { at?: undefined; top?: undefined; first: string }
);

const isPoint = (v: unknown): v is Point =>
  Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "number");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The expectations file, each entry checked for what it is asked with: a
 * query, and a first name, the first names, or a point and a distance. */
function asExpectations(value: unknown): Expectation[] {
  if (!Array.isArray(value)) throw new Error("the expectations are not a list");
  const entries: unknown[] = value;
  for (const e of entries) {
    const ok = isRecord(e) && typeof e.q === "string" &&
      (e.near === undefined || isPoint(e.near)) &&
      (e.at !== undefined ? isPoint(e.at) && typeof e.km === "number"
        : e.top !== undefined ? Array.isArray(e.top) && e.top.every((t: unknown) => typeof t === "string")
        : typeof e.first === "string");
    if (!ok) throw new Error(`not an expectation: ${JSON.stringify(e)}`);
  }
  // Each checked above as far as it is read.
  return entries as Expectation[];
}

function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const h = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

// A path, built from this file's: the Workers types it is checked with
// (through ../src/dataset.ts) declare a URL of their own, which neither
// readFile nor fileURLToPath takes.
const [manifest, expectPath = join(dirname(fileURLToPath(import.meta.url)), "pois-expect.json")] = process.argv.slice(2);
if (!manifest) {
  console.error("usage: node scripts/check-pois.ts <manifest.json> [expectations.json]");
  process.exit(2);
}
const dataset = await load(manifest);
const expect = asExpectations(JSON.parse(await readFile(expectPath, "utf8")));
let failed = 0;
for (const e of expect) {
  const opts: CompleteOptions = { exactRatio: 0.8, spreadStations: true, ...(e.near ? { near: { lat: e.near[0], lon: e.near[1] } } : {}) };
  const names = (await complete(dataset, e.q, 10, opts)).places.map((p) => p.name);
  const want = e.top ?? [e.first ?? ""];
  const first = (await complete(dataset, e.q, 10, opts)).places[0];
  const ok = e.at
    ? Boolean(first) && distanceKm(first.lat, first.lon, e.at[0], e.at[1]) <= e.km
    : e.top
    ? want.every((w, i) => names[i] === w)
    : e.exact ? names[0] === e.first : (names[0] ?? "").startsWith(e.first);
  if (!ok) failed++;
  const where = e.at && first ? ` (${distanceKm(first.lat, first.lon, e.at[0], e.at[1]).toFixed(1)} km from ${e.at})` : "";
  console.log(`${ok ? "ok  " : "FAIL"} ${e.q}${e.near ? ` near ${e.near}` : ""}: ${names.slice(0, want.length + 2).join(" | ")}${where}`);
}
console.log(failed ? `${failed} of ${expect.length} failed` : `all ${expect.length} as expected`);
process.exit(failed ? 1 : 0);
