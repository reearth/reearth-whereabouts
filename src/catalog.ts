// What a reader of the files themselves needs besides /files: the JSON
// objects in the bucket, served as JSON and briefly cached since a manifest
// can be rewritten, and GET /v1/datasets, which says which manifests the API
// answers from and what files each lists.
//
// A mokuji file is immutable (a new build gets a new key), so /files serves
// it in ranges, cached for a year (index.ts). A manifest is not: it is the
// one object that says which files make up a collection (MANIFEST.md), and
// the Worker re-checks the ones it reads every minute (dataset.ts). So JSON
// objects are read whole, from R2 or an edge copy kept for JSON_TTL_S, and a
// browser may keep one as long.

import type { ManifestSegment, SearchOptions } from "mokuji";
import { credits, DatasetError, isManifest, isRecord, loadManifest, manifestDataset, messageOf, openListed, resolveKey } from "./dataset.ts";
import type { ManifestDataset, ManifestEntry } from "./dataset.ts";
import { listed as routingFile, routingManifest } from "./route.ts";
import type { Mode, RoutingManifest } from "./route.ts";
import { current, keep } from "./read.ts";
import { FUZZY } from "@reearth/whereabouts/internal/jp";
import type { ListedFile } from "@reearth/whereabouts/internal/complete";
import type { CatalogEntry, WhereaboutsManifest } from "@reearth/whereabouts/internal/open";
import { licensesOf } from "./licenses.ts";
import type { License } from "./licenses.ts";
import type { Json } from "./index.ts";

/** The kind of question a collection answers, which picks its handler. */
export type Kind = "autocomplete" | "postal" | "address" | "reverse";

/** The variables naming the manifests the API answers from (wrangler.jsonc). */
export type ManifestVar = "PLACES_MANIFEST" | "JP_POIS_MANIFEST" | "JP_POSTAL_MANIFEST" | "JP_ADDRESS_MANIFEST" | "JP_REVERSE_MANIFEST";

/** How a collection is asked, as the catalog tells a reader. */
export interface QueryDescription {
  method: string;
  ranked?: string;
  near?: string;
  fallback?: string;
  then?: string;
  payload?: string;
  also?: string;
}

/** A collection the API answers from (DATASETS). */
export interface DatasetDef {
  id: string;
  kind: Kind;
  env: ManifestVar;
  about: string;
  about_ja: string;
  coverage: string;
  sources: string[];
  updates: string;
  updates_ja: string;
  query: QueryDescription;
}

/** The role a file plays in a collection (listedFiles), or in the routing
 * files (routingFiles): the graph, its line file, a hierarchy. */
export type FileRole = "segment" | "codes" | "planet" | "country" | "near" | "places-near" | "fuzzy" | "municipalities" | "graph" | "lines" | "hierarchy";

/** A file a manifest names, as /v1/datasets lists it. */
export interface FileEntry {
  role: FileRole;
  countries?: string[];
  scheme?: string;
  country?: string;
  search?: SearchOptions;
  url: string;
  length: number;
  content_hash: string;
}

/** One collection of /v1/datasets. */
export interface DatasetEntry extends CatalogEntry {
  id: string;
  endpoint: string;
  about: string;
  about_ja: string;
  coverage: string;
  sources: string[];
  updates: string;
  updates_ja: string;
  query: QueryDescription;
  built: string | null;
  count: number | null;
  manifest: string;
  /** Not given for the routing files, whose manifest is not mokuji's. */
  generation?: number;
  tokenizer: string | null;
  attribution: string[];
  license: string[];
  licenses: License[];
  files: FileEntry[];
}

/** What /v1/datasets answers. */
export interface CatalogAnswer {
  datasets: DatasetEntry[];
}

/** A JSON object as readJson reads it. */
interface JsonText {
  text: string;
  etag: string;
}

const JSON_TTL_S = 60;
const JSON_ORIGIN = "https://whereabouts.reearth.land/__json/";
const CATALOG_ORIGIN = "https://whereabouts.reearth.land/__datasets/";
// What a catalog answer holds, in its cache key with the manifests' ETags:
// bumped when a Worker answers with other fields, or the edge serves the
// old shape for a day (2: about, sources, query, the fuzzy file's search;
// 3: no experimental; 4: count; 5: licenses, and jp-pois's natural features
// in its about; 6: the municipality file, jp-address's census sources and
// jp-reverse's lookups by address and code; 7: jp-address updated by hand;
// 8: weekly again, through the relay in Tokyo; 9: the routing files).
const CATALOG_SHAPE = 9;

/** Whether /files serves `key` as a JSON object rather than in ranges. */
export function isJsonKey(key: string): boolean {
  return key.endsWith(".json");
}

/** A JSON object's text and ETag, from the edge copy kept for JSON_TTL_S
 * or from R2; null if there is none. Both /files/<key>.json and
 * SHA256SUMS read it here, so the sums are those of the manifest served. */
async function readJson(env: Env, key: string): Promise<JsonText | null> {
  const cacheKey = `${JSON_ORIGIN}${encodeURIComponent(key)}`;
  const cached = await caches.default.match(cacheKey);
  // Put there below, with its ETag.
  if (cached) return { text: await cached.text(), etag: cached.headers.get("ETag") ?? "" };
  const stats = current().stats;
  const t0 = Date.now();
  const obj = await env.reearth_places.get(key);
  stats.r2meta += 1;
  stats.r2metaMs += Date.now() - t0;
  if (!obj) return null;
  const text = await obj.text();
  const etag = obj.httpEtag;
  keep(
    caches.default.put(
      cacheKey,
      new Response(text, {
        headers: { "Content-Type": "application/json; charset=utf-8", ETag: etag, "Cache-Control": `public, max-age=${JSON_TTL_S}` },
      })
    )
  );
  return { text, etag };
}

/** GET /files/<key>.json: the object whole, as JSON, with its ETag. A Range
 * header is ignored, as RFC 9110 lets a server do; If-None-Match is
 * answered 304. */
export async function jsonObject(request: Request, env: Env, key: string, cors: Record<string, string>, json: Json): Promise<Response> {
  const object = await readJson(env, key);
  if (!object) return json({ error: "not found" }, 404);
  const { text, etag } = object;
  const headers = {
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": `public, max-age=${JSON_TTL_S}`,
    ETag: etag,
  };
  // Weak comparison, as RFC 9110 has If-None-Match use: Cloudflare weakens
  // the ETag of a response it compresses (W/"…"), and that is what a
  // browser sends back.
  const opaque = (t: string) => t.trim().replace(/^W\//, "");
  const match = request.headers.get("If-None-Match");
  if (match && match.split(",").some((t) => t.trim() === "*" || opaque(t) === opaque(etag))) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : text, { headers });
}

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * GET /files/<dir>/SHA256SUMS: the SHA-256 of `<dir>/manifest.json` and of
 * every file it lists, as `sha256sum -c` reads them (`<hex>  <path>`, the
 * path relative to <dir>), so a copy can be fetched and checked with curl
 * and the system's own tools, from any language (scripts/download.sh).
 * The files' hashes are the ones the manifest records; the manifest's own
 * is of the bytes /files serves. manifest.json is the last line: a reader
 * that fetches in order has the files before the manifest pointing at them.
 * The routing files' sums are at routing/<id>/SHA256SUMS (routingSha256sums).
 */
export async function sha256sums(request: Request, env: Env, dir: string, cors: Record<string, string>, json: Json): Promise<Response> {
  const routing = ROUTINGS.find((r) => env[r.env] && routingSumsDir(env[r.env], r.id) === dir);
  if (routing) return routingSha256sums(request, env, routing, cors, json);
  const manifestKey = `${dir}/manifest.json`;
  const object = await readJson(env, manifestKey);
  if (!object) return json({ error: "not found" }, 404);
  let manifest: unknown;
  try {
    manifest = JSON.parse(object.text);
  } catch {
    return json({ error: `${manifestKey} is not JSON` }, 500);
  }
  if (!isManifest(manifest)) return json({ error: `${manifestKey} lists no segments` }, 500);
  const lines = new Set<string>();
  for (const f of listedFiles(manifestKey, manifest)) {
    const path = f.url.slice(`/files/${dir}/`.length);
    const sum = /^sha2-256:([0-9a-f]{64})$/.exec(f.content_hash ?? "")?.[1];
    if (!f.url.startsWith(`/files/${dir}/`) || !sum) {
      return json({ error: `${manifestKey} lists ${f.url} outside ${dir}/ or without a SHA-256` }, 500);
    }
    lines.add(`${sum}  ${path}`);
  }
  return sumsAnswer(request, lines, object, "manifest.json", cors);
}

/** The lines of a SHA256SUMS, with the manifest's own last, as text, under
 * the manifest's ETag and cached as it is. */
async function sumsAnswer(request: Request, lines: Set<string>, manifest: JsonText, name: string, cors: Record<string, string>): Promise<Response> {
  const own = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(manifest.text)));
  lines.add(`${own}  ${name}`);
  const body = [...lines].join("\n") + "\n";
  return new Response(request.method === "HEAD" ? null : body, {
    headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": `public, max-age=${JSON_TTL_S}`, ETag: manifest.etag },
  });
}

/** The folder a routing manifest is in, with its slash: routing/. */
const folderOf = (key: string) => key.slice(0, key.lastIndexOf("/") + 1);

/**
 * Where a kind of routing file's SHA256SUMS is, as a /files key less
 * /SHA256SUMS: routing/jp-walk, the manifest's folder and the kind's id.
 * Both kinds' manifests are in one folder (routing/jp-drive-latest.json,
 * routing/jp-walk-latest.json), so a kind's sums cannot be routing/SHA256SUMS
 * as a collection's are <dir>/SHA256SUMS; the id after the folder keeps them
 * apart and still under /files, where the files are.
 */
function routingSumsDir(manifestKey: string, id: string): string {
  return `${folderOf(manifestKey)}${id}`;
}

/**
 * GET /files/routing/<id>/SHA256SUMS (routingSumsDir): the SHA-256 of a
 * kind's routing manifest and of every file it lists, as sha256sums gives a
 * collection's. The paths are relative to the manifest's folder, routing/,
 * as a collection's are to its own: 2026-12-10/jp-walk/walk.mokuji, and
 * jp-walk-latest.json last. A copy saved by them (download.sh, under
 * <out>/jp-walk/) is laid out as routing/ is, so the manifest's paths name
 * its files there as they do in the bucket. The files' hashes are the ones
 * the manifest records (`sha256`); the manifest's own is of the bytes /files
 * serves.
 */
async function routingSha256sums(request: Request, env: Env, r: RoutingDef, cors: Record<string, string>, json: Json): Promise<Response> {
  const manifestKey = env[r.env];
  const folder = folderOf(manifestKey);
  const object = await readJson(env, manifestKey);
  if (!object) return json({ error: "not found" }, 404);
  const lines = new Set<string>();
  try {
    const manifest = routingManifest(r.mode)(JSON.parse(object.text), manifestKey);
    for (const f of manifest.files) {
      // resolveKey throws for a path outside the bucket.
      const key = resolveKey(manifestKey, f.path);
      if (!key.startsWith(folder) || !/^[0-9a-f]{64}$/.test(f.sha256)) {
        return json({ error: `${manifestKey} lists ${f.path} outside ${folder} or without a SHA-256` }, 500);
      }
      lines.add(`${f.sha256}  ${key.slice(folder.length)}`);
    }
  } catch (e) {
    return json({ error: e instanceof SyntaxError ? `${manifestKey} is not JSON` : messageOf(e) }, 500);
  }
  return sumsAnswer(request, lines, object, manifestKey.slice(folder.length), cors);
}

/**
 * Every file a manifest names, with the role it plays (MANIFEST.md, and the
 * keys this repository's builds add beside `segments`), as /files URLs.
 */
export function listedFiles(manifestKey: string, manifest: WhereaboutsManifest): FileEntry[] {
  const file = (
    role: FileRole,
    entry: ListedFile | ManifestSegment,
    extra: Pick<FileEntry, "countries" | "scheme" | "country" | "search"> = {},
  ): FileEntry => ({
    role,
    ...extra,
    url: `/files/${resolveKey(manifestKey, entry.path)}`,
    length: entry.length,
    content_hash: entry.content_hash,
  });
  return [
    ...manifest.segments.map((s) => file("segment", s, s.region ? { countries: s.region.countries } : {})),
    ...Object.entries(manifest.places_codes ?? {}).map(([scheme, e]) => file("codes", e, { scheme })),
    ...(manifest.places_planet ? [file("planet", manifest.places_planet)] : []),
    ...Object.entries(manifest.places_countries ?? {}).map(([country, e]) => file("country", e, { country })),
    // The populated places by their cell, which /v1/places/near reads.
    ...(manifest.places_near ? [file("places-near", manifest.places_near)] : []),
    ...Object.entries(manifest.pois_near ?? {}).map(([country, e]) => file("near", e, { country })),
    // The approximate search's options, as mokuji's search() takes them, for
    // a client that asks the file itself.
    ...(manifest.jp_address_fuzzy ? [file("fuzzy", manifest.jp_address_fuzzy, { search: FUZZY })] : []),
    ...(manifest.jp_reverse_municipalities ? [file("municipalities", manifest.jp_reverse_municipalities)] : []),
  ];
}

// What the API answers from: each collection's id, which is its endpoint
// (/v1/<id>, routed by index.ts from this list), the kind of question it
// answers (autocomplete, postal, address, reverse: which handler), the
// variable naming its manifest, and what a reader is told of it: what it answers, where, from which of
// this repository's sources (sources/<id>), and how it is rebuilt. When the
// served build was made comes from its manifest (scripts/publish.py records
// it as pois_inputs or build_inputs). The landing page (site/app.js) names
// these ids too; change it with them.
export const DATASETS: DatasetDef[] = [
  {
    id: "places", kind: "autocomplete", env: "PLACES_MANIFEST",
    about: "Place names of the world: countries, cities, towns, mountains, lakes, stations and landmarks, completed as typed",
    about_ja: "世界の地名：国、都市、町、山、湖、駅、名所",
    coverage: "world", sources: ["geonames"], updates: "by hand",
    updates_ja: "手動",
    query: { method: "prefix", ranked: "by the payload's rank, exact matches first (@reearth/whereabouts complete)" },
  },
  {
    id: "jp-pois", kind: "autocomplete", env: "JP_POIS_MANIFEST",
    about: "Points of interest in Japan: shops, restaurants, stations, schools, public offices, airports, mountains, rivers and lakes, completed as typed, and near a point",
    about_ja: "日本の施設と自然：店、飲食店、駅、学校、役所、空港、山、川、湖。地点の近くからも",
    coverage: "JP", sources: ["overture-places", "jp-ksj-n02", "jp-ksj-facilities", "geonames", "wikidata-geonames", "jp-mhlw-food"],
    updates: "weekly when a source changes (Overture's release, the permits' month, the pipeline)",
    updates_ja: "毎週、元データが変わったとき（Overture のリリース、営業許可の月次、パイプライン）",
    query: { method: "prefix", ranked: "by the payload's rank, exact matches first, stations spread out (@reearth/whereabouts complete)", near: "the near file, keyed <geohash>:<name>" },
  },
  {
    id: "jp-postal", kind: "postal", env: "JP_POSTAL_MANIFEST",
    about: "Japan's postal codes: a code to its addresses, and an address to its codes",
    about_ja: "日本の郵便番号：番号から住所、住所から番号",
    coverage: "JP", sources: ["jp-postal"], updates: "weekly when Japan Post's table changes",
    updates_ja: "毎週、日本郵便の表が変わったとき",
    query: { method: "prefix", fallback: "longest-prefix", payload: "code|address" },
  },
  {
    id: "jp-address", kind: "address", env: "JP_ADDRESS_MANIFEST",
    about: "Japan's addresses down to the town (町字), completed as typed or found when written loosely, with a point each, and the census small areas each is drawn as",
    about_ja: "日本の住所（町字まで）。入力途中でも、書き方が崩れていても。代表点と、対応する国勢調査の小地域付き",
    coverage: "JP", sources: ["jp-abr", "jp-estat-boundaries"], updates: "weekly when the Address Base Registry changes",
    updates_ja: "毎週、アドレス・ベース・レジストリが変わったとき",
    query: {
      method: "prefix", fallback: "longest-prefix", then: "search the fuzzy file",
      payload: "lon,lat|level|municipality_code|area_codes|west,south,east,north|population,households, or lon,lat alone in a build without the census areas",
    },
  },
  {
    id: "jp-reverse", kind: "reverse", env: "JP_REVERSE_MANIFEST",
    about: "The town or 丁目 (町丁目) a point in Japan is in, by the census's small areas, named as the address registry names them",
    about_ja: "日本の地点から、その町丁目（国勢調査の小地域）",
    coverage: "JP", sources: ["jp-estat-boundaries", "jp-abr"], updates: "by hand, with each census (every five years)",
    updates_ja: "手動、国勢調査ごと（5年ごと）",
    query: { method: "reverse-geohash", also: "an address, area code or municipality code, exactly: the segment's keys and the municipalities file's" },
  },
];

/** The routing files /v1/jp-route reads (route.ts), listed with the
 * collections: not a collection, but files to read as they are. */
export interface RoutingDef {
  id: `jp-${Mode}`;
  mode: Mode;
  env: "ROUTE_DRIVE_MANIFEST" | "ROUTE_WALK_MANIFEST";
  about: string;
  about_ja: string;
  sources: string[];
  updates: string;
  updates_ja: string;
  query: QueryDescription;
}

// Each kind's last upload, named by routing/jp-<mode>-latest.json, the
// manifest the route Worker reads too (route/wrangler.jsonc). The landing
// page (site/app.js TRY, ROUTE_EXAMPLES) names these ids too.
export const ROUTINGS: RoutingDef[] = [
  {
    id: "jp-drive", mode: "drive", env: "ROUTE_DRIVE_MANIFEST",
    about: "Driving routes in Japan: the quickest by the roads' speeds, with the roads' names and numbers and the named junctions",
    about_ja: "日本の車の経路：道路の速度で最短時間。道路名・路線番号と交差点名付き",
    sources: ["overture-transportation", "osm-japan"],
    updates: "monthly, with Overture's release", updates_ja: "毎月、Overture のリリースに合わせて",
    query: { method: "route", also: "searched by @reearth/whereabouts/route (driveOver over the graph, its lines and hierarchies), as /v1/jp-route?mode=drive" },
  },
  {
    id: "jp-walk", mode: "walk", env: "ROUTE_WALK_MANIFEST",
    about: "Walking routes in Japan: the shortest, by footways, paths and streets, up to 100 km (over 20 km, the shortest near a drive)",
    about_ja: "日本の徒歩の経路：歩道・小道・街路で最短距離（100 km まで。20 km を超える区間は車の経路の近くで最短）",
    sources: ["osm-japan"],
    updates: "weekly, from OSM's extract of Japan", updates_ja: "毎週、OSM の日本の抽出から",
    query: { method: "route", also: "searched by @reearth/whereabouts/route (walkOver over the graph and its lines, and a leg over 20 km along a drive off motorways), as /v1/jp-route?mode=walk" },
  },
];

/** The files a routing manifest lists, as /files URLs, with their roles. */
export function routingFiles(manifestKey: string, manifest: RoutingManifest, mode: Mode): FileEntry[] {
  return manifest.files.map((f) => {
    const name = f.path.split("/").pop() ?? "";
    const role: FileRole = name === `${mode}.mokuji` ? "graph" : name.endsWith("-lines.mokuji") ? "lines" : "hierarchy";
    return { role, url: `/files/${resolveKey(manifestKey, f.path)}`, length: f.length, content_hash: `sha2-256:${f.sha256}` };
  });
}

/** A routing manifest's entry: its credit is the graph file's own, as a
 * route's is (route.ts findRoute), else the manifest's. */
async function routingEntry(env: Env, r: RoutingDef, key: string, { manifest }: ManifestEntry<RoutingManifest>): Promise<DatasetEntry> {
  const graph = routingFile(manifest, `${r.mode}.mokuji`);
  const own = graph ? await openListed(env, key, graph) : null;
  const attribution = own?.attribution || manifest.attribution;
  const license = own?.license || manifest.license;
  return {
    id: r.id,
    endpoint: "/v1/jp-route",
    about: r.about,
    about_ja: r.about_ja,
    coverage: "JP",
    sources: r.sources,
    updates: r.updates,
    updates_ja: r.updates_ja,
    query: r.query,
    built: manifest.build_inputs?.label ?? null,
    count: null,
    manifest: `/files/${key}`,
    tokenizer: null,
    attribution: [attribution],
    license: [license],
    licenses: licensesOf([license]),
    files: routingFiles(key, manifest, r.mode),
  };
}

/** What a routing row that cannot be made is: logged, and left out. */
function routingFailed(r: RoutingDef) {
  return (e: unknown): null => {
    console.error(`catalog: ${r.id} left out`, e);
    return null;
  };
}

/**
 * How many entries the served build has: the places or POIs it indexed, as
 * its build counted them (`counts.kept` in the sources.lock.json published
 * beside its files), or else, for a collection whose every document is one
 * entry (a postal code's row, a town, a census area), its segments'
 * documents. A place or POI is a document for its names and another for its
 * other names, so without a lock its count is null, not twice what it is.
 */
async function countOf(env: Env, kind: Kind, key: string, manifest: WhereaboutsManifest, dataset: ManifestDataset): Promise<number | null> {
  const folder = resolveKey(key, manifest.segments[0].path).split("/").slice(0, -1).join("/");
  const lock = await readJson(env, `${folder ? `${folder}/` : ""}sources.lock.json`);
  let kept: unknown = null;
  try {
    const parsed: unknown = lock ? JSON.parse(lock.text) : null;
    kept = isRecord(parsed) && isRecord(parsed.counts) ? parsed.counts.kept ?? null : null;
  } catch {
    // a lock that is not JSON says nothing
  }
  if (typeof kept === "number" && Number.isInteger(kept)) return kept;
  if (kind === "autocomplete") return null;
  return dataset.collection.segments.reduce((n, s) => n + s.numDocs, 0);
}

/** The date the served build was made, as its manifest records it. */
function builtOf(manifest: WhereaboutsManifest & { pois_inputs?: unknown; build_inputs?: unknown }): string | null {
  const inputs = manifest.pois_inputs ?? manifest.build_inputs;
  return isRecord(inputs) && typeof inputs.label === "string" ? inputs.label : null;
}

/**
 * GET /v1/datasets: each collection the API answers from, its manifest and
 * every file it lists as /files URLs, and the credits its files carry. A
 * reader running mokuji.js starts here instead of from a key it knows.
 *
 * Credits come from the files' own metadata (SPEC.md §6), so each segment is
 * opened, and a file listed beside the segments (the fuzzy address file, the
 * municipality file) is too when it is credited apart. The routing files
 * follow the collections (ROUTINGS), their graph file opened for its credit.
 * The answer is kept at the edge under the manifests' ETags, so a new
 * manifest is a new answer.
 */
export async function datasets(request: Request, env: Env, json: Json): Promise<Response> {
  return json(await catalogOf(env), 200, { "Cache-Control": `public, max-age=${JSON_TTL_S}` });
}

/** The catalog /v1/datasets answers, and /attribution is made from. */
export async function catalogOf(env: Env): Promise<CatalogAnswer> {
  const configured = DATASETS.filter((d) => env[d.env]);
  const routings = ROUTINGS.filter((r) => env[r.env]);
  const [loaded, loadedRoutings] = await Promise.all([
    // A collection that cannot be read, its format one this Worker does not
    // read included, fails the catalog: the smoke test after a publish reads
    // it, so such files are caught there and rolled back (publish.py).
    Promise.all(configured.map((d) => loadManifest(env, env[d.env]))),
    // A routing upload that cannot be read leaves its row out, not the
    // catalog: /attribution, download.sh and the collections' smoke test
    // read it, and the routing files have no smoke test of their own.
    Promise.all(routings.map((r) => loadManifest(env, env[r.env], routingManifest(r.mode)).catch(routingFailed(r)))),
  ]);
  const cacheKey = `${CATALOG_ORIGIN}v${CATALOG_SHAPE}/${[
    ...configured.map((d, i) => `${d.id}=${encodeURIComponent(env[d.env])}@${encodeURIComponent(loaded[i].etag)}`),
    ...routings.map((r, i) => `${r.id}=${encodeURIComponent(env[r.env])}@${encodeURIComponent(loadedRoutings[i]?.etag ?? "none")}`),
  ].join("&")}`;
  const cached = await caches.default.match(cacheKey);
  // What this function put there, below.
  if (cached) return cached.json<CatalogAnswer>();

  let partial = loadedRoutings.includes(null);
  const out = await Promise.all([
    ...configured.map(async (d, i) => {
      const key = env[d.env];
      const { manifest } = loaded[i];
      const dataset = await manifestDataset(env, key, null);
      const credited = credits(dataset);
      for (const listed of [manifest.jp_address_fuzzy, manifest.jp_reverse_municipalities]) {
        if (!listed) continue;
        const beside = await openListed(env, key, listed);
        if (beside.attribution) credited.attribution = [...new Set([...credited.attribution, beside.attribution])];
        if (beside.license) credited.license = [...new Set([...credited.license, beside.license])];
      }
      const entry: DatasetEntry = {
        id: d.id,
        endpoint: `/v1/${d.id}`,
        about: d.about,
        about_ja: d.about_ja,
        coverage: d.coverage,
        sources: d.sources,
        updates: d.updates,
        updates_ja: d.updates_ja,
        query: d.query,
        built: builtOf(manifest),
        count: await countOf(env, d.kind, key, manifest, dataset),
        manifest: `/files/${key}`,
        generation: manifest.generation,
        tokenizer: dataset.collection.segments[0]?.tokenizerId ?? null,
        ...credited,
        licenses: licensesOf(credited.license),
        files: listedFiles(key, manifest),
      };
      return entry;
    }),
    ...routings.map(async (r, i) => {
      const loadedRouting = loadedRoutings[i];
      return loadedRouting ? routingEntry(env, r, env[r.env], loadedRouting).catch(routingFailed(r)) : null;
    }),
  ]).catch((e: unknown) => {
    if (e instanceof DatasetError) throw e;
    throw new DatasetError(503, messageOf(e));
  });
  const datasets = out.filter((d): d is DatasetEntry => d !== null);
  partial ||= datasets.length < out.length;
  const body: CatalogAnswer = { datasets };
  // An answer short of a routing row is not kept, so that it comes back
  // as soon as its files can be read.
  if (partial) return body;
  keep(
    caches.default.put(
      cacheKey,
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" } })
    )
  );
  return body;
}
