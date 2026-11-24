// Japan's postal codes, addresses and 町丁目: /v1/jp-postal, /v1/jp-address
// and /v1/jp-reverse.
//
// Each reads the files its manifest names (JP_POSTAL_MANIFEST,
// JP_ADDRESS_MANIFEST, JP_REVERSE_MANIFEST) through the chunk cache, and asks
// them as @reearth/places does (packages/places/src/jp.ts), which a page or
// an app can also do itself, with the same files. What is here is the HTTP:
// what was typed, checked; the credits; and the cache headers.

import type { MokujiIndex } from "mokuji";
import { credits, DatasetError, loadManifest, manifestDataset, openListed } from "./dataset.ts";
import type { ManifestDataset } from "./dataset.ts";
import { current, serverTiming } from "./read.ts";
import { address, postal, reverse } from "@reearth/places/jp";
import type { AddressResult, PostalResult, Refused, ReverseAnswer } from "@reearth/places/jp";
import type { Credits } from "@reearth/places/open";
import type { Json } from "./index.ts";

/** q and limit, as /v1/jp-postal and /v1/jp-address take them. */
export interface JpInput {
  q: string;
  limit: number;
}

/** A point, as /v1/jp-reverse takes it. */
export interface ReverseInput {
  lat: number;
  lon: number;
  geometry: boolean;
}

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

/** What /v1/jp-reverse answers. */
export type ReverseBody = Credits & Described & ReverseAnswer & { lat: number; lon: number };

const Q_MAX = 100;
const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 50;
const CLIENT_MAX_AGE_S = 300;

/** q and limit checked, or `{ error }`. */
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
  return { q, limit };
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
 * address to its postal codes (@reearth/places postal). */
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
 * (@reearth/places address). */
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
  const found = await address(index, fuzzyFile, input.q, input.limit);
  return answer(json, body(input, found.normalized, found.results, dataset));
}

/** lat, lon and geometry= checked, or `{ error }`. */
export function parseReverse(params: URLSearchParams): ReverseInput | Refused {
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
  const g = params.get("geometry");
  if (g !== null && !["", "0", "1", "true", "false"].includes(g)) return { error: "geometry must be 1 or 0" };
  return { lat: lat.value, lon: lon.value, geometry: g === "" || g === "1" || g === "true" };
}

/** GET /v1/jp-reverse?lat=&lon=&geometry=: the 町丁目 holding a point
 * (@reearth/places reverse). */
export async function jpReverse(url: URL, env: Env, json: Json): Promise<Response> {
  const input = parseReverse(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  if (!env.JP_REVERSE_MANIFEST) return json({ error: "no reverse geocoding manifest configured" }, 503);
  const { dataset, index } = await open(env, env.JP_REVERSE_MANIFEST);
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

/** The answer, with the headers every answer of the API has (`json`). */
function answer(json: Json, value: PostalBody | AddressBody | ReverseBody): Response {
  const stats = current().stats;
  return json(value, 200, { "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`, "Server-Timing": serverTiming(stats) });
}
