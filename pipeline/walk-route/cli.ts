// Walks between sample points from the command line, reading the cells from
// disk with a delay a read to stand for the network, and says what each walk
// read. The search is packages/whereabouts' WalkGraph.route, what
// /v1/jp-route runs for a leg up to 20 km in a straight line; a longer leg
// goes along a drive there (walk-corridor.ts), which this does not do, so
// 練馬駅 → 葛西駅 (21.4 km) is searched here as a shorter walk would be.
//
//   node pipeline/walk-route/cli.ts work/walk-route/walk.mokuji [--delay=50] [--json]
//
// Each walk opens the file afresh, as a page asked for one walk would: once
// reading only the cells it reaches, once with the ring around each, and once
// for a wheelchair. With the line file beside it (walk-lines.mokuji), rounds
// and bytes include opening it and the round that reads the line and names
// after the search (the search's own are in brackets), and the ways the walk
// follows by name are listed under the first; `--no-lines` leaves the line
// file unread. `--json` writes every result, with its path and line, for
// check.py.

import { existsSync, openAsBlob } from "node:fs";
import { WalkGraph } from "../../packages/whereabouts/src/route/walk.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("usage: node pipeline/walk-route/cli.ts <walk.mokuji> [--delay=50] [--json]");
  process.exit(2);
}
const delay = Number(args.find((a) => a.startsWith("--delay="))?.split("=")[1] ?? 50);
const json = args.includes("--json");
const noLines = args.includes("--no-lines");

export const SAMPLES: [string, [number, number], [number, number]][] = [
  ["新宿駅西口 → 都庁", [139.6989, 35.6915], [139.6917, 35.6896]],
  ["新宿駅 → 渋谷駅", [139.7006, 35.6896], [139.7016, 35.658]],
  ["東京駅 → 浅草寺", [139.765, 35.6812], [139.7967, 35.7148]],
  ["渋谷駅 → 東京駅", [139.7016, 35.658], [139.765, 35.6812]],
  ["池袋駅 → 品川駅", [139.7109, 35.7295], [139.7387, 35.6285]],
  ["練馬駅 → 葛西駅", [139.6545, 35.7378], [139.8723, 35.6634]],
  // Outside Tokyo, for the file of all of Japan (the 23 wards' has no paths there).
  ["札幌駅 → 大通公園", [141.3508, 43.0687], [141.3545, 43.0597]],
  ["名古屋駅 → 栄", [136.8816, 35.1709], [136.9086, 35.1681]],
  ["京都駅 → 清水寺", [135.7588, 34.9858], [135.785, 34.9949]],
  ["大阪駅 → なんば駅", [135.4959, 34.7025], [135.5013, 34.6662]],
  ["博多駅 → 天神駅", [130.4207, 33.5897], [130.3989, 33.5914]],
  ["県庁前駅 → 首里城", [127.6795, 26.2137], [127.7195, 26.217]],
  ["妻籠宿 → 馬籠宿", [137.596, 35.5764], [137.5685, 35.5279]],
];

// A Source that holds every read `delay` ms, as a round trip would.
const slowly = (blob: Blob) => ({
  size: blob.size,
  async read(offset: number, length: number) {
    await new Promise((r) => setTimeout(r, delay));
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  },
});
const blob = await openAsBlob(file);
const slow = slowly(blob);
const linesFile = file.replace(/(\.mokuji)?$/, "-lines.mokuji");
const lineBlob = !noLines && existsSync(linesFile) ? await openAsBlob(linesFile) : null;

/** The ways walked along by name, each run of edges of the same name and ref as one. */
function named(edges: { name: string | null; ref: string | null; metres: number }[]) {
  const runs: { label: string; metres: number }[] = [];
  for (const e of edges) {
    const label = e.name || e.ref ? `${e.name ?? ""}${e.ref ? ` (${e.ref})` : ""}`.trim() : "";
    const last = runs[runs.length - 1];
    if (last && last.label === label) last.metres += e.metres;
    else runs.push({ label, metres: e.metres });
  }
  return runs.map((r) => `${r.label || "—"} ${Math.round(r.metres)} m`).join(", ");
}

const out = [];
const RUNS = [
  { prefetch: "none", wheelchair: false },
  { prefetch: "ring", wheelchair: false },
  { prefetch: "ring", wheelchair: true },
];
for (const [name, from, to] of SAMPLES) {
  for (const { prefetch, wheelchair } of RUNS) {
    const graph = await WalkGraph.open(slow, { lines: lineBlob && slowly(lineBlob) });
    const t = performance.now();
    const r = await graph.route(from, to, { prefetch, wheelchair, lines: !noLines });
    const ms = performance.now() - t;
    out.push({ name, prefetch, wheelchair, ms: Math.round(ms), ...r });
    if (!json) {
      const mode = `${prefetch}${wheelchair ? ", wheelchair" : ""}`;
      const search = r.search ? ` (search ${r.search.rounds} rounds, ${(r.search.bytes / 1024).toFixed(0)} KB)` : "";
      console.log(r.found
        ? `${name} [${mode}] ${(r.metres / 1000).toFixed(2)} km, ${r.steps} steps — ${r.expanded} expanded, ${r.cellsRead} cells, ${r.rounds} rounds, ${r.stats.requests} reads, ${(r.stats.bytes / 1024).toFixed(0)} KB${search}, ${ms.toFixed(0)} ms, ${r.line.length} points`
        : `${name} [${mode}] not found (${r.reason})`);
      if (r.found && r.edges && prefetch === "none") console.log(`  ${named(r.edges)}`);
    }
  }
}
if (json) console.log(JSON.stringify(out));
console.error(`whole file: ${(blob.size / 1024 / 1024).toFixed(1)} MB${lineBlob ? `, line file ${(lineBlob.size / 1024 / 1024).toFixed(1)} MB` : ""}`);
