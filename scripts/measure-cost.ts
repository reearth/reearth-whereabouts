// What answering costs, per query, the way the Worker pays for it: range
// reads (what /v1/autocomplete reports as cost.range_reads), 64 KiB chunks
// fetched from storage on a cache miss (read.ts keeps chunks in the edge
// cache and shares a chunk being fetched), and round trips, the reads that
// had to wait for one another.
//
//   node scripts/measure-cost.ts <manifest.json> <queries> [--legacy] [--limit 10]
//                                [--no-planet] [--no-memo] [--prefer JP]
//
// Two passes over the queries in one process: the first opens every file and
// starts with an empty chunk cache, the second finds both warm. Round trips
// are measured by making every read take DELAY ms and timing the query, so
// run one measurement at a time: a busy CPU counts as round trips.
// --legacy answers as /v1/autocomplete did before exact and code matches.
// --no-planet leaves the manifest's planet unread and asks every shard, as
// before there was one; --no-memo reads a range again when one query asks
// for it twice, as read.ts did before it remembered ranges per request.
// --prefer answers as /v1/autocomplete?prefer= does, reading the country
// files too.

import { open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { parseArgs } from "node:util";
import { complete } from "../src/dataset.ts";
import { legacy, load } from "./compare-builds.ts";
import type { Dataset } from "@reearth/whereabouts/internal/complete";
import { MokujiIndex } from "mokuji";

const CHUNK = 64 * 1024;
const DELAY = 20;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { legacy: { type: "boolean", default: false }, "no-memo": { type: "boolean", default: false },
    "no-planet": { type: "boolean", default: false }, prefer: { type: "string" }, limit: { type: "string", default: "10" },
    // Stations spread out, as the Worker answers POIs (packages/whereabouts/src/complete.ts).
    "spread-stations": { type: "boolean", default: false } },
});
const [manifestPath, queriesPath] = positionals;
const limit = Number(values.limit);

const cache = new Map<string, Promise<Uint8Array>>(); // `${path}:${chunk}` -> Promise
const counts = { reads: 0, misses: 0 };
let memo = new Map<string, Promise<Uint8Array>>(); // ranges read in the current query
const handles: FileHandle[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(DELAY);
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
  // As read.ts does: the same range twice in one query is read once.
  const { size } = await file.stat();
  return MokujiIndex.open({
    size,
    read: (offset, length) => {
      if (values["no-memo"]) return read(offset, length);
      const k = `${path}:${offset}:${length}`;
      let got = memo.get(k);
      if (!got) memo.set(k, (got = read(offset, length)));
      return got;
    },
  });
}

const queries = (await readFile(queriesPath, "utf8"))
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const cols = line.split("\t");
    return cols[cols.length - 1];
  });

const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))];
const summary = (xs: number[]) => ({ mean: Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)), p50: pct(xs, 50), p90: pct(xs, 90), p99: pct(xs, 99) });

let dataset: Dataset | null = null;
const result: Record<string, unknown> = {};
for (const pass of ["first", "second"]) {
  const reads: number[] = [], misses: number[] = [], rounds: number[] = [];
  for (const q of queries) {
    const before = { ...counts };
    memo = new Map();
    const t0 = performance.now();
    dataset ??= await load(manifestPath, opener);
    await (values.legacy ? legacy(dataset, q, limit) : complete(dataset, q, limit, { planet: !values["no-planet"], prefer: values.prefer ? values.prefer.split(",") : null,
      spreadStations: values["spread-stations"] }));
    // Reads that waited for one another add DELAY each; what is left over is
    // the CPU time of decoding, well under DELAY per query.
    rounds.push(Math.floor((performance.now() - t0) / DELAY));
    reads.push(counts.reads - before.reads);
    misses.push(counts.misses - before.misses);
  }
  result[pass] = { reads: summary(reads), chunk_misses: summary(misses), round_trips: summary(rounds) };
}
console.log(JSON.stringify({ manifest: manifestPath, mode: values.legacy ? "legacy" : "current", queries: queries.length, ...result }, null, 2));
