// Trips between sample points in the 23 wards, from the command line. Every
// read of the walking graph waits `--delay` ms, to stand for the network; the
// rail graph is read whole (387 KB), as the trip page does.
//
//   node proto/trip-route/cli.ts work/walk-route/walk.mokuji work/rail-route/rail.mokuji [--delay=50]

import { openAsBlob } from "node:fs";
import { RailGraph } from "../rail-route/route.js";
import { WalkGraph } from "../walk-route/route.js";
import { trip } from "./trip.js";

const args = process.argv.slice(2);
const [walkFile, railFile] = args.filter((a) => !a.startsWith("--"));
if (!walkFile || !railFile) {
  console.error("usage: node proto/trip-route/cli.ts <walk.mokuji> <rail.mokuji> [--delay=50]");
  process.exit(2);
}
const delay = Number(args.find((a) => a.startsWith("--delay="))?.split("=")[1] ?? 50);

const SAMPLES: [string, [number, number], [number, number]][] = [
  ["新宿駅西口 → 都庁", [139.6989, 35.6915], [139.6917, 35.6896]],
  ["東京大学 → 六本木ヒルズ", [139.762, 35.7126], [139.7292, 35.6604]],
  ["浅草寺 → 渋谷スクランブル交差点", [139.7967, 35.7148], [139.7005, 35.6595]],
  ["早稲田大学 → 東京タワー", [139.7196, 35.709], [139.7454, 35.6586]],
  ["戸越銀座 → 上野公園", [139.7155, 35.6155], [139.7714, 35.7148]],
  ["練馬区役所 → 葛西臨海公園", [139.6517, 35.7357], [139.862, 35.6431]],
];

const walkBlob = await openAsBlob(walkFile);
const slow = {
  size: walkBlob.size,
  async read(offset: number, length: number) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return new Uint8Array(await walkBlob.slice(offset, offset + length).arrayBuffer());
  },
};
const rail = await RailGraph.open(await openAsBlob(railFile));
const stations = await rail.stations();

for (const [name, from, to] of SAMPLES) {
  const walk = await WalkGraph.open(slow);
  const t = performance.now();
  const r = await trip(walk, rail, stations, from, to);
  const ms = performance.now() - t;
  console.log(`${name}: ${r.found ? `${Math.round(r.best.minutes)} min by ${r.best.kind}` : "no trip"} — walk graph ${r.reads.walk.rounds} rounds, ${(r.reads.walk.bytes / 1024).toFixed(0)} KB, ${ms.toFixed(0)} ms`);
  for (const o of r.options) {
    const legs = o.legs.map((l) => (l.walk ? `walk ${l.metres} m${l.to ? ` to ${l.to}` : l.from ? ` from ${l.from}` : ""}` : `${l.line.name} ${l.stations[0].name}→${l.stations[l.stations.length - 1].name}`)).join(", ");
    console.log(`    ${o.kind}: ${Math.round(o.minutes)} min — ${legs}`);
  }
}
