// What a query runs against: the collection a manifest in R2 describes
// (MANIFEST.md), cut to the countries asked about, or a single file named by
// key for measurement.
//
// A file the manifest lists is known by its content_hash, which keys its
// chunks and its place in isolate memory, so it is opened once per isolate
// and its resident set read once; a file rewritten under its key is another
// hash in the next manifest, and nothing read under the old one is used for
// it. The manifest is the one object re-checked, every MANIFEST_TTL_MS.
//
// Opening is what a new isolate pays for, and the edge runs many isolates
// per data center, so most first requests land in one that has nothing open:
// every file a dataset reads (segments, code files, the planet) is opened at
// once, their sizes and hashes from the manifest, which comes from the edge
// cache.

import { MokujiCollection, MokujiIndex } from "mokuji";
import type { OpenOptions } from "mokuji";
import { current, forgetHeads, head, keep, readRange, remember } from "./read.ts";
import type { BucketEnv, FileMeta, Remembered } from "./read.ts";
import { segmentsByCountry, soloFrom } from "@reearth/whereabouts/internal/complete";
import type { CodeFile, Dataset, ListedFile, NearEntry, NearFile, SoloFile } from "@reearth/whereabouts/internal/complete";
import { checkFormat, credits, nearFile as nearFileOf, poiCredits } from "@reearth/whereabouts/internal/open";
import type { WhereaboutsManifest } from "@reearth/whereabouts/internal/open";

export { credits, poiCredits };

/** A JSON object, as far as its fields can be read. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** What an error says: its message, else itself. */
export function messageOf(e: unknown): string {
  return String((isRecord(e) ? e.message : undefined) ?? e);
}

// Keys under PRIVATE_PREFIX are the build's own (the mokuji binary the POI
// update runs), in the bucket for CI to read with its keys and not published:
// the Worker is the bucket's only public door.
const PRIVATE_PREFIX = "_private/";

/** Whether the public API may open a key: not empty and not the build's own. */
export function isPublicKey(key: string): boolean {
  return key !== "" && !key.startsWith(PRIVATE_PREFIX);
}

/** A manifest as the bucket holds it, checked as far as it lists segments;
 * the rest is as the pipeline writes it. */
export function isManifest(value: unknown): value is WhereaboutsManifest {
  return isRecord(value) && Array.isArray(value.segments);
}

/** A file opened beside the segments (openSolo): where it is, and what its
 * chunks are read under. */
export type OpenedSolo = SoloFile & { key: string; meta: FileMeta };

/** What a query runs against here: a dataset as complete() reads it, with
 * the name and version an answer reports, and each segment's key and meta
 * (warm.ts reads them). */
export interface ServedDataset extends Dataset {
  name: string;
  version: string;
  keys: string[];
  metas: FileMeta[];
  planet?: OpenedSolo | null;
}

/** A collection a manifest describes (manifestDataset). */
export interface ManifestDataset extends ServedDataset {
  codes: Record<string, CodeFile>;
  planet: OpenedSolo | null;
  country: ((code: string) => Promise<OpenedSolo | null>) | null;
  near: ((code: string) => Promise<(OpenedSolo & NearFile) | null>) | null;
  nearListed: Record<string, NearEntry> | null;
  stationsSource: string | null;
}

/** A manifest as this isolate holds it (loadManifest). */
export interface ManifestEntry<M = WhereaboutsManifest> {
  etag: string;
  manifest: M;
  checked: number;
  refreshing?: boolean;
}

/** A near file as complete() reads it (@reearth/whereabouts/internal/open nearFile), its
 * metadata's faults an error of the dataset's. */
export function nearFile<F extends SoloFile>(file: F, country: string): F & NearFile {
  try {
    return nearFileOf(file, country);
  } catch (e) {
    throw new DatasetError(503, messageOf(e));
  }
}

export { complete, displayName, parsePlace, POI_COLUMNS } from "@reearth/whereabouts/internal/complete";

const MANIFEST_TTL_MS = 60_000;

// `${key}@${etag}` -> Promise<MokujiIndex>
const indexes = new Map<string, Remembered<MokujiIndex>>();
// manifest key -> { etag, manifest, checked, refreshing }; a key is read
// with one check (loadManifest), so its entry holds what that check gives.
const manifests = new Map<string, ManifestEntry<unknown>>();
// manifest key -> Promise<entry>, while an isolate that has none fetches it
const firstLoads = new Map<string, Remembered<ManifestEntry<unknown>>>();
// `${manifest key}@${etag}|${segment paths}` -> Promise<dataset>
const datasets = new Map<string, Remembered<ManifestDataset>>();

/** Drops everything this isolate holds, as a new isolate starts. For tests. */
export function forgetIsolate(): void {
  for (const m of [indexes, manifests, firstLoads, datasets]) m.clear();
  forgetHeads();
}

export class DatasetError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A file and the `meta` its chunks are read under: the manifest entry's
 * length and content_hash when it has them, so no head is needed and the
 * chunks are the content's, else the object's size and ETag from a head (a
 * file= measurement, an older manifest). */
async function openIndex(
  env: BucketEnv,
  key: string,
  entry: { content_hash?: unknown; length?: unknown } | null = null,
  options: OpenOptions = {},
): Promise<{ index: MokujiIndex; meta: FileMeta } | null> {
  const hash = entry?.content_hash;
  const length = entry?.length;
  const listed = typeof hash === "string" && typeof length === "number" && Number.isInteger(length);
  const meta = listed ? { size: length, etag: hash } : await head(env, key);
  if (!meta) return null;
  const index = await remember(indexes, `${key}@${meta.etag}`, () =>
    MokujiIndex.open({
      read: (offset, length) => readRange(env, key, meta, offset, offset + length - 1),
      size: meta.size,
    }, options)
  );
  return { index, meta };
}

/**
 * The manifest. An isolate that has it answers with it, and re-checks it with
 * R2 at most every MANIFEST_TTL_MS, after the response (a conditional GET in
 * waitUntil), so no request waits for the check. An isolate that has none
 * takes it from the edge cache, where it is kept for MANIFEST_TTL_MS, and
 * reads R2 only when that has none either. A rewritten manifest is therefore
 * served within twice MANIFEST_TTL_MS, and one request later than that.
 *
 * `check` says whether the JSON is a manifest of the kind asked for, and
 * throws a DatasetError if not: by default a mokuji collection's
 * (MANIFEST.md), as the collections are; the routing files' are their own
 * (src/route.ts). An isolate holding a key's manifest does not check it
 * again: a key is read with one check.
 */
export async function loadManifest<M = WhereaboutsManifest>(
  env: BucketEnv,
  key: string,
  check: (value: unknown, key: string) => M = collectionManifest as (value: unknown, key: string) => M,
): Promise<ManifestEntry<M>> {
  const known = manifests.get(key) as ManifestEntry<M> | undefined;
  if (known) {
    if (Date.now() - known.checked >= MANIFEST_TTL_MS && !known.refreshing) {
      known.refreshing = true;
      keep(
        fetchManifest(env, key, known, check)
          .catch((e) => console.error("manifest re-check failed", e))
          .finally(() => {
            known.refreshing = false;
          })
      );
    }
    return known;
  }
  const loaded = remember(firstLoads, key, async (): Promise<ManifestEntry<unknown>> => {
    const cached = await caches.default.match(manifestCacheKey(key));
    if (cached) {
      // What fetchManifest put there: a manifest it checked, and its ETag.
      // Checked again, as the key may have been put there under another check.
      const entry: ManifestEntry<M> = { etag: cached.headers.get("X-Etag") ?? "", manifest: check(await cached.json(), key), checked: Date.now() };
      manifests.set(key, entry);
      return entry;
    }
    return fetchManifest(env, key, null, check);
  }).finally(() => firstLoads.delete(key));
  return loaded as Promise<ManifestEntry<M>>;
}

const manifestCacheKey = (key: string) => `https://whereabouts.reearth.land/__manifest/${encodeURIComponent(key)}`;

/** A mokuji collection's manifest (MANIFEST.md), of a version this reader
 * implements, listing its segments; loadManifest's default check. */
function collectionManifest(manifest: unknown, key: string): WhereaboutsManifest {
  const version = isRecord(manifest) ? manifest.mokuji_manifest : undefined;
  if (String(version ?? "").split(".")[0] !== "0") {
    throw new DatasetError(503, `manifest version ${version} is not one this reader implements`);
  }
  if (!isManifest(manifest)) throw new DatasetError(503, `manifest ${key} lists no segments`);
  try {
    checkFormat(manifest);
  } catch (e) {
    throw new DatasetError(503, `manifest ${key}: ${(e as Error).message}`);
  }
  return manifest;
}

/** The manifest from R2, conditionally on its ETag when one is `known`, kept
 * in isolate memory and in the edge cache when it is new. */
async function fetchManifest<M>(
  env: BucketEnv,
  key: string,
  known: ManifestEntry<M> | null,
  check: (value: unknown, key: string) => M,
): Promise<ManifestEntry<M>> {
  const stats = current().stats;
  const t0 = Date.now();
  const obj = await env.reearth_places.get(key, known ? { onlyIf: { etagDoesNotMatch: known.etag } } : undefined);
  stats.r2meta += 1;
  stats.r2metaMs += Date.now() - t0;
  if (!obj) throw new DatasetError(503, `manifest ${key} is not in the bucket`);
  // Only a conditional GET, with an ETag `known`, answers without a body.
  if (!("body" in obj)) {
    if (!known) throw new DatasetError(503, `manifest ${key} came without its body`);
    known.checked = Date.now();
    return known;
  }
  const text = await obj.text();
  const manifest = check(JSON.parse(text), key);
  const entry: ManifestEntry<M> = { etag: obj.etag, manifest, checked: Date.now() };
  manifests.set(key, entry);
  keep(
    caches.default.put(
      manifestCacheKey(key),
      new Response(text, {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${MANIFEST_TTL_MS / 1000}`, "X-Etag": obj.etag },
      })
    )
  );
  return entry;
}

/** A segment path resolved against the manifest's own key (MANIFEST.md §2),
 * refusing anything that would leave the bucket. */
export function resolveKey(manifestKey: string, path: string): string {
  const base = new URL(`https://bucket.invalid/${manifestKey}`);
  const url = new URL(path, base);
  if (url.origin !== base.origin) throw new DatasetError(503, `segment ${path} is outside the bucket`);
  return decodeURIComponent(url.pathname.slice(1));
}

/**
 * The collection within `countries` (MANIFEST.md §7): segments whose region
 * includes one of them, and those with no region. `null` means all of them.
 *
 * MokujiCollection.open would open every segment afresh for each distinct
 * filter; building the collection from shared segments keeps one copy of
 * each resident set per isolate, and repeats the checks open would make.
 */
export async function manifestDataset(env: Env, key: string, countries: string[] | null): Promise<ManifestDataset> {
  const { etag, manifest } = await loadManifest(env, key);
  const segments = manifest.segments.filter(
    (s) => !countries || !s.region || s.region.countries.some((c) => countries.includes(c))
  );
  const id = `${key}@${etag}|${segments.map((s) => s.path).join(",")}`;
  return remember(datasets, id, async () => {
    const t0 = Date.now();
    const tokenizerOf = (index: MokujiIndex) => JSON.stringify(metaField(index, "tokenizer"));
    // Beside the segments, not after them: each is a head and a resident read.
    const codes = openCodes(env, key, manifest);
    const planetFile = countries || !manifest.places_planet ? null : openSolo(env, key, manifest.places_planet);
    // Awaited below unless a segment fails first, which is the error reported.
    for (const p of [codes, planetFile]) p?.catch(() => {});
    const found = await Promise.all(
      segments.map(async (s) => {
        const segKey = resolveKey(key, s.path);
        const found = await openIndex(env, segKey, s);
        if (!found) throw new DatasetError(503, `segment ${segKey} is not in the bucket`);
        if (found.meta.size !== s.length) {
          throw new DatasetError(503, `${segKey} is ${found.meta.size} bytes, not the ${s.length} the manifest says`);
        }
        const deletes = s.deletes ?? [];
        if (deletes.some((d, i) => d >= found.index.numDocs || (i > 0 && d <= deletes[i - 1]))) {
          throw new DatasetError(503, `${segKey} has deletes that are out of order or out of range`);
        }
        return found;
      })
    );
    const metas = found.map((f) => f.meta);
    const opened = found.map((f) => f.index);
    const tokenizer = opened[0] ? tokenizerOf(opened[0]) : undefined;
    opened.forEach((index, i) => {
      if (tokenizerOf(index) !== tokenizer) {
        throw new DatasetError(503, `${segments[i].path} was tokenized differently from the first segment`);
      }
    });
    // Only a query about no place reads the planet, and only it opens it.
    const planet = planetFile ? await planetFile : null;
    if (planet && tokenizerOf(planet.collection.segments[0]) !== tokenizer) {
      throw new DatasetError(503, `${planet.path} was tokenized differently from the segments`);
    }
    const dataset: ManifestDataset = {
      name: key,
      version: String(manifest.generation),
      codes: await codes,
      planet,
      // A country file is opened when a query first prefers that country.
      country: manifest.places_countries ? countryFiles(env, key, manifest.places_countries, tokenizer) : null,
      // A POI near file is opened when a query first asks near a point.
      near: manifest.pois_near ? nearFiles(env, key, manifest.pois_near, tokenizer) : null,
      // Their manifest entries, whose `cover` says where a near file has
      // nothing, so that it is not read there (packages/whereabouts/src/complete.ts, nearCovers).
      nearListed: manifest.pois_near ?? null,
      // The source whose records are a country's stations (pipeline/pois.py
      // "stations", from pois-v6), which POI answers spread out.
      stationsSource: typeof manifest.pois_stations === "string" ? manifest.pois_stations : null,
      segmentFor: segmentsByCountry(manifest.segments),
      segments: segments.map((s) => s.path),
      keys: segments.map((s) => resolveKey(key, s.path)),
      // What each segment's chunks are read under (openIndex), for warm.ts.
      metas,
      // Shards are ranked against each other; a base and its deltas keep
      // collection order (MANIFEST.md §3.3).
      sharded: segments.some((s) => s.region),
      collection: MokujiCollection.of(opened, { ...manifest, segments }),
    };
    current().stats.open += Date.now() - t0;
    return dataset;
  });
}

/** The code files the manifest lists under places_codes (pipeline/build.py),
 * checked as segments are, but kept out of the collection: they are looked up
 * by exact code, never completed. */
async function openCodes(env: Env, manifestKey: string, manifest: WhereaboutsManifest): Promise<Record<string, CodeFile>> {
  const listed = Object.entries(manifest.places_codes ?? {});
  const opened = await Promise.all(
    listed.map(async ([scheme, c]) => {
      const key = resolveKey(manifestKey, c.path);
      const found = await openIndex(env, key, c);
      if (!found) throw new DatasetError(503, `code file ${key} is not in the bucket`);
      if (found.meta.size !== c.length) {
        throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${c.length} the manifest says`);
      }
      return [scheme, { index: found.index, path: c.path }] as const;
    })
  );
  return Object.fromEntries(opened);
}

/** A file the manifest lists apart from its segments (pipeline/build.py):
 * the planet under places_planet, a country file under places_countries.
 * Checked as a segment is, but kept out of the collection: its documents are
 * the shards' again, and a collection is every segment's. */
async function openSolo(
  env: Env,
  manifestKey: string,
  entry: ListedFile,
  tokenizer: string | null | undefined = null,
): Promise<OpenedSolo> {
  const key = resolveKey(manifestKey, entry.path);
  const found = await openIndex(env, key, entry);
  if (!found) throw new DatasetError(503, `${key} is not in the bucket`);
  if (found.meta.size !== entry.length) {
    throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${entry.length} the manifest says`);
  }
  if (tokenizer !== null && JSON.stringify(metaField(found.index, "tokenizer")) !== tokenizer) {
    throw new DatasetError(503, `${entry.path} was tokenized differently from the segments`);
  }
  return { ...soloFrom(entry, found.index), key, meta: found.meta };
}

/** A file a manifest lists beside its segments, by its entry ({ path,
 * length }), as a MokujiIndex: checked as a segment is, and opened once per
 * isolate, with `options` the first time. */
export async function openListed(env: BucketEnv, manifestKey: string, entry: ListedFile, options: OpenOptions = {}): Promise<MokujiIndex> {
  const key = resolveKey(manifestKey, entry.path);
  const found = await openIndex(env, key, entry, options);
  if (!found) throw new DatasetError(503, `${key} is not in the bucket`);
  if (found.meta.size !== entry.length) {
    throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${entry.length} the manifest says`);
  }
  return found.index;
}

/** `country(code)`: the country file for an ISO code, opened once, or null
 * when the manifest lists none for it. */
function countryFiles(
  env: Env,
  manifestKey: string,
  listed: Record<string, ListedFile>,
  tokenizer: string | undefined,
): (code: string) => Promise<OpenedSolo | null> {
  const opened = new Map<string, Remembered<OpenedSolo>>();
  return (code) => {
    const entry = Object.hasOwn(listed, code) ? listed[code] : null;
    return entry ? remember(opened, code, () => openSolo(env, manifestKey, entry, tokenizer)) : Promise.resolve(null);
  };
}

/** `near(code)`: a country's POI near file (pipeline/pois.py, "near"),
 * opened once, or null when the manifest lists none for it. */
function nearFiles(
  env: Env,
  manifestKey: string,
  listed: Record<string, NearEntry>,
  tokenizer: string | undefined,
): (code: string) => Promise<(OpenedSolo & NearFile) | null> {
  const opened = new Map<string, Remembered<OpenedSolo & NearFile>>();
  return (code) => {
    const entry = Object.hasOwn(listed, code) ? listed[code] : null;
    return entry ? remember(opened, code, () => openSolo(env, manifestKey, entry, tokenizer).then((f) => nearFile(f, code))) : Promise.resolve(null);
  };
}

/** One file as a collection of one, so both paths answer the same way. */
export async function fileDataset(env: Env, key: string): Promise<ServedDataset | null> {
  const found = await openIndex(env, key);
  if (!found) return null;
  return {
    name: `file:${key}`,
    version: found.meta.etag,
    segments: [key],
    keys: [key],
    metas: [found.meta],
    sharded: false,
    segmentFor: new Map(),
    collection: MokujiCollection.of([found.index]),
  };
}

/** A field of a file's metadata (SPEC.md §6), when its metadata is a map. */
function metaField(index: MokujiIndex, name: string): unknown {
  const meta = index.meta;
  return isRecord(meta) && !Array.isArray(meta) && !(meta instanceof Uint8Array) ? meta[name] : undefined;
}
