// Re:Earth Places API.
//
// Both reading paths go through the same chunk cache (read.js):
//
//   GET /                     a page for trying the API in a browser (page.js)
//   GET /files/<key>          the file itself, with Range support; what a
//                             browser running mokuji.js reads directly
//   GET /v1/autocomplete      the mokuji reader run inside the Worker, over
//                             the collection PLACES_MANIFEST names
//   POST /v1/_warm            fills the chunk cache (warm.js); off by default
//
// src/vendor/mokuji/ is js/dist/ of @reearth/mokuji from the mokuji repository
// at 755f7ff (reearth/mokuji#7), kept verbatim. It is vendored rather than a
// git dependency because the mokuji repository is private for now.

import { complete, credits, DatasetError, displayName, fileDataset, loadManifest, manifestDataset } from "./dataset.js";
import { recordDemand } from "./demand.js";
import { als, head, IMMUTABLE, keep, newStats, parseRange, readRange, serverTiming } from "./read.js";
import { page } from "./page.js";
import { warm } from "./warm.js";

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
const ANSWER_ORIGIN = "https://places.reearth.land/__answer/";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Server-Timing, ETag",
  "Access-Control-Max-Age": "86400",
};

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

async function files(request, env, key) {
  const stats = als.getStore().stats;
  const meta = await head(env, key);
  if (!meta) return json({ error: "not found" }, 404);

  const common = {
    ...CORS,
    "Content-Type": "application/octet-stream",
    "Cache-Control": IMMUTABLE,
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
export function parseAutocomplete(params) {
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

  let countries = null;
  const raw = params.get("countries");
  if (raw) {
    countries = [...new Set(raw.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean))].sort();
    if (countries.length > COUNTRIES_MAX || !countries.every((c) => /^[A-Z]{2}$/.test(c))) {
      return { error: `countries must be up to ${COUNTRIES_MAX} ISO 3166-1 alpha-2 codes, comma separated` };
    }
    if (countries.length === 0) countries = null;
  }

  let lang = null;
  if (params.get("lang")?.trim()) {
    const raw = params.get("lang").trim();
    if (!BCP47.test(raw)) return { error: "lang must be a BCP 47 language tag, such as ja or en-GB" };
    lang = langOf(raw);
  }

  // A bias, not a filter: places in these countries rank higher, places
  // elsewhere still appear. Never inferred from the request.
  let prefer = null;
  if (params.get("prefer")) {
    prefer = [...new Set(params.get("prefer").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean))];
    if (prefer.length > PREFER_MAX || !prefer.every((c) => /^[A-Z]{2}$/.test(c))) {
      return { error: `prefer must be up to ${PREFER_MAX} ISO 3166-1 alpha-2 codes, comma separated` };
    }
    if (prefer.length === 0) prefer = null;
  }

  return { q, limit, countries, prefer, lang, file: params.get("file") || null };
}

/** The language a BCP 47 tag asks names in: its primary subtag, lowercased,
 * except for Chinese, which the files have in two scripts: `zh-Hans` and
 * `zh-Hant` by the script subtag, else by region (CN, SG and MY write
 * Simplified, TW, HK and MO Traditional), and plain `zh` is `zh-Hans`, the
 * script most readers of Chinese use. */
export function langOf(tag) {
  const [primary, ...rest] = tag.trim().split("-");
  const base = primary.toLowerCase();
  if (base !== "zh") return base;
  const script = rest.find((p) => /^[A-Za-z]{4}$/.test(p))?.toLowerCase();
  if (script === "hans" || script === "hant") return script === "hans" ? "zh-Hans" : "zh-Hant";
  const region = rest.find((p) => /^[A-Za-z]{2}$/.test(p))?.toUpperCase();
  return HANT_REGIONS.includes(region) ? "zh-Hant" : "zh-Hans";
}

/** The language to show names in when lang= is not given: the first entry of
 * Accept-Language, by weight, whose language (langOf) the files have names in;
 * or null, for the display name. */
export function acceptLanguage(header) {
  const entries = (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)).find(Boolean);
      const t = tag.trim();
      return { lang: t && t !== "*" ? langOf(t) : null, q: q ? Number(q[1]) : 1, i };
    })
    .filter((e) => e.lang && e.q > 0)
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
function answerKey(manifest, etag, { q, limit, countries, prefer }, lang) {
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (countries) params.set("countries", countries.join(","));
  if (prefer) params.set("prefer", prefer.join(","));
  if (lang) params.set("lang", lang);
  return `${ANSWER_ORIGIN}${encodeURIComponent(manifest)}/${encodeURIComponent(etag)}?${params}`;
}

/** A request that asks not to be answered from a cache: `Cache-Control:
 * no-cache` or `no-store`, as a browser sends on a hard reload and a
 * measurement sends to see the read path. */
function bypass(request) {
  return /\bno-(cache|store)\b/i.test(request.headers.get("Cache-Control") ?? "");
}

function answer(body, input, stats) {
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

async function autocomplete(request, url, env) {
  const stats = als.getStore().stats;
  const input = parseAutocomplete(url.searchParams);
  if (input.error) return json({ error: input.error }, 400);
  const { q, limit, countries, prefer, file } = input;
  const lang = input.lang ?? acceptLanguage(request.headers.get("Accept-Language"));

  let dataset;
  let cacheKey = null;
  if (file) {
    // Measurement: one file by key, as the measurement build took it.
    dataset = await fileDataset(env, file);
    if (!dataset) return json({ error: "file not found" }, 404);
  } else {
    if (!env.PLACES_MANIFEST) return json({ error: "no manifest configured" }, 503);
    const { etag } = await loadManifest(env, env.PLACES_MANIFEST);
    cacheKey = answerKey(env.PLACES_MANIFEST, etag, input, lang);
    if (!bypass(request)) {
      const cached = await caches.default.match(cacheKey);
      if (cached) return fromCache(request, env, cached, input, stats);
    }
    dataset = await manifestDataset(env, env.PLACES_MANIFEST, countries);
  }

  const r = await complete(dataset, q, limit, { countries: file ? null : countries, prefer: file ? null : prefer });
  const segments = dataset.segments;
  recordDemand(env, request, {
    dataset: dataset.name,
    version: dataset.version,
    normalized: r.normalized,
    countries: file ? null : countries,
    fromTable: r.fromTable,
    limit,
    results: r.places.length,
    stats,
  });

  const body = JSON.stringify(
    {
      q,
      normalized: r.normalized,
      // `name` in the language asked for, when the place has a name in it;
      // `name_default` is the display name either way.
      results: r.places.map((p) => {
        const shown = displayName(p, lang);
        return {
          source: p.source,
          name: shown.name,
          name_default: p.name,
          name_lang: shown.lang,
          lat: p.lat,
          lon: p.lon,
          population: p.population,
          match: p.match,
          segment: p.segment,
        };
      }),
      lang,
      // The preferred countries the bias was applied for: those with a country file.
      prefer: r.prefer,
      ...credits(dataset),
      // `planet` when the planet answered for the segments.
      dataset: { name: dataset.name, version: dataset.version, segments, ...(r.planet ? { planet: dataset.planet.path } : {}) },
      cost: { range_reads: stats.reads },
    }
  );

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
            "X-Answer-From": r.fromTable ? "table" : "dictionary",
          },
        })
      )
    );
  }
  return answer(body, input, stats);
}

/** An answer from the answer cache: no file opened and no range read, so
 * `cost.range_reads` is 0. It is demand like any other, and recorded so. */
async function fromCache(request, env, cached, input, stats) {
  stats.answer = "hit";
  const body = await cached.json();
  body.cost = { range_reads: 0 };
  recordDemand(env, request, {
    dataset: body.dataset.name,
    version: body.dataset.version,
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

async function route(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/v1/_warm") return warm(request, env, json);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, { Allow: "GET, HEAD, OPTIONS" });
  }
  if (url.pathname.startsWith("/files/")) {
    const key = decodeURIComponent(url.pathname.slice("/files/".length));
    if (!key) return json({ error: "not found" }, 404);
    return files(request, env, key);
  }
  if (url.pathname === "/v1/autocomplete") return autocomplete(request, url, env);
  if (url.pathname === "/") return page(request);
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    return als.run({ stats: newStats(), ctx }, async () => {
      try {
        return await route(request, env);
      } catch (e) {
        if (e instanceof DatasetError) return json({ error: e.message }, e.status);
        console.error(e);
        return json({ error: String(e?.message ?? e) }, 500);
      }
    });
  },
};
