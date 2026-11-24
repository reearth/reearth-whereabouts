// Opening Re:Earth Places' collections from their files: over HTTP range
// requests from places.reearth.land (or any copy of the bucket), or from
// files on disk or picked by the reader, for use with no server at all.
//
//   import { connect } from "@reearth/places";
//   const places = await connect("https://places.reearth.land");
//   await places.autocomplete("places", "東京タワ");
//   await places.address("東京都千代田区丸の内1-9-1");
//
//   // offline: a copy download.sh made, read from disk
//   const local = await connect("places-data", { read: (p) => openAsBlob(`places-data/${p}`) });
//   await local.postal("100-0005");
//
// A collection is what the API's /v1/datasets lists: a manifest (MANIFEST.md)
// naming mokuji files, and the role of each. Every file is opened when first
// asked, and only the ranges a query needs are read.

import { MokujiCollection, MokujiIndex } from "mokuji";
import { complete, segmentsByCountry, soloFrom, spreadStations } from "./complete.js";
import { address, postal, reverse } from "./jp.js";

/** A near file as complete() reads it: the precisions its terms are keyed
 * at and the separator between cell and name, from its own metadata. */
export function nearFile(file, country) {
  const attrs = file.collection.segments[0].meta?.attrs ?? {};
  const precisions = String(attrs.near_precisions ?? "").split(",").filter(Boolean).map(Number);
  if (!precisions.length || precisions.some((p) => !Number.isInteger(p) || p < 1 || p > 12)) {
    throw new Error(`${file.path} does not say which geohash precisions it is keyed at`);
  }
  return { ...file, country, precisions, separator: attrs.near_separator || ":" };
}

/** The credits a collection's files carry, all of them. */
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
 * `attribution.<code>` and `license.<code>`. Overture's own code, `o`, comes
 * first; a result of another source alone does not credit Overture. A file
 * without codes answers with its own credits, all of them.
 */
export function poiCredits(dataset, places) {
  const attrs = Object.assign({}, ...dataset.collection.segments.map((s) => s.meta?.attrs ?? {}));
  if (!Object.keys(attrs).some((k) => k.startsWith("attribution."))) return credits(dataset);
  const seen = new Set();
  for (const p of places) for (const c of p.codes ?? "") seen.add(c);
  // Overture's first, then as the results' codes list them: a record's
  // codes are in its source's order (pipeline/pois.py), since a file's
  // metadata keeps no order of its own.
  const codes = [...seen].sort((a, b) => (b === "o") - (a === "o"));
  const attribution = [];
  const license = [];
  for (const c of codes) {
    if (attrs[`attribution.${c}`]) attribution.push(attrs[`attribution.${c}`]);
    if (attrs[`license.${c}`]) license.push(attrs[`license.${c}`]);
  }
  return { attribution: [...new Set(attribution)], license: [...new Set(license)] };
}

/**
 * A collection as complete() and the Japanese functions read it, from its
 * manifest and `open(path)`, which opens a file the manifest names (a path
 * relative to the manifest) as a MokujiIndex. Files beside the segments (the
 * planet, a country's file, a near file, the fuzzy address file) are opened
 * when first asked.
 */
export async function openManifest(manifest, open) {
  const once = new Map();
  const file = (path) => {
    if (!once.has(path)) once.set(path, open(path));
    return once.get(path);
  };
  const segments = await Promise.all(manifest.segments.map((s) => file(s.path)));
  const codes = {};
  for (const [scheme, c] of Object.entries(manifest.places_codes ?? {})) {
    codes[scheme] = { index: await file(c.path), path: c.path };
  }
  const p = manifest.places_planet;
  const listed = (entries, make) => (entries
    ? (key) => (Object.hasOwn(entries, key) ? file(entries[key].path).then((index) => make(entries[key], index, key)) : Promise.resolve(null))
    : null);
  return {
    manifest,
    version: String(manifest.generation),
    segments: manifest.segments.map((s) => s.path),
    sharded: manifest.segments.some((s) => s.region),
    codes,
    planet: p ? soloFrom(p, await file(p.path)) : null,
    country: listed(manifest.places_countries, (entry, index) => soloFrom(entry, index)),
    near: listed(manifest.pois_near, (entry, index, c) => nearFile(soloFrom(entry, index), c)),
    nearListed: manifest.pois_near ?? null,
    stationsSource: typeof manifest.pois_stations === "string" ? manifest.pois_stations : null,
    fuzzy: manifest.jp_address_fuzzy ? () => file(manifest.jp_address_fuzzy.path) : null,
    segmentFor: segmentsByCountry(manifest.segments),
    collection: new MokujiCollection(manifest, segments),
  };
}

/**
 * Re:Earth Places at `base` (https://places.reearth.land, or any server of
 * the same files): its catalog (/v1/datasets) read once, and each collection
 * opened from the files the catalog lists, read with HTTP range requests.
 * Every answer is computed here, as the API computes it; the API itself is
 * not asked. `catalog` may be given instead of read, for a copy kept with
 * the files.
 */
export async function connect(base, { catalog, fetch: fetcher = globalThis.fetch, read } = {}) {
  const root = base.replace(/\/$/, "");
  // A copy on disk (download.sh): `read(path)` gives a file under `base` as
  // a Blob (Node's openAsBlob, a file the reader picked), the catalog is
  // catalog.json, and nothing goes over the network. The catalog names each
  // manifest by its URL, /files/<id>/manifest.json; the copy has it at
  // <id>/manifest.json.
  const cat = catalog ?? (read ? JSON.parse(await (await read("catalog.json")).text()) : await (await fetcher(`${root}/v1/datasets`)).json());
  const byId = new Map(cat.datasets.map((d) => [d.id, d]));
  const opened = new Map();

  function dataset(id) {
    if (!opened.has(id)) {
      const d = byId.get(id);
      if (!d) throw new Error(`no dataset ${id}; the catalog has ${[...byId.keys()].join(", ")}`);
      opened.set(id, (async () => {
        if (read) {
          const local = d.manifest.replace(/^\/files\//, "");
          const at = local.split("/").slice(0, -1).join("/");
          const manifest = JSON.parse(await (await read(local)).text());
          return openManifest(manifest, async (path) => MokujiIndex.open(await read(at ? `${at}/${path}` : path)));
        }
        const manifestUrl = new URL(d.manifest, `${root}/`);
        const manifest = await (await fetcher(manifestUrl)).json();
        return openManifest(manifest, (path) => MokujiIndex.open(new URL(path, manifestUrl).href));
      })());
    }
    return opened.get(id);
  }

  return {
    catalog: cat,
    datasets: cat.datasets,
    dataset,
    /** Place names (`places`) or POIs (`jp-pois`) completed as typed, as
     * /v1/autocomplete answers them, with the credits of what is returned. */
    async autocomplete(id, q, { limit = 10, ...options } = {}) {
      const d = await dataset(id);
      const poi = Boolean(d.stationsSource || d.nearListed);
      const r = await complete(d, q, limit, { ...(poi ? { exactRatio: 0.8, spreadStations: true } : {}), ...options });
      return { results: r.places, ...(poi ? poiCredits(d, r.places) : credits(d)) };
    },
    /** A postal code to its addresses, or an address to its codes. */
    async postal(q, { limit = 10, id = "jp-postal" } = {}) {
      const d = await dataset(id);
      return { ...(await postal(d.collection.segments[0], q, limit)), ...credits(d) };
    },
    /** An address to its towns, as typed or written loosely. */
    async address(q, { limit = 10, id = "jp-address" } = {}) {
      const d = await dataset(id);
      return { ...(await address(d.collection.segments[0], d.fuzzy?.(), q, limit)), ...credits(d) };
    },
    /** The 町丁目 a point is in. */
    async reverse(lat, lon, { geometry = false, id = "jp-reverse" } = {}) {
      const d = await dataset(id);
      return { lat, lon, ...(await reverse(d.collection.segments[0], lat, lon, { geometry })), ...credits(d) };
    },
  };
}

export { spreadStations };
