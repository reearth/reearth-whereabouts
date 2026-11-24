#!/usr/bin/env node
// Drives POST /v1/_warm until the set is done.
//
//   WARM_SECRET=... node scripts/warm.mjs --structural [--url https://places.reearth.land]
//   WARM_SECRET=... node scripts/warm.mjs --prefixes prefixes.json
//
// Every request is answered by the data center nearest to where this runs, so
// that is the one data center it warms (README.md, "Warming").

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "https://places.reearth.land" },
    structural: { type: "boolean", default: false },
    prefixes: { type: "string" },
    file: { type: "string" },
    budget: { type: "string", default: "100" },
    batch: { type: "string", default: "50" },
    limit: { type: "string", default: "20" },
  },
});

const secret = process.env.WARM_SECRET;
if (!secret || (!values.structural && !values.prefixes)) {
  console.error("WARM_SECRET, and --structural or --prefixes <file.json>, are required");
  process.exit(2);
}

async function post(body) {
  const res = await fetch(`${values.url}/v1/_warm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, ...(values.file ? { file: values.file } : {}) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return JSON.parse(text);
}

const totals = { hits: 0, misses: 0 };
const add = (r) => {
  totals.hits += r.chunks.hits;
  totals.misses += r.chunks.misses;
};

if (values.structural) {
  let cursor = 0;
  while (cursor !== null) {
    const r = await post({ structural: true, cursor, budget: Number(values.budget) });
    add(r);
    console.error(`${r.colo} blocks ${cursor}..${cursor + r.blocks} of ${r.total}, chunk misses ${r.chunks.misses}`);
    cursor = r.next;
  }
}

if (values.prefixes) {
  const prefixes = JSON.parse(await readFile(values.prefixes, "utf8"));
  const size = Number(values.batch);
  for (let i = 0; i < prefixes.length; i += size) {
    const r = await post({ prefixes: prefixes.slice(i, i + size), limit: Number(values.limit) });
    add(r);
    console.error(`${r.colo} prefixes ${i}..${i + r.prefixes} of ${prefixes.length}, chunk misses ${r.chunks.misses}`);
  }
}

console.log(JSON.stringify(totals));
