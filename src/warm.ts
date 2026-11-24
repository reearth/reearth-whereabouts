// Warming: reading what queries will read, inside the Worker, so the chunks
// land in the same caches.default the API reads from.
//
// The Cache API is per data center. A warm request fills the cache of the one
// data center that ran it, and no other; see docs/internals.md, "Warming".
//
//   POST /v1/_warm  { "structural": true, "cursor": 0, "budget": 100 }
//     the resident set of every segment and of the planet, then the payload
//     blocks that every completion-table entry points at, `budget` blocks per
//     call; the response's `next` is the cursor for the following call, null
//     when done
//   POST /v1/_warm  { "prefixes": ["tok", "osa"], "limit": 20 }
//     each prefix answered the way /v1/autocomplete answers it with no
//     countries= (from the planet, when there is one), and then over every
//     segment, which covers any countries= filter too: a segment reads the
//     same for a prefix whichever others were left out
//
// Off unless WARM_SECRET is set, and then only with it as a bearer token.

import type { MokujiIndex } from "mokuji";
import { complete, fileDataset, isRecord, manifestDataset } from "./dataset.ts";
import type { ServedDataset } from "./dataset.ts";
import { current, readRange } from "./read.ts";
import type { FileMeta, IncomingRequest } from "./read.ts";
import type { Json } from "./index.ts";

/** The Worker's bindings, with the secret that turns warming on (a secret,
 * so not in wrangler.jsonc, nor in the Env `wrangler types` writes from it). */
export type WarmEnv = Env & { WARM_SECRET?: string };

/** A file a dataset reads, and what its chunks are read under. */
interface WarmFile {
  index: MokujiIndex;
  key: string;
  meta: FileMeta;
}

/** A payload block, by its file and the first document in it. */
interface Block {
  segment: number;
  doc: number;
}

const MAX_BUDGET = 500;
const MAX_PREFIXES = 100;

// Sections a reader holds in memory after opening (SPEC.md §4; the list
// mokuji.js's open() reads). Everything else is read per query.
const RESIDENT = new Set([0x0001, 0x0010, 0x0012, 0x0013, 0x0031, 0x0032, 0x0033]);
// mokuji.js reads this much of a file's head when it opens it.
const OPEN_PREFIX = 256 * 1024;

async function authorized(request: Request, secret: string): Promise<boolean> {
  const got = new TextEncoder().encode(request.headers.get("Authorization") ?? "");
  const want = new TextEncoder().encode(`Bearer ${secret}`);
  return got.length === want.length && crypto.subtle.timingSafeEqual(got, want);
}

/** The files a dataset reads: its segments, then its planet if it has one. */
function filesOf(dataset: ServedDataset): WarmFile[] {
  const files = dataset.collection.segments.map((index, i): WarmFile => ({ index, key: dataset.keys[i], meta: dataset.metas[i] }));
  if (dataset.planet) files.push({ index: dataset.planet.collection.segments[0], key: dataset.planet.key, meta: dataset.planet.meta });
  return files;
}

/** Every payload block a completion entry points at, per file, in order. */
function structuralBlocks(files: WarmFile[]): Block[] {
  const out: Block[] = [];
  files.forEach(({ index }, segment) => {
    if (!index.completions || !index.payloadOffsets) return;
    const perBlock = new DataView(index.payloadOffsets.buffer, index.payloadOffsets.byteOffset).getUint32(4, true);
    const ordinals = new Set<number>();
    for (const docs of index.completions.entries.values()) {
      for (const doc of docs) ordinals.add(Math.floor(doc / perBlock));
    }
    for (const ordinal of [...ordinals].sort((a, b) => a - b)) {
      // The first document of a block stands for it: payloadSpan reads whole blocks.
      out.push({ segment, doc: ordinal * perBlock });
    }
  });
  return out;
}

async function warmResident(env: Env, files: WarmFile[]): Promise<void> {
  await Promise.all(
    // The meta the dataset reads them under, so that the chunks warmed are
    // the ones it asks for.
    files.map(async ({ index, key, meta }) => {
      let end = OPEN_PREFIX;
      for (const [id, s] of index.sections) if (RESIDENT.has(id)) end = Math.max(end, s.offset + s.length);
      await readRange(env, key, meta, 0, Math.min(end, meta.size) - 1);
    })
  );
}

async function warmStructural(
  env: Env,
  dataset: ServedDataset,
  cursor: number,
  budget: number,
): Promise<{ total: number; blocks: number; next: number | null }> {
  const files = filesOf(dataset);
  const blocks = structuralBlocks(files);
  if (cursor === 0) await warmResident(env, files);
  const batch = blocks.slice(cursor, cursor + budget);
  await Promise.all(
    files.map(({ index }, segment) => {
      const docs = batch.filter((b) => b.segment === segment).map((b) => b.doc);
      return docs.length ? index.payloadSpan(docs) : null;
    })
  );
  const next = cursor + batch.length;
  return { total: blocks.length, blocks: batch.length, next: next < blocks.length ? next : null };
}

async function warmPrefixes(dataset: ServedDataset, prefixes: string[], limit: number): Promise<{ prefixes: number }> {
  let answered = 0;
  for (const p of prefixes) {
    await complete(dataset, p, limit);
    // The shards too, which the planet answered for: a countries= filter
    // reads them.
    if (dataset.planet) await complete(dataset, p, limit, { planet: false });
    answered += 1;
  }
  return { prefixes: answered };
}

export async function warm(request: IncomingRequest, env: WarmEnv, json: Json): Promise<Response> {
  if (!env.WARM_SECRET) return json({ error: "not found" }, 404);
  if (!(await authorized(request, env.WARM_SECRET))) return json({ error: "unauthorized" }, 401);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, { Allow: "POST" });

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  const body = isRecord(parsed) ? parsed : {};

  // Every segment, not a country's: a warm run is for everyone who asks here.
  let dataset: ServedDataset | null;
  if (body.file) {
    dataset = await fileDataset(env, String(body.file));
    if (!dataset) return json({ error: "file not found" }, 404);
  } else {
    if (!env.PLACES_MANIFEST) return json({ error: "no manifest configured" }, 503);
    dataset = await manifestDataset(env, env.PLACES_MANIFEST, null);
  }

  const store = current();
  const pending: Promise<unknown>[] = (store.pending = []);
  let result;
  const prefixes: unknown = body.prefixes;
  if (Array.isArray(prefixes)) {
    if (prefixes.length > MAX_PREFIXES || !prefixes.every((p): p is string => typeof p === "string" && p !== "")) {
      return json({ error: `prefixes must be at most ${MAX_PREFIXES} non-empty strings` }, 400);
    }
    const limit = Math.min(Math.max(Number(body.limit) || 20, 1), 50);
    result = await warmPrefixes(dataset, prefixes, limit);
  } else if (body.structural) {
    const cursor = Math.max(Number(body.cursor) || 0, 0);
    const budget = Math.min(Math.max(Number(body.budget) || 100, 1), MAX_BUDGET);
    result = await warmStructural(env, dataset, cursor, budget);
  } else {
    return json({ error: "give prefixes or structural" }, 400);
  }
  // Wait for the cache writes, so a finished response means a warm cache.
  await Promise.all(pending);
  const { stats } = store;
  return json(
    {
      dataset: { name: dataset.name, version: dataset.version, segments: dataset.segments },
      ...result,
      chunks: { hits: stats.hits, misses: stats.misses, written: pending.length },
      colo: request.cf?.colo ?? null,
    },
    200,
    { "Cache-Control": "no-store" }
  );
}
