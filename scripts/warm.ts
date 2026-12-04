#!/usr/bin/env node
// Drives POST /v1/_warm until the set is done.
//
//   WARM_SECRET=... node scripts/warm.ts --structural [--url https://whereabouts.reearth.land]
//   WARM_SECRET=... node scripts/warm.ts --prefixes prefixes.json
//
// Every request is answered by the data center nearest to where this runs, so
// that is the one data center it warms (docs/internals.md, "Warming").

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "https://whereabouts.reearth.land" },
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

/** What POST /v1/_warm answers (src/warm.ts): the chunks a call read, and,
 * by what it was asked, how far through the blocks or prefixes it got. */
interface Warmed {
  colo: string | null;
  chunks: { hits: number; misses: number };
  blocks: number;
  total: number;
  next: number | null;
  prefixes: number;
}

/** An answer, checked as far as the totals and the cursor read it; the rest
 * is only printed. */
function asWarmed(value: unknown): Warmed {
  const chunks = typeof value === "object" && value !== null && "chunks" in value ? value.chunks : undefined;
  if (typeof chunks !== "object" || chunks === null || !("hits" in chunks) || typeof chunks.hits !== "number" ||
    !("misses" in chunks) || typeof chunks.misses !== "number") {
    throw new Error(`no chunk counts in ${JSON.stringify(value)}`);
  }
  return value as Warmed;
}

async function post(body: Record<string, unknown>): Promise<Warmed> {
  const res = await fetch(`${values.url}/v1/_warm`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, ...(values.file ? { file: values.file } : {}) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return asWarmed(JSON.parse(text));
}

const totals = { hits: 0, misses: 0 };
const add = (r: Warmed) => {
  totals.hits += r.chunks.hits;
  totals.misses += r.chunks.misses;
};

if (values.structural) {
  let cursor: number | null = 0;
  while (cursor !== null) {
    const r = await post({ structural: true, cursor, budget: Number(values.budget) });
    add(r);
    console.error(`${r.colo} blocks ${cursor}..${cursor + r.blocks} of ${r.total}, chunk misses ${r.chunks.misses}`);
    cursor = r.next;
  }
}

if (values.prefixes) {
  const prefixes: unknown = JSON.parse(await readFile(values.prefixes, "utf8"));
  if (!Array.isArray(prefixes)) throw new Error(`${values.prefixes} is not a list of prefixes`);
  const size = Number(values.batch);
  for (let i = 0; i < prefixes.length; i += size) {
    const r = await post({ prefixes: prefixes.slice(i, i + size), limit: Number(values.limit) });
    add(r);
    console.error(`${r.colo} prefixes ${i}..${i + r.prefixes} of ${prefixes.length}, chunk misses ${r.chunks.misses}`);
  }
}

console.log(JSON.stringify(totals));
