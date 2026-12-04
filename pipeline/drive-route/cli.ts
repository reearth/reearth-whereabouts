// Drives between sample points from the command line. Every read of the file
// waits `--delay` ms, to stand for the network; each drive says what it read.
// Each is driven once with the levels (the default radii) and once flat
// (every level everywhere, which is A* over the whole graph). With
// `--samples=<file>` (turncases.py's), the drives are those, driven once
// keeping to the turns not to make and once ignoring them.
//
// With `--names`, each drive's roads (name and numbers, with the km on each)
// and the junctions it passes are printed too.
//
// With `--no-motorways`, every drive keeps off motorways (and weighs toll
// roads and 自動車専用道路, as OFF_MOTORWAYS says).
//
// The drives are the package's (packages/whereabouts/src/route/drive.ts), as
// /v1/jp-route drives, not route.js's (the page's, which keeps off every
// road the file marks): the update's gate checks what is served.
//
//   node pipeline/drive-route/cli.ts work/drive-route/drive.mokuji [--delay=50] [--json] [--no-flat] [--samples=<file>] [--no-motorways] [--names] [--no-detail]

import { existsSync, openAsBlob, readFileSync } from "node:fs";
import { DriveGraph } from "../../packages/whereabouts/src/route/drive.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: node pipeline/drive-route/cli.ts <drive.mokuji> [--delay=50] [--json] [--no-flat] [--samples=<file>] [--no-motorways] [--names] [--no-detail]");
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
const samplesFile = args.find((a) => a.startsWith("--samples="))?.slice("--samples=".length);

// A sample is [name, from, to], and turncases.py's carry the turn after those.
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
    ];
type Run = { name: string; radius?: number[]; maxCells?: number; turns: boolean };
const RUNS: Run[] = samplesFile
  ? [{ name: "levels", turns: true }, { name: "turns ignored", turns: false }]
  : [
      { name: "levels", turns: true },
      ...(args.includes("--no-flat") ? [] : [{ name: "flat", radius: [Infinity, Infinity, Infinity], maxCells: 60000, turns: true }]),
    ];

// The line file beside it (drive-lines.mokuji), read as slowly, if there is one.
const linesPath = file.replace(/(\.mokuji)?$/, "-lines.mokuji");
const linesBlob = existsSync(linesPath) ? await openAsBlob(linesPath) : null;
const slowLines = linesBlob && {
  async read(offset: number, length: number) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return new Uint8Array(await linesBlob.slice(offset, offset + length).arrayBuffer());
  },
};
const blob = await openAsBlob(file);
const slow = {
  async read(offset: number, length: number) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  },
};
const out = [];
for (const [name, from, to] of SAMPLES) {
  for (const run of RUNS) {
    const graph = await DriveGraph.open(slow, { lines: slowLines });
    const t = performance.now();
    const r = await graph.route(from, to, { radius: run.radius, maxCells: run.maxCells, turns: run.turns, motorways, detail });
    const ms = performance.now() - t;
    out.push({ name, run: run.name, turns: run.turns, ms: Math.round(ms), ...r, line: undefined });
    if (!json) {
      console.log(r.found
        ? `${name} [${run.name}] ${r.km} km, ${(r.seconds / 60).toFixed(1)} min (km by level ${r.kmByLevel.join("/")})${r.retried ? " retried" : ""} — refused ${r.banned} turns and ${r.uturns} U-turns, ${r.expanded} expanded, ${r.cellsRead} cells, ${r.rounds} rounds, ${r.stats.requests} reads, ${(r.stats.bytes / 1024 / 1024).toFixed(2)} MB, ${ms.toFixed(0)} ms${names ? describe(r) : ""}`
        : `${name} [${run.name}] not found (${r.reason}) — ${r.cellsRead} cells, ${r.rounds} rounds, ${(r.stats.bytes / 1024 / 1024).toFixed(2)} MB`);
    }
  }
}
if (json) console.log(JSON.stringify(out));
console.error(`whole file: ${(blob.size / 1024 / 1024).toFixed(1)} MB`);
