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

import { manifestDataset, credits } from "./dataset.js";
import { als, serverTiming } from "./read.js";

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
 * GET /v1/jp-address?q=&limit=: the towns (町字) of the Address Base
 * Registry an address begins, or that begin it, with a representative point
 * each. The address is normalized by the file's tokenizer, `ja-address`, so
 * `一丁目`, `1丁目` and `１丁目` are one key.
 */
export async function jpAddress(url, env, json) {
  const input = parseJp(url.searchParams);
  if (input.error) return json({ error: input.error }, 400);
  if (!env.JP_ADDRESS_MANIFEST) return json({ error: "no address manifest configured" }, 503);
  const { dataset, index } = await open(env, env.JP_ADDRESS_MANIFEST);
  const normalized = index.normalize(input.q);
  const chome = chomeReading(normalized);
  const hits = await lookup(index, normalized, input.limit, [normalized, ...(chome ? [chome] : [])]);
  const level = index.column("pos_level");
  const results = hits.map((h) => {
    const [lon, lat] = h.payload ? h.payload.split(",").map(Number) : [null, null];
    return {
      address: h.term,
      lat,
      lon,
      // Whose point lat and lon are: the town's own, its 大字・町's, or its
      // municipality's, for a town the registry has no point for.
      position_from: lat === null ? null : POSITION_FROM[level?.values[h.doc]] ?? null,
      match: h.match,
    };
  });
  return answer(json, body(input, normalized, results, dataset));
}

/** The answer, with the headers every answer of the API has (`json`). */
function answer(json, value) {
  const stats = als.getStore().stats;
  return json(value, 200, { "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`, "Server-Timing": serverTiming(stats) });
}
