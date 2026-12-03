// Reading objects from R2 through the edge cache.
//
// R2 is read in aligned 64 KiB chunks, and each chunk is kept in the edge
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

/** What a request read and from where: the Server-Timing header
 * (serverTiming) and the demand point (demand.ts) report it. */
export interface Stats {
  reads: number;
  /** The bytes of those reads (a route's cost.bytes). */
  bytes: number;
  hits: number;
  misses: number;
  r2ms: number;
  r2meta: number;
  r2metaMs: number;
  open: number;
  answer: "hit" | "miss" | null;
  start: number;
}

/** A request as it is seen from code shared by every request: its stats, its
 * ctx, the cache writes a warm run waits for, and the ranges it has read. */
export interface RequestStore {
  stats: Stats;
  ctx: ExecutionContext;
  pending?: Promise<unknown>[];
  ranges?: Map<string, Promise<Uint8Array>>;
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
  return { reads: 0, bytes: 0, hits: 0, misses: 0, r2ms: 0, r2meta: 0, r2metaMs: 0, open: 0, answer: null, start: Date.now() };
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
// cache key -> { promise: Promise<bytes>, owner } for chunks being fetched
// right now, so that reads of one request landing in one chunk at once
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

async function chunk(env: BucketEnv, key: string, meta: FileMeta, i: number): Promise<Uint8Array> {
  const { stats } = current();
  const cacheKey = `${CHUNK_ORIGIN}${encodeURIComponent(key)}/${meta.etag}/${i}`;
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) {
    stats.hits += 1;
    return new Uint8Array(await cached.arrayBuffer());
  }

  const store = current();
  const known = inflight.get(cacheKey);
  const shared = known?.owner === store ? known.promise : null;
  if (shared) {
    // Another read of this request is fetching it: no R2 read of its own,
    // so it counts with the hits.
    stats.hits += 1;
    return shared;
  }

  stats.misses += 1;
  const fetching = (async () => {
    const offset = i * CHUNK;
    const length = Math.min(CHUNK, meta.size - offset);
    const t0 = Date.now();
    const obj = await env.reearth_places.get(key, { range: { offset, length } });
    if (!obj) throw new Error(`${key} disappeared from the bucket`);
    if (obj.size !== meta.size) throw new Error(`${key} is ${obj.size} bytes, not the ${meta.size} it was opened at`);
    const bytes = new Uint8Array(await obj.arrayBuffer());
    stats.r2ms += Date.now() - t0;

    const put = cache.put(
      cacheKey,
      new Response(bytes, {
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": IMMUTABLE },
      })
    );
    keep(put);
    return bytes;
  })();
  const entry = { promise: fetching, owner: store };
  inflight.set(cacheKey, entry);
  try {
    return await fetching;
  } finally {
    if (inflight.get(cacheKey) === entry) inflight.delete(cacheKey);
  }
}

/** Bytes [start, end] of the object, inclusive, assembled from cached chunks.
 * Cut at the end of the object, as a server cuts a range: mokuji.js asks for
 * 256 KiB when it opens a file, whatever the file's size. */
export async function readRange(env: BucketEnv, key: string, meta: FileMeta, start: number, end: number): Promise<Uint8Array> {
  end = Math.min(end, meta.size - 1);
  if (start > end) return new Uint8Array(0);
  // The same range twice in one request is read once: an exact lookup and a
  // prefix walk start at the same dictionary block, and exact and prefix
  // hits often share a payload block.
  const store = current();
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
  const parts = await Promise.all(
    Array.from({ length: last - first + 1 }, (_, n) => chunk(env, key, meta, first + n))
  );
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

export function serverTiming(stats: Stats): string {
  return [
    // `hit` when the whole answer came from the answer cache (index.ts).
    ...(stats.answer ? [`answer;desc="${stats.answer}"`] : []),
    `chunk_hit;desc="${stats.hits}"`,
    `chunk_miss;desc="${stats.misses}"`,
    `reads;desc="${stats.reads}"`,
    `r2;dur=${stats.r2ms}`,
    `r2_meta;desc="${stats.r2meta}";dur=${stats.r2metaMs}`,
    `open;dur=${stats.open}`,
    `total;dur=${Date.now() - stats.start}`,
  ].join(", ");
}
