// Whether a places build answers as it should before it is published: a few
// names asked of the files on disk the way /v1/places answers them
// (packages/whereabouts/src/complete.ts), and a few points the way
// /v1/places/near does (packages/whereabouts/src/nearby.ts). A failure
// stops .github/workflows/update-places.yml before anything is uploaded.
//
//   node scripts/check-places.ts build/places/manifest.json

import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MokujiIndex } from "mokuji";
import { load } from "./compare-builds.ts";
import { complete } from "../src/dataset.ts";
import { nearby, nearbyFile } from "@reearth/whereabouts/internal/nearby";
import type { WhereaboutsManifest } from "@reearth/whereabouts/internal/open";

const [manifestPath] = process.argv.slice(2);
if (!manifestPath) {
  console.error("usage: node scripts/check-places.ts <manifest.json>");
  process.exit(2);
}
const manifest: WhereaboutsManifest = JSON.parse(await readFile(manifestPath, "utf8"));
const dataset = await load(manifestPath);
let failed = 0;
const check = (what: string, problem: string | null) => {
  console.log(`${problem ? "FAIL" : "ok  "}  ${what}${problem ? `: ${problem}` : ""}`);
  if (problem) failed += 1;
};

for (const key of ["places_planet", "places_countries", "places_codes", "places_near"] as const) {
  check(`the manifest lists ${key}`, manifest[key] ? null : "missing");
}

// Typed: the place itself first, with its Wikidata id where GeoNames links it.
for (const [q, name, wikidata] of [["tokyo", "Tokyo", "Q1490"], ["paris", "Paris", "Q90"], ["東京タワー", "Tokyo Tower", "Q183536"]]) {
  const first = (await complete(dataset, q, 10)).places[0];
  check(`${q} finds ${name} first, ${wikidata}`,
    first?.name === name && first.wikidata === wikidata ? null : `${first?.name} ${first?.wikidata ?? "(no wikidata)"}`);
}

// Near a point: the place there first, and nothing at sea.
if (manifest.places_near) {
  const path = join(dirname(manifestPath), manifest.places_near.path);
  const file = nearbyFile(manifest.places_near, await MokujiIndex.open(await openAsBlob(path)));
  for (const [lat, lon, name] of [[25.7907, -80.13, "Miami Beach"], [48.8566, 2.3522, "Paris"], [-33.8688, 151.2093, "Sydney"]] as const) {
    const first = (await nearby(file, { lat, lon }, 5))[0];
    check(`near ${lat},${lon} is ${name} first`, first?.name === name ? null : `${first?.name ?? "nothing"}`);
  }
  const sea = await nearby(file, { lat: 30, lon: -40 }, 5);
  check("the middle of the Atlantic has nothing near", sea.length ? sea.map((p) => p.name).join(", ") : null);
}

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
