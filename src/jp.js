// Japan's postal codes and addresses: /v1/jp-postal and /v1/jp-address.
//
// Each is one mokuji file, named by a manifest of its own
// (JP_POSTAL_MANIFEST, JP_ADDRESS_MANIFEST), and read through the same
// chunk cache as the place names. The endpoints are named for the country
// because their data and their keys are Japan's: an address here is written
// prefecture first and normalized by `ja-address`, and a postal code is
// seven digits. Another country's would be an endpoint of its own.
//
// The files are built from the corpora the mokuji repository builds
// (demo/postal from Japan Post's table, demo/addresses from the Address Base
// Registry), as README.md, "Japan", says.

import { credits, DatasetError, loadManifest, manifestDataset, openListed } from "./dataset.js";
import { als, serverTiming } from "./read.js";
import { jaAddress } from "./vendor/mokuji/index.js";
import { fieldsOf, locate, precisionsOf, scaleOf } from "./reverse.js";

const Q_MAX = 100;
const LIMIT_DEFAULT = 10;
const LIMIT_MAX = 50;
const CLIENT_MAX_AGE_S = 300;
// A postal code is seven digits; what is typed around them is not part of it.
const CODE_MAX = 7;
const CODE_SEPARATORS = /[\s〒\-‐‑–—−ー－]/g;
// pos_level in the address file (abr.py town --pos-level): whose
// representative point a town was given.
const POSITION_FROM = ["self", "oaza_cho", "municipality"];
// The approximate search (fuzzy), as MokujiIndex.search options: the union
// of the query's bigrams, postings read for the rarest six alone, BM25 with
// b at its usual 0.75, and the municipality column as a prior. Against no
// length normalization, b 0.75 ranks a municipality typed alone (和光市)
// above the towns that repeat its name, 99.3% of 1,912 against 64.1%, and
// leaves recall of damaged addresses as it was (README.md, "/v1/jp-address").
const FUZZY = { any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" };

/** q and limit checked, or `{ error }`. */
export function parseJp(params) {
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

/** The digits of a postal code as typed (`100-0001`, `〒１００－０００１`), or
 * null when q is not one: anything but digits and separators is an address. */
export function postalDigits(q) {
  const digits = q.normalize("NFKC").replace(CODE_SEPARATORS, "");
  return /^\d+$/.test(digits) ? digits : null;
}

/**
 * `1-9-1` read as `1丁目9-1`: the first number of a block address written
 * with hyphens is most often its chome, and the file keys a town with a
 * chome by it (`丸の内1丁目`). Null when the address names its chome
 * already, or its first number is not followed by a hyphen and another. A
 * town with no chome is found as typed, so both are looked for (`lookup`).
 */
export function chomeReading(normalized) {
  if (normalized.includes("丁目")) return null;
  const m = /^(\D+)(\d+)-(?=\d)/u.exec(normalized);
  return m ? `${m[1]}${m[2]}丁目${normalized.slice(m[0].length)}` : null;
}

/**
 * The terms that begin with `normalized`, as many as `limit` documents, or,
 * when none does, the longest term that one of `readings` begins with: an
 * address typed past what the file keys (a block or lot number after the
 * town) finds its town. `match` is `exact` or `prefix` for the first, and
 * `within` for the second, since the place asked about lies within it.
 *
 * Every prefix of every reading is looked up at once; they fall in one or
 * two dictionary blocks, read together.
 */
async function lookup(index, normalized, limit, readings = []) {
  let entries = await index.prefix(normalized, limit);
  let within = false;
  if (!entries.length && readings.length) {
    const prefixes = [...new Set(readings.flatMap((r) => {
      const chars = Array.from(r);
      return chars.slice(1, -1).map((_, i) => chars.slice(0, i + 2).join(""));
    }))];
    const found = prefixes.length ? await index.exactMany(prefixes) : [];
    let longest = null;
    found.forEach((entry, i) => {
      if (entry && (!longest || prefixes[i].length > longest.text.length)) longest = { entry, text: prefixes[i] };
    });
    if (longest) {
      entries = [longest.entry];
      within = true;
    }
  }
  const postings = await index.postingsSpan(entries);
  const decoder = new TextDecoder();
  const hits = [];
  entries.forEach((entry, i) => {
    const term = decoder.decode(entry.term);
    for (const doc of postings[i].docs) {
      hits.push({ term, doc, match: within ? "within" : term === normalized ? "exact" : "prefix" });
    }
  });
  const shown = hits.slice(0, limit);
  const payloads = await index.payloadSpan(shown.map((h) => h.doc));
  return shown.map((h, i) => ({ ...h, payload: payloads[i] }));
}

/** The approximate index the address manifest lists under
 * `jp_address_fuzzy`, or null when it lists none. */
async function openFuzzy(env, key) {
  const { manifest } = await loadManifest(env, key);
  const entry = manifest.jp_address_fuzzy;
  if (!entry) return null;
  const index = await openListed(env, key, entry);
  if (index.tokenizerId !== "ja-address-bigram") {
    throw new DatasetError(503, `${entry.path} is tokenized by ${index.tokenizerId}, not ja-address-bigram`);
  }
  return index;
}

async function open(env, key) {
  const dataset = await manifestDataset(env, key, null);
  return { dataset, index: dataset.collection.segments[0] };
}

function body(input, normalized, results, dataset, extra = {}) {
  return {
    q: input.q,
    normalized,
    ...extra,
    results,
    ...credits(dataset),
    dataset: { name: dataset.name, version: dataset.version },
    cost: { range_reads: als.getStore().stats.reads },
  };
}

/**
 * GET /v1/jp-postal?q=&limit=: a postal code, or its first digits, to the
 * addresses it is for, or an address to its postal codes. One file holds
 * both keys of every record (mokuji demo/postal): the codes sort among the
 * digits and the addresses among the CJK, so neither direction's prefixes
 * reach into the other's.
 */
export async function jpPostal(url, env, json) {
  const input = parseJp(url.searchParams);
  if (input.error) return json({ error: input.error }, 400);
  if (!env.JP_POSTAL_MANIFEST) return json({ error: "no postal code manifest configured" }, 503);
  const digits = postalDigits(input.q);
  if (digits && digits.length > CODE_MAX) return json({ error: `a postal code has ${CODE_MAX} digits` }, 400);
  const { dataset, index } = await open(env, env.JP_POSTAL_MANIFEST);
  // The file's keys are written as Japan Post writes them (its tokenizer,
  // space-split, normalizes nothing), with no space inside an address.
  const normalized = digits ?? input.q.replace(/\s+/g, "");
  const hits = await lookup(index, normalized, input.limit, digits ? [] : [normalized]);
  const results = hits.map((h) => {
    const [code, address] = h.payload.split("|");
    return { code, address, match: h.match };
  });
  return answer(json, body(input, normalized, results, dataset, { by: digits ? "code" : "address" }));
}

/**
 * GET /v1/jp-address?q=&limit=: the towns (町字) and municipalities of the
 * Address Base Registry an address begins, or that begin it, with a
 * representative point each; failing both, the towns most like it. The
 * address is normalized by the file's tokenizer, `ja-address`, so `一丁目`,
 * `1丁目` and `１丁目` are one key, and so are `丸ノ内` and `丸の内`.
 */
export async function jpAddress(url, env, json) {
  const input = parseJp(url.searchParams);
  if (input.error) return json({ error: input.error }, 400);
  if (!env.JP_ADDRESS_MANIFEST) return json({ error: "no address manifest configured" }, 503);
  // Opened beside the exact file, though only a query neither reading finds
  // reads it: opening is what a new isolate waits for.
  const fuzzyFile = openFuzzy(env, env.JP_ADDRESS_MANIFEST);
  fuzzyFile.catch(() => {});
  const { dataset, index } = await open(env, env.JP_ADDRESS_MANIFEST);
  const normalized = index.normalize(input.q);
  const chome = chomeReading(normalized);
  const level = index.column("pos_level");
  const point = (payload, levelOf) => {
    const [lon, lat] = payload ? payload.split(",").map(Number) : [null, null];
    // Whose point lat and lon are: the town's own, its 大字・町's, or its
    // municipality's, for a town the registry has no point for.
    return { lat, lon, position_from: lat === null ? null : POSITION_FROM[levelOf] ?? null };
  };
  const hits = await lookup(index, normalized, input.limit, [normalized, ...(chome ? [chome] : [])]);
  let results = hits.map((h) => ({ address: h.term, ...point(h.payload, level?.values[h.doc]), match: h.match }));

  const fuzzy = results.length ? null : await fuzzyFile;
  if (fuzzy) {
    // The file's tokenizer, ja-address-bigram, normalizes q and cuts it into
    // bigrams; the ranking is mokuji search's (mokuji demo/fuzzy).
    const found = (await fuzzy.search(input.q, { ...FUZZY, limit: input.limit })).results;
    // The approximate file writes each address as the registry spells it,
    // with its point; its key in the exact file says whose point it is.
    const shown = found.map((f) => {
      const cut = f.payload.lastIndexOf("|");
      return { address: index.normalize(f.payload.slice(0, cut)), payload: f.payload.slice(cut + 1), score: f.score };
    });
    const keys = await index.exactMany(shown.map((s) => s.address));
    results = shown.map((s, i) => ({
      address: s.address,
      ...point(s.payload, keys[i]?.postingsLength <= 1 ? level?.values[index.implied(keys[i]).docs[0]] : undefined),
      match: "fuzzy",
      score: s.score === null ? null : Math.round(s.score * 1000) / 1000,
    }));
  }
  return answer(json, body(input, normalized, results, dataset));
}

/** lat, lon and geometry= checked, or `{ error }`. */
export function parseReverse(params) {
  const number = (name, max) => {
    const raw = params.get(name)?.trim();
    if (!raw) return { error: `${name} is required` };
    const value = Number(raw);
    if (!/^-?\d+(\.\d+)?$/.test(raw) || Math.abs(value) > max) return { error: `${name} must be a number from -${max} to ${max}` };
    return { value };
  };
  const lat = number("lat", 90);
  if (lat.error) return lat;
  const lon = number("lon", 180);
  if (lon.error) return lon;
  const g = params.get("geometry");
  if (g !== null && !["", "0", "1", "true", "false"].includes(g)) return { error: "geometry must be 1 or 0" };
  return { lat: lat.value, lon: lon.value, geometry: g === "" || g === "1" || g === "true" };
}

/**
 * A 町丁目 as /v1/jp-reverse answers it, from the fields of its payload
 * (covering.py --payload-fields), written as /v1/jp-address writes an
 * address, so the one's answer is the other's key.
 *
 * `address` is the Address Base Registry's for the area, when link.py
 * matched the area's name to exactly one of its 町字 (LINKED_ADDRESS), and
 * otherwise the census's names joined, with the municipality as the registry
 * writes it, 郡 included (MUNICIPALITY), both normalized by `ja-address`, so
 * `四丁目` is `4丁目`. `address_from` says which. A file without the fields
 * answers with its label as it is.
 */
export function reverseResult(label, fields, normalize) {
  if (!fields) return { address: label };
  const values = label.split("\x1f");
  const f = Object.fromEntries(fields.map((name, i) => [name, values[i] ?? ""]));
  const prefecture = f.PREF_NAME;
  const municipality = normalize(f.MUNICIPALITY);
  const head = normalize(prefecture + f.MUNICIPALITY);
  const linked = f.LINKED_ADDRESS || null;
  const address = linked ?? normalize(prefecture + f.MUNICIPALITY + f.S_NAME);
  return {
    address,
    address_from: linked ? "registry" : "census",
    prefecture,
    municipality,
    // What follows the municipality, as `address` writes it.
    area: address.startsWith(head) ? address.slice(head.length) : normalize(f.S_NAME),
    // The census's: its PREF and CITY, which are the first five digits of
    // the registry's lg_code, and its KEY_CODE for the small area.
    municipality_code: f.KEY_CODE.slice(0, 5),
    area_code: f.KEY_CODE,
  };
}

/**
 * GET /v1/jp-reverse?lat=&lon=&geometry=: the 町丁目 holding a point, from
 * the census's small-area boundaries (令和2年国勢調査 小地域境界), named as
 * reverseResult says. None when the point is in no 町丁目: at sea, in a lake
 * the census draws apart, or outside Japan. `geometry=1` adds the polygon,
 * as the rings the point was tested against.
 */
export async function jpReverse(url, env, json) {
  const input = parseReverse(url.searchParams);
  if (input.error) return json({ error: input.error }, 400);
  if (!env.JP_REVERSE_MANIFEST) return json({ error: "no reverse geocoding manifest configured" }, 503);
  const { dataset, index } = await open(env, env.JP_REVERSE_MANIFEST);
  const precisions = precisionsOf(index);
  const scale = scaleOf(index);
  if (!precisions || !scale) {
    throw new DatasetError(503, `${dataset.segments[0]} does not say its geohash precisions and geometry scale`);
  }
  const fields = fieldsOf(index);
  const found = await locate(index, input.lat, input.lon, precisions, scale);
  const results = found.inside.map((c) => ({
    ...reverseResult(c.label, fields, jaAddress),
    // Even-odd rings, [lon, lat], holes and islands alike: GeoJSON's
    // polygons say which ring is a hole, and the census does not.
    ...(input.geometry ? { rings: c.rings } : {}),
  }));
  return answer(json, {
    lat: input.lat,
    lon: input.lon,
    cell: found.cell,
    results,
    candidates: found.candidates,
    ...credits(dataset),
    dataset: { name: dataset.name, version: dataset.version },
    cost: { range_reads: als.getStore().stats.reads },
  });
}

/** The answer, with the headers every answer of the API has (`json`). */
function answer(json, value) {
  const stats = als.getStore().stats;
  return json(value, 200, { "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`, "Server-Timing": serverTiming(stats) });
}
