// Routes between station group codes from the command line, reading the file
// from disk a payload block at a time, and says what each route read.
//
//   node proto/rail-route/cli.ts work/rail-route/rail.mokuji 003700 004113
//   node proto/rail-route/cli.ts work/rail-route/rail.mokuji --samples
//
// Codes are jp-pois' `jp-ksj-n02:<code>` without the prefix; `--samples`
// looks each sample pair's names up in the live /v1/jp-pois.

import { openAsBlob } from "node:fs";
import { RailGraph } from "./route.js";

const [file, ...rest] = process.argv.slice(2);
const transferArg = rest.find((a) => a.startsWith("--transfer="));
const transfer = transferArg ? Number(transferArg.split("=")[1]) : 8;
if (!(transfer >= 0)) {
  console.error("--transfer is minutes, a number of 0 or more");
  process.exit(2);
}
const args = rest.filter((a) => !a.startsWith("--transfer="));

const SAMPLES: [string, string][] = [
  ["新宿駅", "東京駅"],
  ["渋谷駅", "浅草駅"],
  ["横浜駅", "大宮駅"],
  ["東京駅", "新大阪駅"],
  ["東京駅", "博多駅"],
  ["札幌駅", "函館駅"],
  ["梅田駅", "三宮駅"],
  ["京都駅", "奈良駅"],
  ["名古屋駅", "金沢駅"],
  ["高尾駅", "成田空港駅"],
  ["鹿児島中央駅", "新青森駅"],
];

async function codeOf(name: string): Promise<{ code: string; name: string; city: string | null }> {
  const url = `https://whereabouts.reearth.land/v1/jp-pois?q=${encodeURIComponent(name)}&limit=5`;
  const body = await (await fetch(url)).json();
  const hit = body.results.find((r: { source: string }) => r.source.startsWith("jp-ksj-n02:"));
  if (!hit) throw new Error(`no station for ${name}`);
  return { code: hit.source.slice("jp-ksj-n02:".length), name: hit.name, city: hit.city };
}

function show(r: any) {
  if (!r) return console.log("  unknown code");
  if (!r.found) return console.log(`  no route (${r.expanded} expanded, ${r.stats.requests} reads)`);
  console.log(`  ${r.minutes} min, ${r.transfers} transfers — ${r.expanded} states expanded, ${r.blocksRead} blocks, ${r.stats.requests} reads, ${(r.stats.bytes / 1024).toFixed(0)} KB`);
  for (const l of r.legs) {
    const s = l.stations;
    const what = l.walk ? "徒歩" : `${l.line.name}（${l.line.operator}）`;
    console.log(`    ${s[0].name} → ${s[s.length - 1].name}  ${what}  ${(l.metres / 1000).toFixed(1)} km, ${s.length - 1} stops`);
  }
}

if (args[0] === "--samples") {
  for (const [a, b] of SAMPLES) {
    // A fresh reader each time, as a page opening for one query would be.
    const graph = await RailGraph.open(await openAsBlob(file));
    const [ca, cb] = await Promise.all([codeOf(a), codeOf(b)]);
    console.log(`${a} → ${b}: ${ca.name} (${ca.city}, ${ca.code}) → ${cb.name} (${cb.city}, ${cb.code})`);
    const t = performance.now();
    const r = await graph.route(ca.code, cb.code, { transfer });
    show(r);
    console.log(`    ${(performance.now() - t).toFixed(0)} ms`);
  }
} else if (args.length === 2) {
  const graph = await RailGraph.open(await openAsBlob(file));
  show(await graph.route(args[0], args[1], { transfer }));
} else {
  console.error("usage: node proto/rail-route/cli.ts <rail.mokuji> (<from code> <to code> | --samples) [--transfer=8]");
  process.exit(2);
}
