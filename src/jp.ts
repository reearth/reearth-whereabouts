// Japan's postal codes, addresses and 町丁目: /v1/jp-postal, /v1/jp-address
// and /v1/jp-reverse.
//
// Each reads the files its manifest names (JP_POSTAL_MANIFEST,
// JP_ADDRESS_MANIFEST, JP_REVERSE_MANIFEST) through the chunk cache, and asks
// them as @reearth/whereabouts does (packages/whereabouts/src/jp.ts), which a page or
// an app can also do itself, with the same files. What is here is the HTTP:
// what was typed, checked; the credits; and the cache headers.

import type { MokujiIndex } from "mokuji";
import { credits, DatasetError, loadManifest, manifestDataset, openListed } from "./dataset.ts";
import type { ManifestDataset } from "./dataset.ts";
import { current, serverTiming } from "./read.ts";
import { address, postal, reverse, reverseArea } from "@reearth/whereabouts/internal/jp";
import type { AddressOrder, AddressResult, AreaAnswer, GeometryOption, PostalResult, Refused, ReverseAnswer } from "@reearth/whereabouts/internal/jp";
import { withFile } from "@reearth/whereabouts/internal/open";
import type { Credits } from "@reearth/whereabouts/internal/open";
import type { Json } from "./index.ts";

/** q and limit, as /v1/jp-postal and /v1/jp-address take them, and
 * jp-address's order. */
export interface JpInput {
  q: string;
  limit: number;
  order: AddressOrder;
}

/** What /v1/jp-reverse takes: a point, or an address or a code, and how to
 * give the polygons. */
export type ReverseInput =
  | { lat: number; lon: number; geometry: GeometryOption }
  | { address: string; limit: number; geometry: GeometryOption }
  | { area_code: string; limit: number; geometry: GeometryOption };

/** Which dataset answered, as every answer here says. */
interface Described {
  dataset: { name: string; version: string };
  cost: { range_reads: number };
}

/** What /v1/jp-postal and /v1/jp-address answer. */
export type JpAnswer<R> = Credits & Described & {
  q: string;
  normalized: string;
  by?: "code" | "address";
  results: R[];
};
export type PostalBody = JpAnswer<PostalResult>;
export type AddressBody = JpAnswer<AddressResult>;

/** What /v1/jp-reverse answers for a point. */
export type ReverseBody = Credits & Described & ReverseAnswer & { lat: number; lon: number };

/** What /v1/jp-reverse answers for an address or a code. */
export type AreaBody = Credits & Described & AreaAnswer & ({ address: string } | { area_code: string });

const Q_MAX = 100;
const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 50;
// /v1/jp-reverse?address=: a town is one census area or a few (8 or fewer
// for 99% of them), and one linked to the areas of its 大字 can have a
// hundred.
const AREA_LIMIT_DEFAULT = 50;
const AREA_LIMIT_MAX = 200;
const CLIENT_MAX_AGE_S = 300;

/** q, limit and order checked, or `{ error }`. */
export function parseJp(params: URLSearchParams): JpInput | Refused {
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
  const order = params.get("order") ?? "address";
  if (order !== "address" && order !== "households") return { error: "order must be address or households" };
  return { q, limit, order };
}

/** The approximate index the address manifest lists under
 * `jp_address_fuzzy`, or null when it lists none. */
async function openFuzzy(env: Env, key: string): Promise<MokujiIndex | null> {
  const { manifest } = await loadManifest(env, key);
  const entry = manifest.jp_address_fuzzy;
  if (!entry) return null;
  const index = await openListed(env, key, entry);
  if (index.tokenizerId !== "ja-address-bigram") {
    throw new DatasetError(503, `${entry.path} is tokenized by ${index.tokenizerId}, not ja-address-bigram`);
  }
  return index;
}

async function open(env: Env, key: string): Promise<{ dataset: ManifestDataset; index: MokujiIndex }> {
  const dataset = await manifestDataset(env, key, null);
  return { dataset, index: dataset.collection.segments[0] };
}

function body<R>(
  input: JpInput,
  normalized: string,
  results: R[],
  dataset: ManifestDataset,
  extra: { by?: "code" | "address" } = {},
): JpAnswer<R> {
  return {
    q: input.q,
    normalized,
    ...extra,
    results,
    ...credits(dataset),
    dataset: { name: dataset.name, version: dataset.version },
    cost: { range_reads: current().stats.reads },
  };
}

/** GET /v1/jp-postal?q=&limit=: a postal code to its addresses, or an
 * address to its postal codes (@reearth/whereabouts postal). */
export async function jpPostal(url: URL, env: Env, json: Json): Promise<Response> {
  const input = parseJp(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  if (!env.JP_POSTAL_MANIFEST) return json({ error: "no postal code manifest configured" }, 503);
  const { dataset, index } = await open(env, env.JP_POSTAL_MANIFEST);
  const found = await postal(index, input.q, input.limit);
  if ("error" in found) return json({ error: found.error }, 400);
  return answer(json, body(input, found.normalized, found.results, dataset, { by: found.by }));
}

/** GET /v1/jp-address?q=&limit=: the towns (町字) and municipalities an
 * address begins, or that begin it, failing both the towns most like it
 * (@reearth/whereabouts address). */
export async function jpAddress(url: URL, env: Env, json: Json): Promise<Response> {
  const input = parseJp(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  if (!env.JP_ADDRESS_MANIFEST) return json({ error: "no address manifest configured" }, 503);
  // Opened beside the exact file, though only a query neither reading finds
  // reads it: opening is what a new isolate waits for.
  const fuzzyFile = openFuzzy(env, env.JP_ADDRESS_MANIFEST);
  fuzzyFile.catch(() => {});
  const { dataset, index } = await open(env, env.JP_ADDRESS_MANIFEST);
  // A promise of null is no file, as null is: address awaits it and reads it
  // only when it is a file, though its type does not say a promise may hold null.
  const found = await address(index, fuzzyFile, input.q, input.limit, { order: input.order });
  return answer(json, body(input, found.normalized, found.results, dataset));
}

/** A point (lat, lon) or an address or an area code, and geometry= and
 * limit=, checked, or `{ error }`. */
export function parseReverse(params: URLSearchParams): ReverseInput | Refused {
  const g = params.get("geometry");
  if (g !== null && !["", "0", "1", "true", "false", "rings", "geojson"].includes(g)) {
    return { error: "geometry must be 1 (or rings), geojson, or 0" };
  }
  const geometry: GeometryOption = g === "geojson" ? "geojson" : g === "" || g === "1" || g === "true" || g === "rings";
  const by = ["address", "area_code"].filter((name) => params.has(name));
  if (by.length) {
    if (by.length > 1 || params.has("lat") || params.has("lon")) return { error: "ask by one of lat and lon, address, or area_code" };
    let limit = AREA_LIMIT_DEFAULT;
    if (params.has("limit")) {
      limit = Number(params.get("limit"));
      if (!Number.isInteger(limit) || limit < 1 || limit > AREA_LIMIT_MAX) return { error: `limit must be an integer from 1 to ${AREA_LIMIT_MAX}` };
    }
    const value = (params.get(by[0]) ?? "").trim();
    if (!value) return { error: `${by[0]} is empty` };
    // area_code may be many codes, comma-separated (reverseArea, CODES_MAX).
    if (by[0] === "address" && Array.from(value).length > Q_MAX) return { error: `${by[0]} is longer than ${Q_MAX} characters` };
    return by[0] === "address" ? { address: value, limit, geometry } : { area_code: value, limit, geometry };
  }
  const number = (name: string, max: number): { value: number } | Refused => {
    const raw = params.get(name)?.trim();
    if (!raw) return { error: `${name} is required` };
    const value = Number(raw);
    if (!/^-?\d+(\.\d+)?$/.test(raw) || Math.abs(value) > max) return { error: `${name} must be a number from -${max} to ${max}` };
    return { value };
  };
  const lat = number("lat", 90);
  if ("error" in lat) return lat;
  const lon = number("lon", 180);
  if ("error" in lon) return lon;
  return { lat: lat.value, lon: lon.value, geometry };
}

/** GET /v1/jp-reverse?lat=&lon=&geometry=: the 町丁目 holding a point
 * (@reearth/whereabouts reverse); with address= or area_code= instead, the
 * polygons of an address or a code (@reearth/whereabouts reverseArea). */
export async function jpReverse(url: URL, env: Env, json: Json): Promise<Response> {
  const input = parseReverse(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  if (!env.JP_REVERSE_MANIFEST) return json({ error: "no reverse geocoding manifest configured" }, 503);
  const { dataset, index } = await open(env, env.JP_REVERSE_MANIFEST);
  if (!("lat" in input)) return jpArea(input, env, json, dataset, index);
  const found = await reverse(index, input.lat, input.lon, { geometry: input.geometry });
  if ("error" in found) throw new DatasetError(503, `${dataset.segments[0]}: ${found.error}`);
  const value: ReverseBody = {
    lat: input.lat,
    lon: input.lon,
    cell: found.cell,
    results: found.results,
    candidates: found.candidates,
    ...credits(dataset),
    dataset: { name: dataset.name, version: dataset.version },
    cost: { range_reads: current().stats.reads },
  };
  return answer(json, value);
}

/** /v1/jp-reverse?address= or ?area_code=: the 町丁目 file and the
 * municipality file the manifest lists under jp_reverse_municipalities,
 * asked by reverseArea. A build without the municipality file answers
 * areas alone. */
async function jpArea(
  input: Exclude<ReverseInput, { lat: number }>,
  env: Env,
  json: Json,
  dataset: ManifestDataset,
  index: MokujiIndex,
): Promise<Response> {
  const { manifest } = await loadManifest(env, env.JP_REVERSE_MANIFEST);
  const listed = manifest.jp_reverse_municipalities;
  const municipalities = listed ? await openListed(env, env.JP_REVERSE_MANIFEST, listed) : null;
  const query = "address" in input ? { address: input.address } : { code: input.area_code };
  const found = await reverseArea(index, municipalities, query, { geometry: input.geometry, limit: input.limit });
  if ("error" in found) {
    if ("file" in found) throw new DatasetError(503, `${dataset.segments[0]}: ${found.error}`);
    return json({ error: found.error }, 400);
  }
  const credited = found.results.some((r) => r.level !== "area") && municipalities ? withFile(credits(dataset), municipalities) : credits(dataset);
  const value: AreaBody = {
    ...("address" in input ? { address: input.address } : { area_code: input.area_code }),
    ...found,
    ...credited,
    dataset: { name: dataset.name, version: dataset.version },
    cost: { range_reads: current().stats.reads },
  };
  return answer(json, value);
}

/** The answer, with the headers every answer of the API has (`json`). */
function answer(json: Json, value: PostalBody | AddressBody | ReverseBody | AreaBody): Response {
  const stats = current().stats;
  return json(value, 200, { "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`, "Server-Timing": serverTiming(stats) });
}
