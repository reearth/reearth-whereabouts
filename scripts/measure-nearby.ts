// How well /v1/places/near names a city from a point in it, and what it
// costs: from a places near file on disk (pipeline/build.py, "near"), for
// every point of a test set, the answer as the Worker gives it
// (packages/whereabouts/src/nearby.ts), and the range reads it took after the
// file was open.
//
//   node scripts/measure-nearby.ts <near.mokuji> <points.json> [--limit 10]
//        [--scale 100] [--per-cell 10] [--precisions 5] [--ring 2]
//
// points.json is a list of { id, name, lat, lon }: a point and the place
// expected first there (`id`, `geonames:<id>`), as scripts/nearby-points.py
// makes them for docs/api.md, `GET /v1/places/near`.

import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { MokujiIndex } from "mokuji";
import { nearby, nearbyFile } from "@reearth/whereabouts/internal/nearby";
import type { NearbyOptions } from "@reearth/whereabouts/internal/nearby";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "10" },
    scale: { type: "string" },
    "per-cell": { type: "string" },
    precisions: { type: "string" },
    ring: { type: "string" },
  },
});
const [path, pointsPath] = positionals;
if (!path || !pointsPath) throw new Error("usage: measure-nearby.ts <near.mokuji> <points.json>");
const limit = Number(values.limit);
const options: NearbyOptions = {
  ...(values.scale ? { scale: Number(values.scale) } : {}),
  ...(values["per-cell"] ? { perCell: Number(values["per-cell"]) } : {}),
  ...(values.precisions ? { precisions: values.precisions.split(",").map(Number) } : {}),
  ...(values.ring ? { ring: Number(values.ring) } : {}),
};

const handle = await open(path);
let reads = 0;
const index = await MokujiIndex.open({
  size: (await handle.stat()).size,
  read: async (offset, length) => {
    reads += 1;
    const buf = new Uint8Array(length);
    await handle.read(buf, 0, length, offset);
    return buf;
  },
});
const file = nearbyFile({ path }, index);
const points: { id: string; name: string; lat: number; lon: number }[] = JSON.parse(await readFile(pointsPath, "utf8"));

let first = 0, inThree = 0, found = 0, totalReads = 0;
const missed: string[] = [];
for (const pt of points) {
  reads = 0;
  const got = await nearby(file, { lat: pt.lat, lon: pt.lon }, limit, options);
  totalReads += reads;
  const at = got.findIndex((p) => p.source === pt.id);
  if (at === 0) first += 1;
  if (at >= 0 && at < 3) inThree += 1;
  if (at >= 0) found += 1;
  if (at !== 0 && missed.length < 15) {
    missed.push(`${pt.name} (${pt.id}) ${at < 0 ? "not listed" : `at ${at + 1}`}: ${got.slice(0, 3).map((p) => `${p.name} ${Math.round(p.distance_m)} m`).join(", ")}`);
  }
}
const n = points.length;
const pct = (x: number) => `${((100 * x) / n).toFixed(1)}%`;
console.log(JSON.stringify({ points: n, first: pct(first), in_three: pct(inThree), in_list: pct(found), reads_per_point: +(totalReads / n).toFixed(1), options }));
for (const m of missed) console.log(`  ${m}`);
await handle.close();
