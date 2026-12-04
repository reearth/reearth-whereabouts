// Drives the same pairs with the levels and with the hierarchy, the package's
// as /v1/jp-route drives (not route.js's and ch.js's), every
// read waiting `--delay` ms, and says what each read and whether they agree:
// it exits 1 if the hierarchy's drive is not as quick as the levels'. With
// --json, prints the runs for check.py (and the disagreements on stderr).
//
// With `--names`, each drive's roads (name and numbers, with the km on each)
// and the junctions it passes are printed too.
//
// With `--no-motorways`, both keep off motorways, and the hierarchy has to be
// one ch.ts built with --no-motorways.
//
//   node --max-old-space-size=8192 pipeline/drive-route/cli-ch.ts work/drive-route/drive.mokuji work/drive-route/drive-ch.mokuji [--delay=50] [--json] [--samples=<file>] [--only=ch] [--no-motorways] [--names] [--no-detail]

import { existsSync, openAsBlob, readFileSync } from "node:fs";
import { DriveGraph } from "../../packages/whereabouts/src/route/drive.ts";
import { DriveCH } from "../../packages/whereabouts/src/route/drive-ch.ts";

const args = process.argv.slice(2);
const [drivePath, chPath] = args.filter((a) => !a.startsWith("--"));
if (!drivePath || !chPath) {
  console.error("usage: node pipeline/drive-route/cli-ch.ts <drive.mokuji> <drive-ch.mokuji> [--delay=50] [--json] [--samples=<file>] [--only=ch] [--no-motorways] [--names] [--no-detail]");
  process.exit(2);
}
const delay = Number(args.find((a) => a.startsWith("--delay="))?.split("=")[1] ?? 50);
const json = args.includes("--json");
const names = args.includes("--names");
const detail = !args.includes("--no-detail"); // --no-detail: the search alone, as before the lines and names
// A drive's roads and junctions, in a line each.
const describe = (r: any) => {
  if (!r.roads) return "";
  const road = (x: any) => [...new Set([x.name, ...x.routes.map((t: any) => t.name ?? [t.network, t.ref].filter(Boolean).join(" "))].filter(Boolean))].join(" / ") || "(no name)";
  const runs = r.roads.filter((x: any) => x.km >= 0.3).map((x: any) => `${road(x)} ${x.km} km`);
  const kinds: Record<string, string> = { signals: "", motorway_junction: " (IC/JCT)", junction: " (junction)" };
  return `\n    roads: ${runs.join(" → ")}\n    junctions (${r.junctions.length}): ${r.junctions.map((j: any) => j.name + kinds[j.kind]).join(", ")}\n    line: ${r.geometry.length} points, ${r.geoDocsRead} geometry documents, ${(r.detailBytes / 1024).toFixed(0)} KB${r.unmatched ? `, ${r.unmatched} pieces not found` : ""}`;
};
const motorways = !args.includes("--no-motorways");
const only = args.find((a) => a.startsWith("--only="))?.split("=")[1];
const samplesFile = args.find((a) => a.startsWith("--samples="))?.slice("--samples=".length);
const SAMPLES: [string, [number, number], [number, number], ...unknown[]][] = samplesFile
  ? JSON.parse(readFileSync(samplesFile, "utf8"))
  : [
      ["渋谷駅 → 六本木駅", [139.7016, 35.658], [139.731, 35.6628]],
      ["東京駅 → 横浜駅", [139.7671, 35.6812], [139.6223, 35.4658]],
      ["新宿駅 → 八王子駅", [139.7006, 35.6896], [139.3389, 35.6556]],
      ["東京駅 → 成田空港", [139.7671, 35.6812], [140.386, 35.772]],
      ["東京駅 → 宇都宮駅", [139.7671, 35.6812], [139.8984, 36.5591]],
      ["東京駅 → 前橋駅", [139.7671, 35.6812], [139.0732, 36.3836]],
      ["横浜駅 → 水戸駅", [139.6223, 35.4658], [140.4766, 36.3704]],
      ["銚子駅 → 軽井沢駅", [140.8267, 35.7294], [138.6355, 36.3428]],
      ["小田原駅 → 日光駅", [139.1554, 35.2564], [139.6197, 36.7489]],
    ];

const slow = (blob: Blob) => ({
  async read(offset: number, length: number) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  },
});
const [driveBlob, chBlob] = await Promise.all([openAsBlob(drivePath), openAsBlob(chPath)]);
// The line file beside the drive file (drive-lines.mokuji), if there is one.
const linesPath = drivePath.replace(/(\.mokuji)?$/, "-lines.mokuji");
const linesBlob = existsSync(linesPath) ? await openAsBlob(linesPath) : null;
const out = [];
let differ = 0;
for (const [name, from, to] of SAMPLES) {
  const runs: Record<string, any> = {};
  for (const run of only === "ch" ? ["ch"] : ["levels", "ch"]) {
    const t = performance.now();
    let r;
    if (run === "levels") {
      const g = await DriveGraph.open(slow(driveBlob), { lines: linesBlob && slow(linesBlob) });
      r = await g.route(from, to, { motorways, detail });
    } else {
      const h = await DriveCH.open(slow(driveBlob), slow(chBlob), { lines: linesBlob && slow(linesBlob) });
      r = await h.route(from, to, { motorways, detail });
    }
    const ms = Math.round(performance.now() - t);
    runs[run] = r;
    out.push({ name, run, turns: true, ms, ...r, line: undefined });
    if (!json) {
      console.log(r.found
        ? `${name} [${run}] ${r.km} km, ${(r.seconds / 60).toFixed(1)} min — ${r.expanded} expanded, ${r.rounds} rounds${r.climbRounds !== undefined ? ` (climb ${r.climbRounds}, unpack ${r.unpackRounds}, ${r.shortcutsUsed} shortcuts)` : ""}, ${r.stats.requests} reads, ${(r.stats.bytes / 1024 / 1024).toFixed(2)} MB${r.stats.chBytes !== undefined ? ` (${(r.stats.chBytes / 1024 / 1024).toFixed(2)} MB hierarchy)` : ""}, ${ms} ms${names ? describe(r) : ""}`
        : `${name} [${run}] not found (${r.reason}), ${ms} ms`);
    }
  }
  if (runs.levels && runs.ch) {
    // Over level 0 the two should be the same; over levels 0 and 1 the
    // hierarchy may be quicker, using main roads away from the ends.
    const a = runs.levels.costExact ?? Infinity, b = runs.ch.costExact ?? Infinity;
    const slower = b > a;
    differ += slower ? 1 : 0;
    const line = a === b ? "same time" : slower ? `SLOWER: ${a} vs ${b} tenths` : `quicker: ${a} vs ${b} tenths`;
    if (json) { if (a !== b) console.error(`${name}: ${line}`); } else console.log(`  ${line}`);
  }
}
if (json) console.log(JSON.stringify(out));
if (differ) {
  console.error(`${differ} drives slower with the hierarchy`);
  process.exit(1);
}
