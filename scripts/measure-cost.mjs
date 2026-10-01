// What answering costs, per query, the way the Worker pays for it: range
// reads (what /v1/autocomplete reports as cost.range_reads), 64 KiB chunks
// fetched from storage on a cache miss (read.js keeps chunks in the edge
// cache and shares a chunk being fetched), and round trips, the reads that
// had to wait for one another.
//
//   node scripts/measure-cost.mjs <manifest.json> <queries> [--legacy] [--limit 10]
//
// Two passes over the queries in one process: the first opens every file and
// starts with an empty chunk cache, the second finds both warm. Round trips
// are measured by making every read take DELAY ms and timing the query.
// --legacy answers as /v1/autocomplete did before exact and code matches.

import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { complete } from "../src/dataset.js";
import { legacy, load } from "./compare-builds.mjs";
import { MokujiIndex } from "../src/vendor/mokuji/index.js";

const CHUNK = 64 * 1024;
const DELAY = 20;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { legacy: { type: "boolean", default: false }, limit: { type: "string", default: "10" } },
});
const [manifestPath, queriesPath] = positionals;
const limit = Number(values.limit);

const cache = new Map(); // `${path}:${chunk}` -> Promise
const counts = { reads: 0, misses: 0 };
const handles = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function opener(path) {
  const file = await open(path);
  handles.push(file);
  const chunk = (i) => {
    const k = `${path}:${i}`;
    if (!cache.has(k)) {
      counts.misses += 1;
      cache.set(k, (async () => {
        const buf = new Uint8Array(CHUNK);
        const { bytesRead } = await file.read(buf, 0, CHUNK, i * CHUNK);
        return buf.subarray(0, bytesRead);
      })());
    }
    return cache.get(k);
  };
  return MokujiIndex.open({
    read: async (offset, length) => {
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
    },
  });
}

const queries = (await readFile(queriesPath, "utf8"))
  .split("\n")
  .filter(Boolean)
  .map((line) => line.split("\t").at(-1));

const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))];
const summary = (xs) => ({ mean: Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)), p50: pct(xs, 50), p90: pct(xs, 90), p99: pct(xs, 99) });

let dataset = null;
const result = {};
for (const pass of ["first", "second"]) {
  const reads = [], misses = [], rounds = [];
  for (const q of queries) {
    const before = { ...counts };
    const t0 = performance.now();
    dataset ??= await load(manifestPath, opener);
    await (values.legacy ? legacy(dataset, q, limit) : complete(dataset, q, limit));
    // Reads that waited for one another add DELAY each; what is left over is
    // the CPU time of decoding, well under DELAY per query.
    rounds.push(Math.floor((performance.now() - t0) / DELAY));
    reads.push(counts.reads - before.reads);
    misses.push(counts.misses - before.misses);
  }
  result[pass] = { reads: summary(reads), chunk_misses: summary(misses), round_trips: summary(rounds) };
}
console.log(JSON.stringify({ manifest: manifestPath, mode: values.legacy ? "legacy" : "current", queries: queries.length, ...result }, null, 2));
