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

import { MokujiCollection, MokujiIndex } from "./vendor/mokuji/index.js";
import { als, forgetHeads, head, keep, readRange, remember } from "./read.js";
import { segmentsByCountry, soloFrom } from "./complete.js";

export { complete, displayName, parsePlace, POI_COLUMNS } from "./complete.js";

const MANIFEST_TTL_MS = 60_000;

// `${key}@${etag}` -> Promise<MokujiIndex>
const indexes = new Map();
// manifest key -> { etag, manifest, checked, refreshing }
const manifests = new Map();
// manifest key -> Promise<entry>, while an isolate that has none fetches it
const firstLoads = new Map();
// `${manifest key}@${etag}|${segment paths}` -> Promise<dataset>
const datasets = new Map();

/** Drops everything this isolate holds, as a new isolate starts. For tests. */
export function forgetIsolate() {
  for (const m of [indexes, manifests, firstLoads, datasets]) m.clear();
  forgetHeads();
}

export class DatasetError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A file and the `meta` its chunks are read under: the manifest entry's
 * length and content_hash when it has them, so no head is needed and the
 * chunks are the content's, else the object's size and ETag from a head (a
 * file= measurement, an older manifest). */
async function openIndex(env, key, entry = null) {
  const listed = entry && typeof entry.content_hash === "string" && Number.isInteger(entry.length);
  const meta = listed ? { size: entry.length, etag: entry.content_hash } : await head(env, key);
  if (!meta) return null;
  const index = await remember(indexes, `${key}@${meta.etag}`, () =>
    MokujiIndex.open({
      read: (offset, length) => readRange(env, key, meta, offset, offset + length - 1),
    })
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
 */
export async function loadManifest(env, key) {
  const known = manifests.get(key);
  if (known) {
    if (Date.now() - known.checked >= MANIFEST_TTL_MS && !known.refreshing) {
      known.refreshing = true;
      keep(
        fetchManifest(env, key, known)
          .catch((e) => console.error("manifest re-check failed", e))
          .finally(() => (known.refreshing = false))
      );
    }
    return known;
  }
  return remember(firstLoads, key, async () => {
    const cached = await caches.default.match(manifestCacheKey(key));
    if (cached) {
      const entry = { etag: cached.headers.get("X-Etag"), manifest: await cached.json(), checked: Date.now() };
      manifests.set(key, entry);
      return entry;
    }
    return fetchManifest(env, key, null);
  }).finally(() => firstLoads.delete(key));
}

const manifestCacheKey = (key) => `https://places.reearth.land/__manifest/${encodeURIComponent(key)}`;

/** The manifest from R2, conditionally on its ETag when one is `known`, kept
 * in isolate memory and in the edge cache when it is new. */
async function fetchManifest(env, key, known) {
  const stats = als.getStore().stats;
  const t0 = Date.now();
  const obj = await env.reearth_places.get(key, known ? { onlyIf: { etagDoesNotMatch: known.etag } } : undefined);
  stats.r2meta += 1;
  stats.r2metaMs += Date.now() - t0;
  if (!obj) throw new DatasetError(503, `manifest ${key} is not in the bucket`);
  if (known && !("body" in obj)) {
    known.checked = Date.now();
    return known;
  }
  const text = await obj.text();
  const manifest = JSON.parse(text);
  if (String(manifest.mokuji_manifest ?? "").split(".")[0] !== "0") {
    throw new DatasetError(503, `manifest version ${manifest.mokuji_manifest} is not one this reader implements`);
  }
  const entry = { etag: obj.etag, manifest, checked: Date.now() };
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
export function resolveKey(manifestKey, path) {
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
export async function manifestDataset(env, key, countries) {
  const { etag, manifest } = await loadManifest(env, key);
  const segments = manifest.segments.filter(
    (s) => !countries || !s.region || s.region.countries.some((c) => countries.includes(c))
  );
  const id = `${key}@${etag}|${segments.map((s) => s.path).join(",")}`;
  return remember(datasets, id, async () => {
    const t0 = Date.now();
    let metas;
    const tokenizerOf = (index) => JSON.stringify(index.meta?.tokenizer);
    // Beside the segments, not after them: each is a head and a resident read.
    const codes = openCodes(env, key, manifest);
    const planetFile = countries || !manifest.places_planet ? null : openSolo(env, key, manifest.places_planet);
    // Awaited below unless a segment fails first, which is the error reported.
    for (const p of [codes, planetFile]) p?.catch(() => {});
    const opened = await Promise.all(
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
    ).then((found) => {
      metas = found.map((f) => f.meta);
      return found.map((f) => f.index);
    });
    const tokenizer = opened[0] ? tokenizerOf(opened[0]) : undefined;
    opened.forEach((index, i) => {
      if (tokenizerOf(index) !== tokenizer) {
        throw new DatasetError(503, `${segments[i].path} was tokenized differently from the first segment`);
      }
    });
    // Only a query about no place reads the planet, and only it opens it.
    const planet = planetFile ? await planetFile : null;
    if (planet && tokenizerOf(planet.collection.segments[0]) !== tokenizer) {
      throw new DatasetError(503, `${manifest.places_planet.path} was tokenized differently from the segments`);
    }
    const dataset = {
      name: key,
      version: String(manifest.generation),
      codes: await codes,
      planet,
      // A country file is opened when a query first prefers that country.
      country: manifest.places_countries ? countryFiles(env, key, manifest.places_countries, tokenizer) : null,
      // A POI near file is opened when a query first asks near a point.
      near: manifest.pois_near ? nearFiles(env, key, manifest.pois_near, tokenizer) : null,
      // Their manifest entries, whose `cover` says where a near file has
      // nothing, so that it is not read there (complete.js, nearCovers).
      nearListed: manifest.pois_near ?? null,
      // The source whose records are a country's stations (pipeline/pois.py
      // "stations", from pois-v6), which POI answers spread out.
      stationsSource: typeof manifest.pois_stations === "string" ? manifest.pois_stations : null,
      segmentFor: segmentsByCountry(manifest.segments),
      segments: segments.map((s) => s.path),
      keys: segments.map((s) => resolveKey(key, s.path)),
      // What each segment's chunks are read under (openIndex), for warm.js.
      metas,
      // Shards are ranked against each other; a base and its deltas keep
      // collection order (MANIFEST.md §3.3).
      sharded: segments.some((s) => s.region),
      collection: new MokujiCollection({ ...manifest, segments }, opened),
    };
    als.getStore().stats.open += Date.now() - t0;
    return dataset;
  });
}

/** The code files the manifest lists under places_codes (pipeline/build.py),
 * checked as segments are, but kept out of the collection: they are looked up
 * by exact code, never completed. */
async function openCodes(env, manifestKey, manifest) {
  const listed = Object.entries(manifest.places_codes ?? {});
  const opened = await Promise.all(
    listed.map(async ([scheme, c]) => {
      const key = resolveKey(manifestKey, c.path);
      const found = await openIndex(env, key, c);
      if (!found) throw new DatasetError(503, `code file ${key} is not in the bucket`);
      if (found.meta.size !== c.length) {
        throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${c.length} the manifest says`);
      }
      return [scheme, { index: found.index, path: c.path }];
    })
  );
  return Object.fromEntries(opened);
}

/** A file the manifest lists apart from its segments (pipeline/build.py):
 * the planet under places_planet, a country file under places_countries.
 * Checked as a segment is, but kept out of the collection: its documents are
 * the shards' again, and a collection is every segment's. */
async function openSolo(env, manifestKey, entry, tokenizer = null) {
  const key = resolveKey(manifestKey, entry.path);
  const found = await openIndex(env, key, entry);
  if (!found) throw new DatasetError(503, `${key} is not in the bucket`);
  if (found.meta.size !== entry.length) {
    throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${entry.length} the manifest says`);
  }
  if (tokenizer !== null && JSON.stringify(found.index.meta?.tokenizer) !== tokenizer) {
    throw new DatasetError(503, `${entry.path} was tokenized differently from the segments`);
  }
  return { ...soloFrom(entry, found.index), key, meta: found.meta };
}

/** A file a manifest lists beside its segments, by its entry ({ path,
 * length }), as a MokujiIndex: checked as a segment is, and opened once per
 * isolate. */
export async function openListed(env, manifestKey, entry) {
  const key = resolveKey(manifestKey, entry.path);
  const found = await openIndex(env, key, entry);
  if (!found) throw new DatasetError(503, `${key} is not in the bucket`);
  if (found.meta.size !== entry.length) {
    throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${entry.length} the manifest says`);
  }
  return found.index;
}

/** `country(code)`: the country file for an ISO code, opened once, or null
 * when the manifest lists none for it. */
function countryFiles(env, manifestKey, listed, tokenizer) {
  const opened = new Map();
  return (code) => {
    const entry = Object.hasOwn(listed, code) ? listed[code] : null;
    return entry ? remember(opened, code, () => openSolo(env, manifestKey, entry, tokenizer)) : Promise.resolve(null);
  };
}

/** `near(code)`: a country's POI near file (pipeline/pois.py, "near"),
 * opened once, or null when the manifest lists none for it. */
function nearFiles(env, manifestKey, listed, tokenizer) {
  const opened = new Map();
  return (code) => {
    const entry = Object.hasOwn(listed, code) ? listed[code] : null;
    return entry ? remember(opened, code, () => openSolo(env, manifestKey, entry, tokenizer).then((f) => nearFile(f, code))) : Promise.resolve(null);
  };
}

/** A near file as complete() reads it: the precisions its terms are keyed
 * at and the separator between cell and name, from its own metadata, as the
 * reverse-geocoding demo of mokuji records its precisions. */
export function nearFile(file, country) {
  const attrs = file.collection.segments[0].meta?.attrs ?? {};
  const precisions = String(attrs.near_precisions ?? "").split(",").filter(Boolean).map(Number);
  if (!precisions.length || precisions.some((p) => !Number.isInteger(p) || p < 1 || p > 12)) {
    throw new DatasetError(503, `${file.path} does not say which geohash precisions it is keyed at`);
  }
  return { ...file, country, precisions, separator: attrs.near_separator || ":" };
}

/** One file as a collection of one, so both paths answer the same way. */
export async function fileDataset(env, key) {
  const found = await openIndex(env, key);
  if (!found) return null;
  return {
    name: `file:${key}`,
    version: found.meta.etag,
    segments: [key],
    keys: [key],
    sharded: false,
    segmentFor: new Map(),
    collection: new MokujiCollection({ segments: [{ path: key }] }, [found.index]),
  };
}

export function credits(dataset) {
  const { segments } = dataset.collection;
  return {
    attribution: [...new Set(segments.map((s) => s.attribution).filter(Boolean))],
    license: [...new Set(segments.map((s) => s.license).filter(Boolean))],
  };
}

/**
 * The credits of the POIs returned, not of the whole file. A POI file
 * (pipeline/pois.py) gathers datasets under licenses of their own, and each
 * result carries the codes of the datasets it came from; the file's metadata
 * (`attrs`, SPEC.md §6) has each code's credit and license, as
 * `attribution.<code>` and `license.<code>`. Code `o`, Overture itself, is
 * in the codes of every Overture record and comes first; from pois-v6 a
 * result can be another source's (`n`, 国土数値情報's stations) and carry
 * no `o`, and an answer of such results alone does not credit Overture. A
 * file without codes answers with its own credits, all of them.
 */
export function poiCredits(dataset, places) {
  const attrs = Object.assign({}, ...dataset.collection.segments.map((s) => s.meta?.attrs ?? {}));
  if (!Object.keys(attrs).some((k) => k.startsWith("attribution."))) return credits(dataset);
  const seen = new Set();
  for (const p of places) for (const c of p.codes ?? "") seen.add(c);
  // Overture's first, then as the results' codes list them: a record's
  // codes are in its source's order (pipeline/pois.py, N02 before S12 and
  // N03), since a file's metadata keeps no order of its own.
  const codes = [...seen].sort((a, b) => (b === "o") - (a === "o"));
  const attribution = [];
  const license = [];
  for (const c of codes) {
    if (attrs[`attribution.${c}`]) attribution.push(attrs[`attribution.${c}`]);
    if (attrs[`license.${c}`]) license.push(attrs[`license.${c}`]);
  }
  return { attribution: [...new Set(attribution)], license: [...new Set(license)] };
}
