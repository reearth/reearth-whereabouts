// Whether a POI build answers as it should before it is published: each
// query of scripts/pois-expect.json asked of the files on disk the way
// /v1/autocomplete?types=poi answers (src/complete.js), and its first
// results compared with what is expected. A failure stops the monthly
// update (.github/workflows/update-pois.yml) before anything is uploaded.
//
//   node scripts/check-pois.mjs build/pois/manifest.json [scripts/pois-expect.json]
//
// An entry has `q`, optionally `near` ([lat, lon]), and `first` (the first
// result's name starts with it) or `top` (the first names, each starting
// with the one given).

import { readFile } from "node:fs/promises";
import { load } from "./compare-builds.mjs";
import { complete } from "../src/dataset.js";

const [manifest, expectPath = new URL("./pois-expect.json", import.meta.url)] = process.argv.slice(2);
if (!manifest) {
  console.error("usage: node scripts/check-pois.mjs <manifest.json> [expectations.json]");
  process.exit(2);
}
const dataset = await load(manifest);
const expect = JSON.parse(await readFile(expectPath, "utf8"));
let failed = 0;
for (const e of expect) {
  const opts = { exactRatio: 0.8, spreadStations: true, ...(e.near ? { near: { lat: e.near[0], lon: e.near[1] } } : {}) };
  const names = (await complete(dataset, e.q, 10, opts)).places.map((p) => p.name);
  const want = e.top ?? [e.first];
  const ok = want.every((w, i) => (names[i] ?? "").startsWith(w));
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${e.q}${e.near ? ` near ${e.near}` : ""}: ${names.slice(0, want.length + 2).join(" | ")}`);
}
console.log(failed ? `${failed} of ${expect.length} failed` : `all ${expect.length} as expected`);
process.exit(failed ? 1 : 0);
