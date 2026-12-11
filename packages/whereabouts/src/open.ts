// Opening Re:Earth Whereabouts' collections from their files: over HTTP range
// requests from whereabouts.reearth.land (or any copy of the bucket), or from
// files on disk or picked by the reader, for use with no server at all.
//
//   import { connect } from "@reearth/whereabouts";
//   const whereabouts = await connect("https://whereabouts.reearth.land");
//   await whereabouts.autocomplete("places", "東京タワ");
//   await whereabouts.address("東京都千代田区丸の内1-9-1");
//   await whereabouts.area({ address: "東京都渋谷区宇田川町" }, { geometry: "geojson" });
//   await whereabouts.near(25.7907, -80.13);
//
//   // offline: a copy download.sh made, read from disk
//   const local = await connect("whereabouts-data", { read: (p) => openAsBlob(`whereabouts-data/${p}`) });
//   await local.postal("100-0005");
//
// A collection is what the API's /v1/datasets lists: a manifest (MANIFEST.md)
// naming mokuji files, and the role of each. Every file is opened when first
// asked, and only the ranges a query needs are read.

import { MokujiCollection, MokujiIndex } from "mokuji";
import type { Manifest } from "mokuji";
import { attrsOf } from "./attrs.ts";
import { complete, segmentsByCountry, soloFrom, spreadStations } from "./complete.ts";
import type { CodeFile, CompleteOptions, Dataset, ListedFile, NearEntry, NearFile, SoloFile } from "./complete.ts";
import { address, postal, reverse, reverseArea } from "./jp.ts";
import type { AddressOrder, GeometryOption } from "./jp.ts";
import { nearby, nearbyFile } from "./nearby.ts";
import type { NearbyFile, NearbyOptions } from "./nearby.ts";

/** A collection's manifest as Re:Earth Whereabouts writes it: mokuji's, with the
 * files it lists beside its segments (pipeline/build.py, pipeline/pois.py,
 * pipeline/jp.py), which other readers ignore (MANIFEST.md §2). */
export interface WhereaboutsManifest extends Manifest {
  /** The format of the files and its version (docs/files.md); none in a
   * manifest written before it was stated. */
  whereabouts?: { format: string; version: string };
  places_codes?: Record<string, ListedFile>;
  places_planet?: ListedFile;
  places_countries?: Record<string, ListedFile>;
  places_near?: ListedFile;
  pois_near?: Record<string, NearEntry>;
  pois_stations?: string;
  jp_address_fuzzy?: ListedFile;
  jp_reverse_municipalities?: ListedFile;
}

/** A collection as openManifest opens it. */
export interface OpenedDataset extends Dataset {
  manifest: WhereaboutsManifest;
  version: string;
  codes: Record<string, CodeFile>;
  planet: SoloFile | null;
  country: ((code: string) => Promise<SoloFile | null>) | null;
  near: ((code: string) => Promise<NearFile | null>) | null;
  nearListed: Record<string, NearEntry> | null;
  stationsSource: string | null;
  /** The places near file (places_near), which nearby() reads. */
  nearby: (() => Promise<NearbyFile>) | null;
  fuzzy: (() => Promise<MokujiIndex>) | null;
  municipalities: (() => Promise<MokujiIndex>) | null;
}

/** The credits of an answer: each attribution and license once. */
export interface Credits {
  attribution: string[];
  license: string[];
}

/** One collection of the catalog (/v1/datasets, src/catalog.ts): connect()
 * reads its `id` and `manifest`, the URL of its manifest.json. The routing
 * files the catalog lists after them (`endpoint: "/v1/jp-route"`) are not
 * opened here. */
export interface CatalogEntry {
  id: string;
  manifest: string;
  endpoint?: string;
  generation?: number;
  tokenizer?: string | null;
  attribution?: string[];
  license?: string[];
  [key: string]: unknown;
}

/** What /v1/datasets answers, and a copy's catalog.json. */
export interface Catalog {
  datasets: CatalogEntry[];
  [key: string]: unknown;
}

/** How connect() reads: a catalog given rather than read, the fetch to read
 * with, or `read(path)`, a file of a copy on disk as a Blob. */
export interface ConnectOptions {
  catalog?: Catalog;
  fetch?: typeof globalThis.fetch;
  read?: (path: string) => Blob | Promise<Blob>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A catalog read as JSON, checked as far as connect() reads it. */
function asCatalog(value: unknown): Catalog {
  const datasets = isObject(value) ? value.datasets : undefined;
  if (!Array.isArray(datasets) || !datasets.every((d) => isObject(d) && typeof d.id === "string" && typeof d.manifest === "string")) {
    throw new Error("the catalog does not list datasets, each with an id and a manifest");
  }
  return value as Catalog;
}

/**
 * The formats of a collection's files this package reads (docs/files.md),
 * each with the major versions of it that it reads: pipeline/formats.py
 * states a manifest's. A reader of the next major goes on reading the one
 * before, so that it can be deployed before the files and the files rolled
 * back after. Routing files say their versions in their own attributes
 * (route/*.ts checks them).
 */
export const FORMATS: Readonly<Record<string, readonly number[]>> = {
  places: [1],
  pois: [1],
  "jp-postal": [1],
  "jp-address": [1],
  "jp-reverse": [1],
};

/** Throws for a manifest whose files are of a format, or a major version of
 * one, that this package does not read. A manifest that states none was
 * written before formats were stated: version 1.0 of its format. */
export function checkFormat(manifest: { whereabouts?: unknown }): void {
  const stated = manifest.whereabouts;
  if (stated === undefined) return;
  const format = isObject(stated) ? stated.format : undefined;
  const version = isObject(stated) ? stated.version : undefined;
  const major = typeof version === "string" && /^\d+\.\d+$/.test(version) ? Number(version.split(".")[0]) : NaN;
  if (typeof format !== "string" || Number.isNaN(major)) throw new Error("the manifest states its format as neither a name nor a major.minor version");
  if (!Object.hasOwn(FORMATS, format)) throw new Error(`the files are of the format ${format}, which this package does not read`);
  const reads = FORMATS[format]!;
  if (!reads.includes(major)) {
    throw new Error(`the files are of ${format} ${version}, and this package reads ${reads.map((m) => `${format} ${m}.x`).join(" and ")}`);
  }
}

/** A manifest read as JSON, checked as far as it lists segments; its format
 * is openManifest's to check, the rest is as the pipeline writes it. */
function asManifest(value: unknown): WhereaboutsManifest {
  if (!isObject(value) || !Array.isArray(value.segments)) throw new Error("the manifest lists no segments");
  return value as unknown as WhereaboutsManifest;
}

/** A near file as complete() reads it: the precisions its terms are keyed
 * at and the separator between cell and name, from its own metadata. */
export function nearFile<F extends SoloFile>(file: F, country: string): F & NearFile {
  const attrs = attrsOf(file.collection.segments[0]);
  const precisions = String(attrs.near_precisions ?? "").split(",").filter(Boolean).map(Number);
  if (!precisions.length || precisions.some((p) => !Number.isInteger(p) || p < 1 || p > 12)) {
    throw new Error(`${file.path} does not say which geohash precisions it is keyed at`);
  }
  // Written into the near keys, so a separator is a string either way.
  return { ...file, country, precisions, separator: String(attrs.near_separator || ":") };
}

/** The credits a collection's files carry, all of them. */
export function credits(dataset: Pick<Dataset, "collection">): Credits {
  const { segments } = dataset.collection;
  const given = (s: string | null): s is string => Boolean(s);
  return {
    attribution: [...new Set(segments.map((s) => s.attribution).filter(given))],
    license: [...new Set(segments.map((s) => s.license).filter(given))],
  };
}

/** Credits with a file's own added: one listed beside the segments, which
 * the collection's credits do not count. */
export function withFile(given: Credits, index: MokujiIndex): Credits {
  return {
    attribution: [...new Set([...given.attribution, ...(index.attribution ? [index.attribution] : [])])],
    license: [...new Set([...given.license, ...(index.license ? [index.license] : [])])],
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
export function poiCredits(dataset: Pick<Dataset, "collection">, places: { codes?: string }[]): Credits {
  const attrs = Object.assign({}, ...dataset.collection.segments.map(attrsOf));
  if (!Object.keys(attrs).some((k) => k.startsWith("attribution."))) return credits(dataset);
  const seen = new Set<string>();
  for (const p of places) for (const c of p.codes ?? "") seen.add(c);
  // Overture's first, then as the results' codes list them: a record's
  // codes are in its source's order (pipeline/pois.py), since a file's
  // metadata keeps no order of its own.
  const codes = [...seen].sort((a, b) => Number(b === "o") - Number(a === "o"));
  const attribution: string[] = [];
  const license: string[] = [];
  for (const c of codes) {
    const credit = attrs[`attribution.${c}`];
    const licensed = attrs[`license.${c}`];
    if (typeof credit === "string" && credit) attribution.push(credit);
    if (typeof licensed === "string" && licensed) license.push(licensed);
  }
  return { attribution: [...new Set(attribution)], license: [...new Set(license)] };
}

/**
 * A collection as complete() and the Japanese functions read it, from its
 * manifest and `open(path)`, which opens a file the manifest names (a path
 * relative to the manifest) as a MokujiIndex. Files beside the segments (the
 * planet, a country's file, a near file, the fuzzy address file, the
 * municipality file) are opened when first asked. Throws for files of a
 * format this package does not read (checkFormat).
 */
export async function openManifest(manifest: WhereaboutsManifest, open: (path: string) => Promise<MokujiIndex>): Promise<OpenedDataset> {
  // Not checked against the collection it is meant to be: a manifest of
  // another format fails at its first query, as a wrong file always has.
  checkFormat(manifest);
  const once = new Map<string, Promise<MokujiIndex>>();
  const file = (path: string) => {
    let opened = once.get(path);
    if (!opened) once.set(path, (opened = open(path)));
    return opened;
  };
  const segments = await Promise.all(manifest.segments.map((s) => file(s.path)));
  const codes: Record<string, CodeFile> = {};
  for (const [scheme, c] of Object.entries(manifest.places_codes ?? {})) {
    codes[scheme] = { index: await file(c.path), path: c.path };
  }
  const p = manifest.places_planet;
  const listed = <E extends ListedFile, T>(
    entries: Record<string, E> | undefined,
    make: (entry: E, index: MokujiIndex, key: string) => T,
  ) => (entries
    ? (key: string) => (Object.hasOwn(entries, key) ? file(entries[key].path).then((index) => make(entries[key], index, key)) : Promise.resolve(null))
    : null);
  const fuzzy = manifest.jp_address_fuzzy;
  const municipalities = manifest.jp_reverse_municipalities;
  const placesNear = manifest.places_near;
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
    nearby: placesNear ? () => file(placesNear.path).then((index) => nearbyFile(placesNear, index)) : null,
    fuzzy: fuzzy ? () => file(fuzzy.path) : null,
    municipalities: municipalities ? () => file(municipalities.path) : null,
    segmentFor: segmentsByCountry(manifest.segments),
    collection: MokujiCollection.of(segments, manifest),
  };
}

/**
 * Re:Earth Whereabouts at `base` (https://whereabouts.reearth.land, or any server of
 * the same files): its catalog (/v1/datasets) read once, and each collection
 * opened from the files the catalog lists, read with HTTP range requests.
 * Every answer is computed here, as the API computes it; the API itself is
 * not asked. `catalog` may be given instead of read, for a copy kept with
 * the files.
 */
export async function connect(base: string, { catalog, fetch: fetcher = globalThis.fetch, read }: ConnectOptions = {}) {
  const root = base.replace(/\/$/, "");
  // A copy on disk (download.sh): `read(path)` gives a file under `base` as
  // a Blob (Node's openAsBlob, a file the reader picked), the catalog is
  // catalog.json, and nothing goes over the network. The catalog names each
  // manifest by its URL, /files/<id>/manifest.json; the copy has it at
  // <id>/manifest.json.
  const cat = catalog ?? asCatalog(read ? JSON.parse(await (await read("catalog.json")).text()) : await (await fetcher(`${root}/v1/datasets`)).json());
  const byId = new Map(cat.datasets.map((d) => [d.id, d]));
  const opened = new Map<string, Promise<OpenedDataset>>();

  function dataset(id: string): Promise<OpenedDataset> {
    let found = opened.get(id);
    if (!found) {
      const d = byId.get(id);
      if (!d) throw new Error(`no dataset ${id}; the catalog has ${[...byId.keys()].join(", ")}`);
      // The routing files the catalog lists (jp-drive, jp-walk) are no
      // collection: @reearth/whereabouts/route opens them.
      if (d.endpoint === "/v1/jp-route") throw new Error(`${id} is routing files, not a collection: open them with @reearth/whereabouts/route`);
      opened.set(id, (found = (async () => {
        if (read) {
          const local = d.manifest.replace(/^\/files\//, "");
          const at = local.split("/").slice(0, -1).join("/");
          const manifest = asManifest(JSON.parse(await (await read(local)).text()));
          return openManifest(manifest, async (path) => MokujiIndex.open(await read(at ? `${at}/${path}` : path)));
        }
        const manifestUrl = new URL(d.manifest, `${root}/`);
        const manifest = asManifest(await (await fetcher(manifestUrl)).json());
        return openManifest(manifest, (path) => MokujiIndex.open(new URL(path, manifestUrl).href));
      })()));
    }
    return found;
  }

  return {
    catalog: cat,
    datasets: cat.datasets,
    dataset,
    /** Place names (`places`) or POIs (`jp-pois`) completed as typed, as
     * /v1/autocomplete answers them, with the credits of what is returned. */
    async autocomplete(id: string, q: string, { limit = 10, ...options }: CompleteOptions & { limit?: number } = {}) {
      const d = await dataset(id);
      const poi = Boolean(d.stationsSource || d.nearListed);
      const r = await complete(d, q, limit, { ...(poi ? { exactRatio: 0.8, spreadStations: true } : {}), ...options });
      return { results: r.places, ...(poi ? poiCredits(d, r.places) : credits(d)) };
    },
    /** The populated places nearest a point, anywhere, ranked as
     * /v1/places/near ranks them (nearby()), with the near file's credits. */
    async near(lat: number, lon: number, { limit = 10, id = "places", ...options }: NearbyOptions & { limit?: number; id?: string } = {}) {
      const d = await dataset(id);
      if (!d.nearby) throw new Error(`${id} has no near file (places_near)`);
      const file = await d.nearby();
      const results = await nearby(file, { lat, lon }, limit, options);
      return { lat, lon, results, ...withFile({ attribution: [], license: [] }, file.collection.segments[0]) };
    },
    /** A postal code to its addresses, or an address to its codes. */
    async postal(q: string, { limit = 10, id = "jp-postal" }: { limit?: number; id?: string } = {}) {
      const d = await dataset(id);
      return { ...(await postal(d.collection.segments[0], q, limit)), ...credits(d) };
    },
    /** An address to its towns, as typed or written loosely; `order:
     * "households"` puts the largest of what it begins first. */
    async address(q: string, { limit = 10, order = "address", id = "jp-address" }: { limit?: number; order?: AddressOrder; id?: string } = {}) {
      const d = await dataset(id);
      return { ...(await address(d.collection.segments[0], d.fuzzy?.(), q, limit, { order })), ...credits(d) };
    },
    /** The 町丁目 a point is in. */
    async reverse(lat: number, lon: number, { geometry = false, id = "jp-reverse" }: { geometry?: GeometryOption; id?: string } = {}) {
      const d = await dataset(id);
      return { lat, lon, ...(await reverse(d.collection.segments[0], lat, lon, { geometry })), ...credits(d) };
    },
    /** The polygons of an address, an area code, or a municipality's or
     * prefecture's code (reverseArea). */
    async area(
      query: { address: string } | { code: string },
      { geometry = false, limit = 20, id = "jp-reverse" }: { geometry?: GeometryOption; limit?: number; id?: string } = {},
    ) {
      const d = await dataset(id);
      const found = await reverseArea(d.collection.segments[0], d.municipalities ? await d.municipalities() : null, query, { geometry, limit });
      if ("error" in found) return found;
      const municipalityFile = found.results.some((r) => r.level !== "area") && d.municipalities ? await d.municipalities() : null;
      return { ...found, ...(municipalityFile ? withFile(credits(d), municipalityFile) : credits(d)) };
    },
  };
}

export { spreadStations };

/** What connect() gives. */
export type Whereabouts = Awaited<ReturnType<typeof connect>>;
