// GET /v1/places/near?lat=&lon=&limit=&lang=: the populated places nearest a
// point, anywhere, from the near file the places manifest lists under
// places_near (pipeline/build.py, "near"), asked as @reearth/whereabouts does
// (packages/whereabouts/src/nearby.ts). What is here is the HTTP: the point
// checked, the names in the language asked for, and the credits.

import { DatasetError, displayName, loadManifest, messageOf, openListed } from "./dataset.ts";
import { current, serverTiming } from "./read.ts";
import { NEARBY_LIMIT_MAX, nearby, nearbyFile } from "@reearth/whereabouts/internal/nearby";
import type { NearbyPlace } from "@reearth/whereabouts/internal/nearby";
import type { Refused } from "@reearth/whereabouts/internal/jp";
import { withFile } from "@reearth/whereabouts/internal/open";
import type { Credits } from "@reearth/whereabouts/internal/open";
import { acceptLanguage, parseLang } from "./lang.ts";
import type { Json } from "./http.ts";

const LIMIT_DEFAULT = 10;
const CLIENT_MAX_AGE_S = 300;

/** What /v1/places/near takes, checked (parseNear). */
export interface NearInput {
  lat: number;
  lon: number;
  limit: number;
  lang: string | null;
}

/** One place of the answer. */
export interface NearResult {
  source: string | null;
  name: string;
  name_default: string;
  name_lang: string | null;
  lat: number;
  lon: number;
  distance_m: number;
  population: number;
  country: string | null;
  wikidata?: string;
}

/** What /v1/places/near answers. */
export type NearBody = Credits & {
  lat: number;
  lon: number;
  results: NearResult[];
  lang: string | null;
  dataset: { name: string; version: string };
  cost: { range_reads: number };
};

/** lat, lon, limit and lang checked, or `{ error }`. */
export function parseNear(params: URLSearchParams): NearInput | Refused {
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
  let limit = LIMIT_DEFAULT;
  if (params.has("limit")) {
    limit = Number(params.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > NEARBY_LIMIT_MAX) return { error: `limit must be an integer from 1 to ${NEARBY_LIMIT_MAX}` };
  }
  const lang = parseLang(params);
  if (lang && typeof lang === "object") return lang;
  return { lat: lat.value, lon: lon.value, limit, lang };
}

export async function placesNear(request: Request, url: URL, env: Env, json: Json): Promise<Response> {
  const input = parseNear(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  if (!env.PLACES_MANIFEST) return json({ error: "no manifest configured" }, 503);
  const { manifest } = await loadManifest(env, env.PLACES_MANIFEST);
  const entry = manifest.places_near;
  if (!entry) return json({ error: "the places collection has no near file" }, 503);
  const index = await openListed(env, env.PLACES_MANIFEST, entry);
  let file;
  try {
    file = nearbyFile(entry, index);
  } catch (e) {
    throw new DatasetError(503, messageOf(e));
  }
  const lang = input.lang ?? acceptLanguage(request.headers.get("Accept-Language"));
  const found = await nearby(file, input, input.limit);
  const value: NearBody = {
    lat: input.lat,
    lon: input.lon,
    results: found.map((p) => shown(p, lang)),
    lang,
    ...withFile({ attribution: [], license: [] }, index),
    dataset: { name: env.PLACES_MANIFEST, version: String(manifest.generation) },
    cost: { range_reads: current().stats.reads },
  };
  return json(value, 200, {
    "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`,
    "Server-Timing": serverTiming(current().stats),
    ...(input.lang ? {} : { Vary: "Accept-Language" }),
  });
}

/** A place as the answer gives it: `name` in the language asked for, when it
 * has a name in it, as /v1/places gives it. */
function shown(p: NearbyPlace, lang: string | null): NearResult {
  const s = displayName(p, lang);
  return {
    source: p.source, name: s.name, name_default: p.name, name_lang: s.lang, lat: p.lat, lon: p.lon,
    distance_m: Math.round(p.distance_m),
    population: p.population,
    country: p.country ?? null,
    ...(p.wikidata ? { wikidata: p.wikidata } : {}),
  };
}
