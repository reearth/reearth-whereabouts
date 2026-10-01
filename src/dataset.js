// What a query runs against: the collection a manifest in R2 describes
// (MANIFEST.md), cut to the countries asked about, or a single file named by
// key for measurement.
//
// Segments are immutable and stay open in isolate memory, so their resident
// sets are read once per isolate. The manifest is the one object that is ever
// rewritten, so it alone is re-checked, and only every MANIFEST_TTL_MS.

import { MokujiCollection, MokujiIndex } from "./vendor/mokuji/index.js";
import { head, readRange, remember } from "./read.js";
import { segmentsByCountry, soloFrom } from "./complete.js";

export { complete, displayName, parsePlace } from "./complete.js";

const MANIFEST_TTL_MS = 60_000;

// `${key}@${etag}` -> Promise<MokujiIndex>
const indexes = new Map();
// manifest key -> { etag, manifest, checked }
const manifests = new Map();
// `${manifest key}@${etag}|${segment paths}` -> Promise<dataset>
const datasets = new Map();

export class DatasetError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function openIndex(env, key) {
  const meta = await head(env, key);
  if (!meta) return null;
  const index = await remember(indexes, `${key}@${meta.etag}`, () =>
    MokujiIndex.open({
      read: (offset, length) => readRange(env, key, meta, offset, offset + length - 1),
    })
  );
  return { index, meta };
}

/** The manifest, re-read at most every MANIFEST_TTL_MS, and then only if its
 * ETag changed. */
async function loadManifest(env, key) {
  const now = Date.now();
  const known = manifests.get(key);
  if (known && now - known.checked < MANIFEST_TTL_MS) return known;

  const obj = await env.reearth_places.get(
    key,
    known ? { onlyIf: { etagDoesNotMatch: known.etag } } : undefined
  );
  if (!obj) throw new DatasetError(503, `manifest ${key} is not in the bucket`);
  if (known && !("body" in obj)) {
    known.checked = now;
    return known;
  }
  const manifest = await obj.json();
  if (String(manifest.mokuji_manifest ?? "").split(".")[0] !== "0") {
    throw new DatasetError(503, `manifest version ${manifest.mokuji_manifest} is not one this reader implements`);
  }
  const entry = { etag: obj.etag, manifest, checked: now };
  manifests.set(key, entry);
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
    const opened = await Promise.all(
      segments.map(async (s) => {
        const segKey = resolveKey(key, s.path);
        const found = await openIndex(env, segKey);
        if (!found) throw new DatasetError(503, `segment ${segKey} is not in the bucket`);
        if (found.meta.size !== s.length) {
          throw new DatasetError(503, `${segKey} is ${found.meta.size} bytes, not the ${s.length} the manifest says`);
        }
        const deletes = s.deletes ?? [];
        if (deletes.some((d, i) => d >= found.index.numDocs || (i > 0 && d <= deletes[i - 1]))) {
          throw new DatasetError(503, `${segKey} has deletes that are out of order or out of range`);
        }
        return found.index;
      })
    );
    const tokenizer = JSON.stringify(opened[0]?.meta?.tokenizer);
    opened.forEach((index, i) => {
      if (JSON.stringify(index.meta?.tokenizer) !== tokenizer) {
        throw new DatasetError(503, `${segments[i].path} was tokenized differently from the first segment`);
      }
    });
    return {
      name: key,
      version: String(manifest.generation),
      codes: await openCodes(env, key, manifest),
      // Only a query about no place reads the planet, and only it opens it.
      planet: countries || !manifest.places_planet ? null : await openSolo(env, key, manifest.places_planet, tokenizer),
      // A country file is opened when a query first prefers that country.
      country: manifest.places_countries ? countryFiles(env, key, manifest.places_countries, tokenizer) : null,
      segmentFor: segmentsByCountry(manifest.segments),
      segments: segments.map((s) => s.path),
      keys: segments.map((s) => resolveKey(key, s.path)),
      // Shards are ranked against each other; a base and its deltas keep
      // collection order (MANIFEST.md §3.3).
      sharded: segments.some((s) => s.region),
      collection: new MokujiCollection({ ...manifest, segments }, opened),
    };
  });
}

/** The code files the manifest lists under places_codes (pipeline/build.py),
 * checked as segments are, but kept out of the collection: they are looked up
 * by exact code, never completed. */
async function openCodes(env, manifestKey, manifest) {
  const out = {};
  for (const [scheme, c] of Object.entries(manifest.places_codes ?? {})) {
    const key = resolveKey(manifestKey, c.path);
    const found = await openIndex(env, key);
    if (!found) throw new DatasetError(503, `code file ${key} is not in the bucket`);
    if (found.meta.size !== c.length) {
      throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${c.length} the manifest says`);
    }
    out[scheme] = { index: found.index, path: c.path };
  }
  return out;
}

/** A file the manifest lists apart from its segments (pipeline/build.py):
 * the planet under places_planet, a country file under places_countries.
 * Checked as a segment is, but kept out of the collection: its documents are
 * the shards' again, and a collection is every segment's. */
async function openSolo(env, manifestKey, entry, tokenizer) {
  const key = resolveKey(manifestKey, entry.path);
  const found = await openIndex(env, key);
  if (!found) throw new DatasetError(503, `${key} is not in the bucket`);
  if (found.meta.size !== entry.length) {
    throw new DatasetError(503, `${key} is ${found.meta.size} bytes, not the ${entry.length} the manifest says`);
  }
  if (JSON.stringify(found.index.meta?.tokenizer) !== tokenizer) {
    throw new DatasetError(503, `${entry.path} was tokenized differently from the segments`);
  }
  return { ...soloFrom(entry, found.index), key };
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
