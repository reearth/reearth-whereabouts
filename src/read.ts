// Reading objects from R2 through the edge cache.
//
// R2 is read in runs of aligned 64 KiB chunks (chunks, readWanted), and each chunk is kept in the edge
// cache under the object's key and a version of its content: the
// content_hash a manifest lists it with (dataset.ts), else its ETag. A
// chunk's key names one content, so it never goes stale and is cached for
// as long as the edge keeps it; a file rewritten under its key is read
// under its new hash. A chunk read from R2 whose object is not the size it
// was opened at is not cached: the file was rewritten after its manifest
// was read.

import { AsyncLocalStorage } from "node:async_hooks";

export const CHUNK = 64 * 1024;
export const IMMUTABLE = "public, max-age=31536000, immutable";
const CHUNK_ORIGIN = "https://whereabouts.reearth.land/__chunk/";
// v2: heads before it were kept a day, and would outlast a rewrite.
const HEAD_ORIGIN = "https://whereabouts.reearth.land/__head/v2/";
// A head is the ETag of an object at a key, which a rewrite changes: kept
// for minutes, so a rewritten file is served as it is within them.
const HEAD_TTL_S = 300;
// The most chunks one R2 GET fetches (4 MiB): a routing file opens with 3 MB,
// and a hierarchy's core is 3 MB stored.
const RUN_MAX = 64;
// The most chunks nobody asked for that one R2 GET reads across (512 KiB),
// rather than be two GETs: a few ms more of transfer, where a GET more is
// 100 ms or more, and more again queued behind six others.
const GAP = 8;
// The most chunks read across that a request keeps (8 MiB), beside the drive
// it runs in a 128 MB isolate.
const SPARE_MAX = 128;

/** What a request read and from where: the Server-Timing header
 * (serverTiming) and the demand point (demand.ts) report it. */
export interface Stats {
  reads: number;
  /** The bytes of those reads (a route's cost.bytes). */
  bytes: number;
  hits: number;
  misses: number;
  r2ms: number;
  /** R2 range GETs of chunks: a run of missing chunks is one (chunks). */
  r2reads: number;
  r2meta: number;
  r2metaMs: number;
  open: number;
  answer: "hit" | "miss" | null;
  start: number;
}

/** A request as it is seen from code shared by every request: its stats, its
 * ctx, the cache writes a warm run waits for, the ranges it has read, and
 * the chunks its reads of this turn want (chunks). */
export interface RequestStore {
  stats: Stats;
  ctx: ExecutionContext;
  pending?: Promise<unknown>[];
  /** The ranges read, kept to the end of the request; null keeps none (a
   * route's reads, which keep what they read as cells: see readRange). */
  ranges?: Map<string, Promise<Uint8Array>> | null;
  wanted?: Map<string, Wanted>;
  spare?: Map<string, Uint8Array>;
}

/** The chunks of one object that the reads of a request in one turn want,
 * each with what to settle when it is read. */
interface Wanted {
  env: BucketEnv;
  key: string;
  meta: FileMeta;
  chunks: Map<number, Deferred>;
}

/** A chunk's promise, with what settles it. */
interface Deferred {
  promise: Promise<Uint8Array>;
  resolve: (bytes: Uint8Array) => void;
  reject: (e: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: Deferred["resolve"], reject!: Deferred["reject"];
  const promise = new Promise<Uint8Array>((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

/** An object's size and the version its chunks are cached under: its ETag,
 * or the content_hash a manifest lists it with (dataset.ts). */
export interface FileMeta {
  size: number;
  etag: string;
}

/** A request as the Worker is given it, with the `cf` the edge adds. */
export type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/** The bindings reading needs: the bucket. Both Workers have it (index.ts,
 * route-worker.ts). */
export type BucketEnv = Pick<Env, "reearth_places">;

// Per-request stats and ctx, reachable from a MokujiIndex that is shared by
// every request in the isolate. `pending`, when set, collects cache writes so
// that a warm run can wait for them instead of leaving them to waitUntil.
export const als = new AsyncLocalStorage<RequestStore>();

/** The request being answered. Everything that reads or keeps runs inside
 * one (index.ts runs each request in als). */
export function current(): RequestStore {
  const store = als.getStore();
  if (!store) throw new Error("not inside a request");
  return store;
}

export function newStats(): Stats {
  // r2meta: R2 heads and manifest reads, which come before any chunk.
  // open: milliseconds this request spent opening a dataset, 0 when the
  // isolate had it open already.
  return { reads: 0, bytes: 0, hits: 0, misses: 0, r2ms: 0, r2reads: 0, r2meta: 0, r2metaMs: 0, open: 0, answer: null, start: Date.now() };
}

/** A promise `remember` keeps, and the request that made it. */
export interface Remembered<T> {
  promise: Promise<T>;
  owner: RequestStore | null;
  settled: boolean;
  at: number;
}

/**
 * `make()`'s promise, kept in `map` under `key` so that later requests in
 * the isolate share what it settles to.
 *
 * Only a settled promise is shared between requests. One still pending
 * belongs to the request that made it: the Workers runtime settles a promise
 * only in the request that created it, and drops it when that request ends
 * first, which a client that gives up on a request makes it do (the page
 * aborts a request at every keystroke). Awaited from another request, such
 * a promise fails with "This promise was created by a request that has since
 * ended". So a request that finds another's pending promise makes its own,
 * and that one is kept instead.
 */
export function remember<K, T>(map: Map<K, Remembered<T>>, key: K, make: () => Promise<T>): Promise<T> {
  const owner = als.getStore() ?? null;
  const known = map.get(key);
  if (known && (known.settled || known.owner === owner)) return known.promise;
  const entry: Remembered<T> = { promise: make(), owner, settled: false, at: Date.now() };
  map.set(key, entry);
  entry.promise.then(
    () => (entry.settled = true),
    // A failure is not remembered, so the next request tries again.
    () => map.get(key) === entry && map.delete(key)
  );
  return entry.promise;
}

// key -> remember's entry for a head, dropped HEAD_TTL_S after it was made.
const heads = new Map<string, Remembered<FileMeta>>();
// cache key -> { promise: Promise<bytes>, owner } for chunks being fetched,
// held until their cache write lands, so that reads of one request landing in one chunk
// (neighbouring payload blocks, a warm batch) cost one R2 read rather than
// one each. Never shared with another request, for the reason `remember`
// gives: a pending fetch belongs to the request that started it.
const inflight = new Map<string, { promise: Promise<Uint8Array>; owner: RequestStore }>();

/** Drops the heads this isolate holds (dataset.ts forgetIsolate). For tests. */
export function forgetHeads() {
  heads.clear();
}

class NotFound extends Error {}

/** Keeps a cache write alive past the response: in `pending` for a warm run,
 * which waits for its writes, else with waitUntil. */
export function keep(put: Promise<unknown>): void {
  const store = current();
  if (store.pending) store.pending.push(put);
  else store.ctx.waitUntil(put);
}

/**
 * An object's size and ETag: from isolate memory, else from the edge cache,
 * else from R2, and then kept in both.
 *
 * An R2 head costs 50 to 170 ms from Tokyo, a cache lookup 3 to 5. A new
 * isolate opens every file a query reads, and each open needs the ETag for
 * its chunk keys before it can read anything. A file a manifest lists with
 * its content_hash needs none (dataset.ts); /files and file= do. Kept for
 * HEAD_TTL_S, in the isolate and at the edge, since a file can be rewritten.
 */
export function head(env: BucketEnv, key: string): Promise<FileMeta | null> {
  const known = heads.get(key);
  if (known && Date.now() - known.at > HEAD_TTL_S * 1000) heads.delete(key);
  return remember(heads, key, async () => {
    const stats = als.getStore()?.stats;
    const cacheKey = `${HEAD_ORIGIN}${encodeURIComponent(key)}`;
    const cached = await caches.default.match(cacheKey);
    // What this function put there, below.
    if (cached) return cached.json<FileMeta>();
    const t0 = Date.now();
    const obj = await env.reearth_places.head(key);
    if (stats) {
      stats.r2meta += 1;
      stats.r2metaMs += Date.now() - t0;
    }
    if (!obj) throw new NotFound(key);
    const meta: FileMeta = { size: obj.size, etag: obj.etag };
    keep(caches.default.put(cacheKey, Response.json(meta, { headers: { "Cache-Control": `public, max-age=${HEAD_TTL_S}` } })));
    return meta;
  }).catch((e: unknown) => {
    if (e instanceof NotFound) return null;
    throw e;
  });
}

/**
 * Chunks `first` to `last` of the object, for one read of the request.
 *
 * What every read of the request asks for in one turn of the event loop is
 * gathered, by object, and read together (readWanted): a search asks for
 * all of a round's cells at once, as reads of a chunk or three each, and a
 * cold drive across Japan's files asked for 223 chunks in 111 reads. Each
 * chunk is looked for in the edge cache, and the ones missing are read from
 * R2 in runs, one range GET each, so that a Worker's six connections are
 * not a queue of single chunks.
 */
function chunks(env: BucketEnv, key: string, meta: FileMeta, first: number, last: number): Promise<Uint8Array[]> {
  const store = current();
  let wanted = store.wanted;
  if (!wanted) {
    const turn = (wanted = store.wanted = new Map());
    setTimeout(() => {
      store.wanted = undefined;
      for (const w of turn.values()) {
        als.run(store, () => readWanted(store, w)).catch((e: unknown) => {
          for (const c of w.chunks.values()) c.reject(e);
        });
      }
    }, 0);
  }
  const id = `${key}@${meta.etag}`;
  let file = wanted.get(id);
  if (!file) wanted.set(id, (file = { env, key, meta, chunks: new Map() }));
  const { chunks: mine } = file;
  return Promise.all(
    Array.from({ length: last - first + 1 }, (_, n) => {
      const i = first + n;
      const known = mine.get(i);
      if (known) {
        // Another read of this turn wants it too: no read of its own, so it
        // counts with the hits.
        store.stats.hits += 1;
        return known.promise;
      }
      const entry = deferred();
      mine.set(i, entry);
      return entry.promise;
    })
  );
}

/**
 * The chunks a request wants of an object in one turn: each from the edge
 * cache, else from a fetch of this request that has it on the way, else
 * from R2. Chunks missing from both are read in runs, one R2 range GET
 * each, of up to RUN_MAX chunks, across up to GAP chunks nobody wants
 * between two that are wanted: a round's cells lie near one another in the
 * file but seldom side by side (the first round of a cold drive from 東京
 * to 横浜 wanted 9 of drive.mokuji's chunks 424 to 445). The chunks wanted
 * are cut out and cached under their own keys, as if each had been read
 * alone; the ones between are kept for the request (fetchRun). Japan's drive
 * file reads 3 MB after its first 256 KiB as it opens: one GET, not 43 in eight turns of six.
 */
async function readWanted(store: RequestStore, { env, key, meta, chunks: wanted }: Wanted): Promise<void> {
  const { stats } = store;
  const keyOf = (i: number) => `${CHUNK_ORIGIN}${encodeURIComponent(key)}/${meta.etag}/${i}`;
  // A chunk an earlier turn of this request is fetching, or read across, is
  // shared, with no R2 read of its own, and so counts with the hits: looked
  // for before the cache and again after it, when more may be on the way.
  const shared = (i: number) => {
    const spare = store.spare?.get(keyOf(i));
    const known = inflight.get(keyOf(i));
    if (!spare && known?.owner !== store) return false;
    stats.hits += 1;
    if (spare) {
      // Wanted now, so cached, as a chunk read for a read is.
      store.spare!.delete(keyOf(i));
      keep(put(keyOf(i), spare));
      wanted.get(i)!.resolve(spare);
    } else known!.promise.then(wanted.get(i)!.resolve, wanted.get(i)!.reject);
    return true;
  };
  const missing: number[] = [];
  await Promise.all(
    [...wanted.keys()].map(async (i) => {
      if (shared(i)) return;
      const hit = await caches.default.match(keyOf(i));
      if (!hit) return void missing.push(i);
      stats.hits += 1;
      wanted.get(i)!.resolve(new Uint8Array(await hit.arrayBuffer()));
    })
  );
  const runs: number[][] = [];
  for (const i of missing.sort((a, b) => a - b)) {
    if (shared(i)) continue;
    const run = runs[runs.length - 1];
    if (run && i - run[run.length - 1] <= GAP + 1 && i - run[0] < RUN_MAX) run.push(i);
    else runs.push([i]);
  }
  for (const run of runs) {
    stats.misses += run.length;
    const fetching = fetchRun(env, key, meta, run, keyOf, (i) => wanted.has(i));
    for (const i of run) {
      const cacheKey = keyOf(i);
      const entry = { promise: fetching.then((pieces) => pieces.get(i)!.bytes), owner: store };
      inflight.set(cacheKey, entry);
      entry.promise.then(wanted.get(i)!.resolve, wanted.get(i)!.reject);
      // Shared until the cache has it, so that no later turn of this
      // request fetches it again in between.
      const done = () => {
        if (inflight.get(cacheKey) === entry) inflight.delete(cacheKey);
      };
      fetching.then((pieces) => pieces.get(i)!.put).then(done, done);
    }
  }
}

/** Chunks `run[0]` to the last of `run`, in one R2 range GET; of them, the
 * ones in `run` put in the edge cache under their own keys: each one's
 * bytes, and its put. */
async function fetchRun(
  env: BucketEnv,
  key: string,
  meta: FileMeta,
  run: number[],
  keyOf: (i: number) => string,
  /** Chunks this turn asked for, found or fetched otherwise: no spares. */
  had: (i: number) => boolean = () => false
): Promise<Map<number, { bytes: Uint8Array; put: Promise<unknown> }>> {
  const store = current();
  const { stats } = store;
  const offset = run[0] * CHUNK;
  const length = Math.min((run[run.length - 1] + 1) * CHUNK, meta.size) - offset;
  const t0 = Date.now();
  const obj = await env.reearth_places.get(key, { range: { offset, length } });
  if (!obj) throw new Error(`${key} disappeared from the bucket`);
  if (obj.size !== meta.size) throw new Error(`${key} is ${obj.size} bytes, not the ${meta.size} it was opened at`);
  const bytes = new Uint8Array(await obj.arrayBuffer());
  stats.r2ms += Date.now() - t0;
  stats.r2reads += 1;
  if (bytes.length !== length) throw new Error(`${key} gave ${bytes.length} bytes at ${offset}, not the ${length} asked for`);
  // The chunks read across, kept for a later turn of the request (an unpack
  // round asks for the documents next to the last one's), and cached only
  // if one asks for them (readWanted): a cache write each is a subrequest.
  // Not the ones this turn found in the cache, and SPARE_MAX at most.
  const spare = (store.spare ??= new Map());
  for (let i = run[0], n = 0; i < run[run.length - 1]; i++) {
    if (run[n] === i) {
      n++;
      continue;
    }
    if (had(i) || spare.size >= SPARE_MAX) continue;
    // A copy, so that the rest of the GET's bytes are not kept for it.
    spare.set(keyOf(i), bytes.slice(i * CHUNK - offset, (i + 1) * CHUNK - offset));
  }
  return new Map(
    run.map((i) => {
      const at = i * CHUNK - offset;
      // A copy, so that the run's whole buffer is not kept for one chunk.
      const piece = bytes.slice(at, Math.min(at + CHUNK, length));
      const written = put(keyOf(i), piece);
      keep(written);
      return [i, { bytes: piece, put: written }];
    })
  );
}

/** A chunk into the edge cache, for as long as the edge keeps it: its key
 * names one content. */
function put(cacheKey: string, bytes: Uint8Array): Promise<void> {
  return caches.default.put(
    cacheKey,
    new Response(bytes, {
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": IMMUTABLE },
    })
  );
}

/** Bytes [start, end] of the object, inclusive, assembled from cached chunks.
 * Cut at the end of the object, as a server cuts a range: mokuji.js asks for
 * 256 KiB when it opens a file, whatever the file's size. */
export async function readRange(env: BucketEnv, key: string, meta: FileMeta, start: number, end: number): Promise<Uint8Array> {
  end = Math.min(end, meta.size - 1);
  if (start > end) return new Uint8Array(0);
  // The same range twice in one request is read once: an exact lookup and a
  // prefix walk start at the same dictionary block, and exact and prefix
  // hits often share a payload block. A request with `ranges` null keeps
  // none: a route keeps every cell it reads, so the bytes kept would be dead
  // weight, 18 MB on a long drive. What it does read twice (the legs of a
  // route through a point, each reading the cells there) is read from the
  // chunk cache again, and counted again.
  const store = current();
  if (store.ranges === null) return assemble(env, key, meta, start, end);
  const seen = (store.ranges ??= new Map());
  const id = `${key}@${meta.etag}:${start}-${end}`;
  let p = seen.get(id);
  if (!p) {
    p = assemble(env, key, meta, start, end);
    seen.set(id, p);
    p.catch(() => seen.delete(id));
  }
  return p;
}

async function assemble(env: BucketEnv, key: string, meta: FileMeta, start: number, end: number): Promise<Uint8Array> {
  const first = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  const parts = await chunks(env, key, meta, first, last);
  current().stats.reads += 1;
  current().stats.bytes += end - start + 1;

  const out = new Uint8Array(end - start + 1);
  let pos = 0;
  parts.forEach((part, n) => {
    const base = (first + n) * CHUNK;
    const from = Math.max(start - base, 0);
    const to = Math.min(end - base + 1, part.length);
    out.set(part.subarray(from, to), pos);
    pos += to - from;
  });
  return out;
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` → [start, end]; null if unsatisfiable,
 * undefined if not understood (and so ignored, as RFC 9110 lets a server do). */
export function parseRange(header: string, size: number): [start: number, end: number] | null | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  let start, end;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return null;
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return null;
  return [start, end];
}

/** The Server-Timing of an answer: what it read, and `phases` (a route's:
 * route.ts findRoute) before its total. */
export function serverTiming(stats: Stats, phases: string[] = []): string {
  return [
    // `hit` when the whole answer came from the answer cache (index.ts).
    ...(stats.answer ? [`answer;desc="${stats.answer}"`] : []),
    `chunk_hit;desc="${stats.hits}"`,
    `chunk_miss;desc="${stats.misses}"`,
    `reads;desc="${stats.reads}"`,
    `r2;desc="${stats.r2reads}";dur=${stats.r2ms}`,
    `r2_meta;desc="${stats.r2meta}";dur=${stats.r2metaMs}`,
    `open;dur=${stats.open}`,
    ...phases,
    `total;dur=${Date.now() - stats.start}`,
  ].join(", ");
}
