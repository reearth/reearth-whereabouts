// Re:Earth Whereabouts API.
//
// Both reading paths go through the same chunk cache (read.ts):
//
//   GET /                     the site: static assets from dist-site/ (site/), not this
//   GET /download.sh          the downloader: a static asset too (scripts/)
//   GET /files/<key>          the file itself, with Range support; what a
//                             browser running mokuji.js reads directly;
//                             JSON (manifests) whole, cached a minute
//   GET /files/<id>/SHA256SUMS  the hashes of a collection's manifest and
//                             files, for sha256sum -c (catalog.ts)
//   GET /attribution          each dataset's credits and licenses, the page a
//                             short credit links to; /ja/attribution in
//                             Japanese, /attribution/<id>.txt as text
//                             (attribution.ts)
//   GET /v1/datasets          the manifests the API answers from, and their
//                             files as /files URLs (catalog.ts)
//   GET /v1/<dataset>         each collection catalog.ts lists, by the kind
//                             of question it answers: /v1/places and
//                             /v1/jp-pois completed as typed, /v1/jp-postal,
//                             /v1/jp-address, /v1/jp-reverse (jp.ts)
//   GET /v1/search            one q asked of several collections at once,
//                             a section of answers each (special uses)
//   GET /v1/autocomplete      place names, and with types=poi Japan's POIs,
//                             ranked together, as before /v1/<dataset>
//   GET /v1/jp-route          a drive or a walk through two points or more,
//                             over the routing files, which are not a
//                             collection: answered by the route Worker
//                             (route-worker.ts), reached by the ROUTE
//                             service binding
//   POST /v1/_warm            fills the chunk cache (warm.ts); off by default
//
// The reader is the mokuji package (npm, reearth/mokuji's js/), pinned in
// package.json.

import {
  complete,
  credits,
  DatasetError,
  displayName,
  fileDataset,
  isPublicKey,
  loadManifest,
  manifestDataset,
  messageOf,
  poiCredits,
} from "./dataset.ts";
import type { ServedDataset } from "./dataset.ts";
import { POI_EXACT_RATIO } from "@reearth/whereabouts/complete";
import type { Completed, Line, Match, Point, Result } from "@reearth/whereabouts/complete";
import type { Refused } from "@reearth/whereabouts/jp";
import { recordDemand } from "./demand.ts";
import { cellSize, metres } from "@reearth/whereabouts/geohash";
import { als, current, head, keep, newStats, parseRange, readRange, serverTiming } from "./read.ts";
import type { IncomingRequest, Stats } from "./read.ts";
import { DATASETS, datasets, isJsonKey, jsonObject, sha256sums } from "./catalog.ts";
import { MANIFEST_ETAG, alongDrive, answerEtag, parseRoute, routingManifest } from "./route.ts";
import type { DatasetDef } from "./catalog.ts";
import { attribution, attributionFile } from "./attribution.ts";
import { jpAddress, jpPostal, jpReverse } from "./jp.ts";
import { CORS, json } from "./http.ts";
import type { Json } from "./http.ts";
import { warm } from "./warm.ts";

// Long enough for any name worth completing; longer is not a prefix anyone typed.
const Q_MAX = 100;
const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 50;
const COUNTRIES_MAX = 50;
// Each preferred country is one more lookup, run beside the others.
const PREFER_MAX = 3;
// Languages the files carry names in (pipeline/policy.py LABEL_LANGS).
export const LANGS = ["ja", "en", "ko", "zh-Hans", "zh-Hant", "fr", "de", "es"];
const HANT_REGIONS = ["TW", "HK", "MO"];
const BCP47 = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
// The answer cache (answerKey): how long the edge keeps an answer. Its key
// names the manifest's ETag, so a new dataset is a new key and an answer
// never outlives the data it was computed from; this only bounds how long
// an answer nobody asks for again takes up space.
const ANSWER_TTL_S = 7 * 86400;
// How long a browser, or any cache between it and the edge, may reuse an
// answer without asking: the bound on how stale an answer can be once the
// manifest changes.
const CLIENT_MAX_AGE_S = 300;
const ANSWER_ORIGIN = "https://whereabouts.reearth.land/__answer/";
// How long the edge keeps a route's answer (forwardRoute): its key names the
// routing manifest's ETag, as an autocomplete answer's does, but a change to
// the search is not in it, so a deploy that changes answers leaves the old
// ones served for this long at most.
const ROUTE_ANSWER_TTL_S = 86400;
// How long a reader of /files may keep a file's bytes without asking again.
const FILES_MAX_AGE_S = 300;

export { CORS };
export type { Json };

/** What to complete: place names or POIs (parseAutocomplete). */
export type Type = "place" | "poi";

/** /v1/autocomplete's query string, checked (parseAutocomplete). */
export interface AutocompleteInput {
  q: string;
  limit: number;
  countries: string[] | null;
  prefer: string[] | null;
  lang: string | null;
  types: Type[];
  near: Point | null;
  file: string | null;
}

/** What every result says, place or POI: `name` in the language asked for. */
interface Shown {
  source: string | null;
  name: string;
  name_default: string;
  name_lang: string | null;
  lat: number;
  lon: number;
  wikidata?: string;
  distance_m?: number;
}

/** A place name, as /v1/autocomplete lists it. */
export interface PlaceResult extends Shown {
  type?: "place";
  population: number;
  match: Match;
  segment: string | undefined;
}

/** A POI, as /v1/autocomplete lists it. */
export interface PoiResult extends Shown {
  type: "poi";
  category: string | null;
  city: string | null;
  lines?: Line[];
  match: Match;
  segment: string | undefined;
}

/** The dataset an answer came from. */
export interface DatasetDescription {
  name: string;
  version: string;
  segments: string[];
  planet?: string;
}

/** What /v1/autocomplete answers, and the answer cache keeps. */
export interface AutocompleteAnswer {
  q: string;
  normalized: string | null;
  results: (PlaceResult | PoiResult)[];
  lang: string | null;
  types?: Type[];
  near?: Point;
  prefer: string[];
  attribution: string[];
  license: string[];
  dataset?: DatasetDescription;
  pois_dataset?: DatasetDescription;
  cost: { range_reads: number };
}

async function files(request: Request, env: Env, key: string): Promise<Response> {
  // A manifest can be rewritten, so JSON is served whole and briefly cached.
  if (isJsonKey(key)) return jsonObject(request, env, key, CORS, json);
  const stats = current().stats;
  const meta = await head(env, key);
  if (!meta) return json({ error: "not found" }, 404);

  // A file can be rewritten under its key, so a reader keeps a copy only
  // briefly, and asks again with its ETag.
  const common = {
    ...CORS,
    "Content-Type": "application/octet-stream",
    "Cache-Control": `public, max-age=${FILES_MAX_AGE_S}`,
    "Accept-Ranges": "bytes",
    ETag: meta.etag.startsWith('"') ? meta.etag : `"${meta.etag}"`,
  };

  const header = request.headers.get("Range");
  const range = header ? parseRange(header, meta.size) : undefined;
  if (range === null) {
    return new Response(null, {
      status: 416,
      headers: { ...common, "Content-Range": `bytes */${meta.size}` },
    });
  }

  if (range === undefined) {
    // The whole object. Not what the reader does, so R2 streams it uncached.
    if (request.method === "HEAD") {
      return new Response(null, { headers: { ...common, "Content-Length": String(meta.size) } });
    }
    const t0 = Date.now();
    const obj = await env.reearth_places.get(key);
    stats.r2ms += Date.now() - t0;
    stats.r2reads += 1;
    if (!obj) throw new Error(`${key} disappeared from the bucket`);
    return new Response(obj.body, {
      headers: { ...common, "Content-Length": String(meta.size), "Server-Timing": serverTiming(stats) },
    });
  }

  const [start, end] = range;
  const body = request.method === "HEAD" ? null : await readRange(env, key, meta, start, end);
  return new Response(body, {
    status: 206,
    headers: {
      ...common,
      "Content-Range": `bytes ${start}-${end}/${meta.size}`,
      "Content-Length": String(end - start + 1),
      "Server-Timing": serverTiming(stats),
    },
  });
}

/** The query string checked, or `{ error }` saying what is wrong with it. */
export function parseAutocomplete(params: URLSearchParams): AutocompleteInput | Refused {
  const q = (params.get("q") ?? "").trim();
  if (!q) return { error: "q is required" };
  if (Array.from(q).length > Q_MAX) return { error: `q is longer than ${Q_MAX} characters` };

  let limit = LIMIT_DEFAULT;
  if (params.has("limit")) {
    limit = Number(params.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) {
      return { error: `limit must be an integer from 1 to ${LIMIT_MAX}` };
    }
  }

  let countries: string[] | null = null;
  const raw = params.get("countries");
  if (raw) {
    countries = [...new Set(raw.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean))].sort();
    if (countries.length > COUNTRIES_MAX || !countries.every((c) => /^[A-Z]{2}$/.test(c))) {
      return { error: `countries must be up to ${COUNTRIES_MAX} ISO 3166-1 alpha-2 codes, comma separated` };
    }
    if (countries.length === 0) countries = null;
  }

  let lang: string | null = null;
  const rawLang = params.get("lang")?.trim();
  if (rawLang) {
    if (!BCP47.test(rawLang)) return { error: "lang must be a BCP 47 language tag, such as ja or en-GB" };
    lang = langOf(rawLang);
  }

  // A bias, not a filter: places in these countries rank higher, places
  // elsewhere still appear. Never inferred from the request.
  let prefer: string[] | null = null;
  const rawPrefer = params.get("prefer");
  if (rawPrefer) {
    prefer = [...new Set(rawPrefer.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean))];
    if (prefer.length > PREFER_MAX || !prefer.every((c) => /^[A-Z]{2}$/.test(c))) {
      return { error: `prefer must be up to ${PREFER_MAX} ISO 3166-1 alpha-2 codes, comma separated` };
    }
    if (prefer.length === 0) prefer = null;
  }

  // What to complete: place names (the default), POIs (shops, stations,
  // landmarks; POIS_MANIFEST), or both. Kept apart, so that place names do
  // not fill with convenience stores unless POIs are asked for.
  let types: Type[] = ["place"];
  const rawTypes = params.get("types");
  if (rawTypes?.trim()) {
    const asked = new Set(rawTypes.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
    if (asked.size === 0 || [...asked].some((t) => !(TYPES as readonly string[]).includes(t))) {
      return { error: `types must be ${TYPES.join(", ")} or both, comma separated` };
    }
    types = TYPES.filter((t) => asked.has(t));
  }

  // A point to complete POIs near (docs/api.md, "Near a point"): what is close
  // ranks higher, and every result says how far it is. Taken as the centre
  // of its geohash cell of NEAR_QUANTUM characters (about 150 m by 150 m),
  // so that the answer cache keys a cell, not a point.
  let near: Point | null = null;
  const rawNear = params.get("near");
  if (rawNear?.trim()) {
    const m = /^\s*([-+]?\d{1,3}(?:\.\d+)?)\s*,\s*([-+]?\d{1,3}(?:\.\d+)?)\s*$/.exec(rawNear);
    const lat = m ? Number(m[1]) : NaN;
    const lon = m ? Number(m[2]) : NaN;
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) {
      return { error: "near must be lat,lon in decimal degrees, latitude from -90 to 90 and longitude from -180 to 180" };
    }
    near = quantize(lat, lon);
  }

  return { q, limit, countries, prefer, lang, types, near, file: params.get("file") || null };
}

// The geohash precision a near= point is rounded to: a cell of about 153 m
// by 153 m at the equator, 125 m wide in Tokyo. Inside the cells of 5 and 6
// characters the near index is keyed at, so the cells looked up are the
// point's own; distances are off by at most half a cell's diagonal.
const NEAR_QUANTUM = 7;

/** The centre of the NEAR_QUANTUM cell a point is in, to 6 decimals. */
export function quantize(lat: number, lon: number): Point {
  const [h, w] = cellSize(NEAR_QUANTUM);
  const round = (x: number) => Math.round(x * 1e6) / 1e6;
  return {
    lat: round(Math.min(90, (Math.floor((lat + 90) / h) + 0.5) * h - 90)),
    lon: round(((Math.floor((lon + 180) / w) + 0.5) * w + 360) % 360 - 180),
  };
}

export const TYPES: readonly Type[] = ["place", "poi"];
/** The language a BCP 47 tag asks names in: its primary subtag, lowercased,
 * except for Chinese, which the files have in two scripts: `zh-Hans` and
 * `zh-Hant` by the script subtag, else by region (CN, SG and MY write
 * Simplified, TW, HK and MO Traditional), and plain `zh` is `zh-Hans`, the
 * script most readers of Chinese use. */
export function langOf(tag: string): string {
  const [primary, ...rest] = tag.trim().split("-");
  const base = primary.toLowerCase();
  if (base !== "zh") return base;
  const script = rest.find((p) => /^[A-Za-z]{4}$/.test(p))?.toLowerCase();
  if (script === "hans" || script === "hant") return script === "hans" ? "zh-Hans" : "zh-Hant";
  const region = rest.find((p) => /^[A-Za-z]{2}$/.test(p))?.toUpperCase();
  return region !== undefined && HANT_REGIONS.includes(region) ? "zh-Hant" : "zh-Hans";
}

/** The language to show names in when lang= is not given: the first entry of
 * Accept-Language, by weight, whose language (langOf) the files have names in;
 * or null, for the display name. */
export function acceptLanguage(header: string | null | undefined): string | null {
  const entries = (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)).find(Boolean);
      const t = tag.trim();
      return { lang: t && t !== "*" ? langOf(t) : null, q: q ? Number(q[1]) : 1, i };
    })
    .filter((e): e is { lang: string; q: number; i: number } => Boolean(e.lang) && e.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  return entries.find((e) => LANGS.includes(e.lang))?.lang ?? null;
}

/**
 * Where the edge keeps the answer to a request: the manifest by key and ETag,
 * then every input the answer depends on, with the language resolved. `q` is
 * as typed (trimmed), not normalized: the tokenizer that normalizes it is
 * known only once a file is open, and a hit must not need one. The answer
 * echoes `q` anyway.
 */
function answerKey(
  manifests: [key: string, etag: string][],
  { q, limit, countries, prefer, types, near }: AutocompleteInput,
  lang: string | null,
): string {
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (countries) params.set("countries", countries.join(","));
  if (prefer) params.set("prefer", prefer.join(","));
  // The point as quantized, so one key serves its whole cell.
  if (near) params.set("near", `${near.lat},${near.lon}`);
  if (lang) params.set("lang", lang);
  // Place names alone keep the key they had before there were POIs.
  if (types.join(",") !== "place") params.set("types", types.join(","));
  const path = manifests.map(([key, etag]) => `${encodeURIComponent(key)}/${encodeURIComponent(etag)}`).join("/+/");
  return `${ANSWER_ORIGIN}${path}?${params}`;
}

/** Places first, then POIs, each list in its own order: the leading exact
 * matches of each list go first (places' before POIs'), then the rest
 * alternate, a place then a POI. Their ranks are not on one scale: a
 * place's comes from its names and population, a POI's from confidence and
 * category (pipeline/pois.py). */
export function mergeTypes<P extends { match: string }, Q extends { match: string }>(places: P[], pois: Q[], limit: number): (P | Q)[] {
  const lead = (list: { match: string }[]) => {
    let n = 0;
    while (n < list.length && list[n].match === "exact") n++;
    return n;
  };
  const a = lead(places);
  const b = lead(pois);
  const out: (P | Q)[] = [...places.slice(0, a), ...pois.slice(0, b)];
  const restA = places.slice(a);
  const restB = pois.slice(b);
  for (let i = 0; i < Math.max(restA.length, restB.length); i++) {
    if (i < restA.length) out.push(restA[i]);
    if (i < restB.length) out.push(restB[i]);
  }
  return out.slice(0, limit);
}

/** A request that asks not to be answered from a cache: `Cache-Control:
 * no-cache` or `no-store`, as a browser sends on a hard reload and a
 * measurement sends to see the read path. */
function bypass(request: Request): boolean {
  return /\bno-(cache|store)\b/i.test(request.headers.get("Cache-Control") ?? "");
}

function answer(body: string, input: AutocompleteInput, stats: Stats): Response {
  return new Response(body, {
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      // A file= answer is a measurement, so nothing keeps it.
      "Cache-Control": input.file ? "no-store" : `public, max-age=${CLIENT_MAX_AGE_S}`,
      "Server-Timing": serverTiming(stats),
      ...(input.lang ? {} : { Vary: "Accept-Language" }),
    },
  });
}

async function autocomplete(request: IncomingRequest, url: URL, env: Env): Promise<Response> {
  const stats = current().stats;
  const input = parseAutocomplete(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  const { q, limit, countries, prefer, types, near, file } = input;
  const lang = input.lang ?? acceptLanguage(request.headers.get("Accept-Language"));
  const wantPlaces = Boolean(file) || types.includes("place");
  const wantPois = !file && types.includes("poi");

  let dataset: ServedDataset | null = null;
  let poiDataset: ServedDataset | null = null;
  let cacheKey: string | null = null;
  if (file) {
    // Measurement: one file by key, as the measurement build took it.
    dataset = isPublicKey(file) ? await fileDataset(env, file) : null;
    if (!dataset) return json({ error: "file not found" }, 404);
  } else {
    if (wantPlaces && !env.PLACES_MANIFEST) return json({ error: "no manifest configured" }, 503);
    if (wantPois && !env.JP_POIS_MANIFEST) return json({ error: "no POI manifest configured" }, 503);
    const keys = [...(wantPlaces ? [env.PLACES_MANIFEST] : []), ...(wantPois ? [env.JP_POIS_MANIFEST] : [])];
    const etags = await Promise.all(keys.map(async (k) => (await loadManifest(env, k)).etag));
    cacheKey = answerKey(keys.map((k, i) => [k, etags[i]]), input, lang);
    if (!bypass(request)) {
      const cached = await caches.default.match(cacheKey);
      if (cached) return fromCache(request, env, cached, input, stats);
    }
    [dataset, poiDataset] = await Promise.all([
      wantPlaces ? manifestDataset(env, env.PLACES_MANIFEST, countries) : null,
      wantPois ? manifestDataset(env, env.JP_POIS_MANIFEST, countries) : null,
    ]);
  }

  // The two lookups run at once. A POI file is one country's, so a
  // preference between countries does not apply to POIs.
  const [r, poi]: (Completed | null)[] = await Promise.all([
    dataset ? complete(dataset, q, limit, { countries: file ? null : countries, prefer: file ? null : prefer }) : null,
    // Near a point, POIs rank by rank and distance, from the near index
    // around it and the nationwide candidates (packages/whereabouts/src/complete.ts). Place names
    // only say how far they are.
    // Stations are spread out among the rest (packages/whereabouts/src/complete.ts, spreadStations).
    poiDataset ? complete(poiDataset, q, limit, { countries, exactRatio: POI_EXACT_RATIO, near, spreadStations: true }) : null,
  ]);
  // A file= request has its dataset, and types= is never empty, so one of
  // them answered.
  const first = (r ?? poi)!;
  const answered = (dataset ?? poiDataset)!;
  const normalized = r?.normalized ?? poi?.normalized ?? null;
  recordDemand(env, request, {
    dataset: answered.name,
    version: answered.version,
    normalized,
    countries: file ? null : countries,
    fromTable: first.fromTable,
    limit,
    results: (r?.places.length ?? 0) + (poi?.places.length ?? 0),
    stats,
  });

  // `name` in the language asked for, when the place has a name in it;
  // `name_default` is the display name either way.
  const shown = (p: Result): Shown => {
    const s = displayName(p, lang);
    return {
      source: p.source, name: s.name, name_default: p.name, name_lang: s.lang, lat: p.lat, lon: p.lon,
      ...(p.wikidata ? { wikidata: p.wikidata } : {}),
      ...(near ? { distance_m: Math.round(metres(near.lat, near.lon, p.lat, p.lon)) } : {}),
    };
  };
  const placeResults = (r?.places ?? []).map((p): PlaceResult => ({
    ...(wantPois ? { type: "place" } : {}),
    ...shown(p),
    population: p.population,
    match: p.match,
    segment: p.segment,
  }));
  const poiResults = (poi?.places ?? []).map((p): PoiResult => ({
    type: "poi",
    ...shown(p),
    category: p.category ?? null,
    city: p.city ?? null,
    ...(p.lines ? { lines: p.lines } : {}),
    match: p.match,
    segment: p.segment,
  }));
  const results: (PlaceResult | PoiResult)[] = r && poi ? mergeTypes(placeResults, poiResults, limit) : r ? placeResults : poiResults;
  // Place files are credited as opened; POIs by the datasets of those returned.
  const none = { attribution: [], license: [] };
  const placeCredits = dataset ? credits(dataset) : none;
  const returned = new Set(results.filter((x) => x.type === "poi").map((x) => x.source));
  const poiCreditsOf = poiDataset && poi ? poiCredits(poiDataset, poi.places.filter((p) => returned.has(p.source))) : none;
  const describe = (d: ServedDataset, extra: { planet?: string } = {}): DatasetDescription => ({
    name: d.name, version: d.version, segments: d.segments, ...extra,
  });

  const value: AutocompleteAnswer =
    {
      q,
      normalized,
      results,
      lang,
      ...(wantPois ? { types } : {}),
      // The point distances are from: near= as quantized.
      ...(near ? { near } : {}),
      // The preferred countries the bias was applied for: those with a country file.
      prefer: r?.prefer ?? [],
      attribution: [...new Set([...placeCredits.attribution, ...poiCreditsOf.attribution])],
      license: [...new Set([...placeCredits.license, ...poiCreditsOf.license])],
      // `planet` when the planet answered for the segments.
      ...(dataset ? { dataset: describe(dataset, r?.planet && dataset.planet ? { planet: dataset.planet.path } : {}) } : {}),
      ...(poiDataset ? { pois_dataset: describe(poiDataset) } : {}),
      cost: { range_reads: stats.reads },
    };
  const body = JSON.stringify(value);

  if (cacheKey) {
    stats.answer = "miss";
    keep(
      caches.default.put(
        cacheKey,
        new Response(body, {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${ANSWER_TTL_S}`,
            // What the demand point of a hit needs and the body does not say.
            "X-Answer-From": first.fromTable ? "table" : "dictionary",
          },
        })
      )
    );
  }
  return answer(body, input, stats);
}

/** An answer from the answer cache: no file opened and no range read, so
 * `cost.range_reads` is 0. It is demand like any other, and recorded so. */
async function fromCache(
  request: IncomingRequest,
  env: Env,
  cached: Response,
  input: AutocompleteInput,
  stats: Stats,
): Promise<Response> {
  stats.answer = "hit";
  // What autocomplete put there, which names one dataset or both.
  const body = await cached.json<AutocompleteAnswer>();
  body.cost = { range_reads: 0 };
  const described = (body.dataset ?? body.pois_dataset)!;
  recordDemand(env, request, {
    dataset: described.name,
    version: described.version,
    normalized: body.normalized,
    countries: input.countries,
    fromTable: cached.headers.get("X-Answer-From") === "table",
    answerCached: true,
    limit: input.limit,
    results: body.results.length,
    stats,
  });
  return answer(JSON.stringify(body), input, stats);
}

async function route(request: IncomingRequest, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/v1/_warm") return warm(request, env, json);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, { Allow: "GET, HEAD, OPTIONS" });
  }
  if (url.pathname.startsWith("/files/")) {
    const key = decodeURIComponent(url.pathname.slice("/files/".length));
    if (!isPublicKey(key)) return json({ error: "not found" }, 404);
    if (key.endsWith("/SHA256SUMS")) return sha256sums(request, env, key.slice(0, -"/SHA256SUMS".length), CORS, json);
    return files(request, env, key);
  }
  if (url.pathname === "/v1/autocomplete") return autocomplete(request, url, env);
  if (url.pathname === "/v1/datasets") return datasets(request, env, json);
  if (url.pathname === "/attribution") return attribution(request, env, "en");
  if (url.pathname === "/ja/attribution") return attribution(request, env, "ja");
  const credit = /^\/attribution\/([a-z0-9-]+)\.txt$/.exec(url.pathname);
  if (credit) return attributionFile(request, env, credit[1]);
  if (url.pathname === "/v1/search") return search(request, url, env);
  if (url.pathname === "/v1/jp-route") return forwardRoute(request, env);
  const dataset = DATASETS.find((d) => url.pathname === `/v1/${d.id}`);
  if (dataset) return ask(dataset, request, url, env);
  return json({ error: "not found" }, 404);
}

/**
 * GET /v1/jp-route, answered by the route Worker (route-worker.ts) through the
 * ROUTE service binding: a search holds tens of MB while it runs, and an
 * isolate that goes over its 128 MB takes every request in it down, so
 * routes are searched in isolates of their own. Its answer is passed on as
 * it is, with how long it took (Server-Timing `forward`); a route Worker
 * that is not there, or fails, is a 503 here.
 *
 * A 200 is kept in the answer cache, under the manifest of the mode's files
 * and its ETag and the route asked for (routeAnswerKey), and the same GET
 * again is answered from there without the route Worker: the landing page's
 * example routes, and a route a page asks for again, are not searched again.
 * Its `cost` is then 0 (nothing read), and Server-Timing says `answer;desc="hit"`.
 * It is kept only if the route Worker read the manifest at the ETag the key
 * names: each Worker's isolate keeps its own copy, re-checked a minute
 * after it was read, so for a while after an upload the two can differ. A
 * request with `Cache-Control: no-cache` is searched, and its answer kept.
 */
async function forwardRoute(request: Request, env: Env): Promise<Response> {
  if (!env.ROUTE) return json({ error: "no route service configured" }, 503);
  const stats = current().stats;
  const failed = () => json({ error: "route search failed; try again" }, 503, { "Retry-After": "1" });
  const kept = request.method === "GET" ? await routeAnswerKey(new URL(request.url), env) : null;
  if (kept && !bypass(request)) {
    const hit = await fromRouteCache(kept.key, stats);
    if (hit) return hit;
  }
  try {
    const t0 = Date.now();
    const res = await env.ROUTE.fetch(request);
    // The route Worker answers every error itself, with CORS headers; a 5xx
    // without them is the runtime's (an isolate killed, say), not an answer.
    if (res.status >= 500 && !res.headers.has("Access-Control-Allow-Origin")) {
      console.error("route Worker failed", res.status, await res.text());
      return failed();
    }
    // Its Server-Timing, and the time from here: the service binding's hop
    // and the route Worker's whole answer, as this Worker waited for it.
    const headers = new Headers(res.headers);
    const searchedAt = headers.get(MANIFEST_ETAG);
    headers.delete(MANIFEST_ETAG);
    const forward = `forward;dur=${Date.now() - t0}`;
    headers.set("Server-Timing", [headers.get("Server-Timing"), ...(kept ? [`answer;desc="miss"`] : []), forward].filter(Boolean).join(", "));
    if (kept && res.status === 200 && searchedAt === kept.etag && res.body) {
      const [mine, copy] = res.body.tee();
      keep(caches.default.put(kept.key, new Response(copy, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ROUTE_ANSWER_TTL_S}` } })));
      return new Response(mine, { status: res.status, headers });
    }
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    console.error("route Worker failed", e);
    return failed();
  }
}

/** A route's answer from the answer cache, with its cost 0 and the cost of
 * the search that made it as `searched_cost`; null if there is none, or it
 * cannot be read (and the route is searched). */
async function fromRouteCache(key: string, stats: Stats): Promise<Response | null> {
  try {
    const cached = await caches.default.match(key);
    if (!cached) return null;
    // What forwardRoute put there: the route Worker's answer, whose cost is
    // what that search read; this one read nothing. The landing page shows
    // the search's (site/app.js, routeCost).
    const body = await cached.json<{ cost?: Record<string, number>; searched_cost?: Record<string, number> }>();
    if (body.cost) {
      body.searched_cost = body.cost;
      body.cost = { range_reads: 0, bytes: 0, rounds: 0 };
    }
    stats.answer = "hit";
    return json(body, 200, { "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`, "Server-Timing": serverTiming(stats) });
  } catch (e) {
    console.error("a kept route could not be read", e);
    return null;
  }
}

/** Where the answer cache keeps a route, and the manifest ETag it is kept
 * under: the manifest of the mode's files by key and ETag, then the route
 * asked for, as parseRoute reads it (so that 139.60 and 139.6 are one
 * point). Null for a request the route Worker refuses (parseRoute's errors,
 * or no manifest of the mode to read), which it answers itself. */
async function routeAnswerKey(url: URL, env: Env): Promise<{ key: string; etag: string } | null> {
  const input = parseRoute(url.searchParams);
  if ("error" in input) return null;
  const key = input.mode === "drive" ? env.ROUTE_DRIVE_MANIFEST : env.ROUTE_WALK_MANIFEST;
  if (!key) return null;
  const manifest = await loadManifest(env, key, routingManifest(input.mode)).catch(() => null);
  if (!manifest) return null;
  // A walk along a drive is kept under the drive manifest's ETag as well.
  let driveEtag: string | null = null;
  if (alongDrive(input) && env.ROUTE_DRIVE_MANIFEST) {
    const drive = await loadManifest(env, env.ROUTE_DRIVE_MANIFEST, routingManifest("drive")).catch(() => null);
    if (!drive) return null;
    driveEtag = drive.etag;
  }
  const etag = answerEtag(input, manifest.etag, driveEtag);
  const params = new URLSearchParams({
    mode: input.mode,
    points: input.points.map((p) => p.join(",")).join(";"),
    avoid: input.avoid.join(","),
    detail: input.detail ? "1" : "0",
  });
  return { key: `${ANSWER_ORIGIN}route/${encodeURIComponent(key)}/${encodeURIComponent(etag)}?${params}`, etag };
}

/** The places and POI collections, by id: what types= names in
 * /v1/autocomplete, which answers both. */
const AUTOCOMPLETE_TYPES: Record<string, Type> = { places: "place", "jp-pois": "poi" };

/** A collection's own endpoint, /v1/<id>, answered by its kind's handler. */
function ask(dataset: DatasetDef, request: IncomingRequest, url: URL, env: Env): Promise<Response> | Response {
  if (dataset.kind === "autocomplete") {
    const own = new URL(url);
    own.searchParams.set("types", AUTOCOMPLETE_TYPES[dataset.id]);
    own.searchParams.delete("file");
    return autocomplete(request, own, env);
  }
  if (dataset.kind === "postal") return jpPostal(url, env, json);
  if (dataset.kind === "address") return jpAddress(url, env, json);
  if (dataset.kind === "reverse") return jpReverse(url, env, json);
  return json({ error: `no handler for ${dataset.kind}` }, 500);
}

// What /v1/search asks when datasets= is not given: every collection a q
// is typed into, the postal codes only when q is digits.
// site/app.js names these itself, and tells digits the same way, when it
// asks for POIs near the map apart (search, there); change them together.
const SEARCH_DEFAULT = ["places", "jp-pois", "jp-address"];

/**
 * GET /v1/search?q=&limit=&datasets=: one q asked of several collections at
 * once, for a caller that wants every kind of answer in one request (a
 * server, a bot) rather than a box that completes as it is typed. Each
 * collection answers as its own endpoint does, under its id in `sections`,
 * with its own credits; nothing ranks one collection's answers against
 * another's, which is the caller's to decide.
 */
async function search(request: IncomingRequest, url: URL, env: Env): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) return json({ error: "q is required" }, 400);
  const asked = url.searchParams.get("datasets")?.split(",").map((s) => s.trim()).filter(Boolean);
  const digits = /^[\d\s〒\-‐‑–—−ー－]+$/.test(q.normalize("NFKC"));
  if (asked && asked.length > DATASETS.length) return json({ error: "datasets lists more entries than there are collections" }, 400);
  const ids = [...new Set(asked ?? [...SEARCH_DEFAULT, ...(digits ? ["jp-postal"] : [])])];
  const unknown = ids.filter((id) => !DATASETS.some((d) => d.id === id && d.kind !== "reverse"));
  if (unknown.length) return json({ error: `datasets cannot include ${unknown.join(", ")}` }, 400);
  const answers = await Promise.all(ids.map(async (id) => {
    const own = new URL(url);
    own.pathname = `/v1/${id}`;
    own.searchParams.delete("datasets");
    // Every id is one of DATASETS': the unknown were refused above.
    const res = await ask(DATASETS.find((d) => d.id === id)!, request, own, env);
    // The handlers answer JSON objects (json).
    return [id, { status: res.status, ...(await res.json<Record<string, unknown>>()) }];
  }));
  return json({ q, sections: Object.fromEntries(answers) }, 200, { "Cache-Control": "public, max-age=300" });
}

export default {
  async fetch(request, env, ctx) {
    return als.run({ stats: newStats(), ctx }, async () => {
      try {
        return await route(request, env);
      } catch (e) {
        if (e instanceof DatasetError) return json({ error: e.message }, e.status);
        console.error(e);
        return json({ error: messageOf(e) }, 500);
      }
    });
  },
} satisfies ExportedHandler<Env>;
