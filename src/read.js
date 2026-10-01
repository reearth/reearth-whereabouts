// Reading immutable objects from R2 through the edge cache.
//
// R2 is read in aligned 64 KiB chunks, and each chunk is kept in the edge
// cache. Objects are immutable (a new build gets a new key), so a chunk never
// goes stale and can be cached for as long as the edge keeps it.

import { AsyncLocalStorage } from "node:async_hooks";

export const CHUNK = 64 * 1024;
export const IMMUTABLE = "public, max-age=31536000, immutable";
const CHUNK_ORIGIN = "https://places.reearth.land/__chunk/";

// Per-request stats and ctx, reachable from a MokujiIndex that is shared by
// every request in the isolate. `pending`, when set, collects cache writes so
// that a warm run can wait for them instead of leaving them to waitUntil.
export const als = new AsyncLocalStorage();

export function newStats() {
  return { reads: 0, hits: 0, misses: 0, r2ms: 0, start: Date.now() };
}

export function remember(map, key, make) {
  let p = map.get(key);
  if (!p) {
    p = make();
    map.set(key, p);
    // A failure is not remembered, so the next request tries again.
    p.catch(() => map.delete(key));
  }
  return p;
}

// key -> Promise<{ size, etag }>. Safe to keep forever: objects are immutable.
const heads = new Map();
// cache key -> Promise<bytes> for chunks being fetched right now, so that
// reads landing in one chunk at once (neighbouring payload blocks, a warm
// batch) cost one R2 read rather than one each.
const inflight = new Map();

class NotFound extends Error {}

export function head(env, key) {
  return remember(heads, key, async () => {
    const obj = await env.reearth_places.head(key);
    if (!obj) throw new NotFound(key);
    return { size: obj.size, etag: obj.etag };
  }).catch((e) => {
    if (e instanceof NotFound) return null;
    throw e;
  });
}

async function chunk(env, key, meta, i) {
  const store = als.getStore();
  const { stats } = store;
  const cacheKey = `${CHUNK_ORIGIN}${encodeURIComponent(key)}/${meta.etag}/${i}`;
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) {
    stats.hits += 1;
    return new Uint8Array(await cached.arrayBuffer());
  }

  const shared = inflight.get(cacheKey);
  if (shared) {
    // Someone else's R2 read: no read of our own, so it counts with the hits.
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
    const bytes = new Uint8Array(await obj.arrayBuffer());
    stats.r2ms += Date.now() - t0;

    const put = cache.put(
      cacheKey,
      new Response(bytes, {
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": IMMUTABLE },
      })
    );
    if (store.pending) store.pending.push(put);
    else store.ctx.waitUntil(put);
    return bytes;
  })();
  inflight.set(cacheKey, fetching);
  try {
    return await fetching;
  } finally {
    inflight.delete(cacheKey);
  }
}

/** Bytes [start, end] of the object, inclusive, assembled from cached chunks.
 * Cut at the end of the object, as a server cuts a range: mokuji.js asks for
 * 256 KiB when it opens a file, whatever the file's size. */
export async function readRange(env, key, meta, start, end) {
  end = Math.min(end, meta.size - 1);
  if (start > end) return new Uint8Array(0);
  // The same range twice in one request is read once: an exact lookup and a
  // prefix walk start at the same dictionary block, and exact and prefix
  // hits often share a payload block.
  const store = als.getStore();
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

async function assemble(env, key, meta, start, end) {
  const first = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  const parts = await Promise.all(
    Array.from({ length: last - first + 1 }, (_, n) => chunk(env, key, meta, first + n))
  );
  als.getStore().stats.reads += 1;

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
export function parseRange(header, size) {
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

export function serverTiming(stats) {
  return [
    `chunk_hit;desc="${stats.hits}"`,
    `chunk_miss;desc="${stats.misses}"`,
    `reads;desc="${stats.reads}"`,
    `r2;dur=${stats.r2ms}`,
    `total;dur=${Date.now() - stats.start}`,
  ].join(", ");
}
