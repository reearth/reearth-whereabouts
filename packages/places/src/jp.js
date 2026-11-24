// Japan's postal codes, addresses and 町丁目, asked of their files: what
// /v1/jp-postal, /v1/jp-address and /v1/jp-reverse answer, and what a page
// or an app answers by itself with the same files (open.js), online or with
// the files on disk.
//
// Each function takes the opened files (mokuji's MokujiIndex) and returns the
// answer, and leaves checking what was typed, credits and caching to the
// caller.

import { jaAddress } from "mokuji";
import { fieldsOf, locate, precisionsOf, scaleOf } from "./reverse.js";

// A postal code is seven digits; what is typed around them is not part of it.
export const CODE_MAX = 7;
const CODE_SEPARATORS = /[\s〒\-‐‑–—−ー－]/g;
// pos_level in the address file (sources/jp-abr/corpus.py town --pos-level):
// whose representative point a town was given.
const POSITION_FROM = ["self", "oaza_cho", "municipality"];
// The approximate search (fuzzy), as MokujiIndex.search options: the union
// of the query's bigrams, postings read for the rarest six alone, BM25 with
// b at its usual 0.75, and the municipality column as a prior. Against no
// length normalization, b 0.75 ranks a municipality typed alone (和光市)
// above the towns that repeat its name, 99.3% of 1,912 against 64.1%, and
// leaves recall of damaged addresses as it was (README.md, "/v1/jp-address").
export const FUZZY = { any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" };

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
export async function lookup(index, normalized, limit, readings = []) {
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

/**
 * A postal code, or its first digits, to the addresses it is for, or an
 * address to its postal codes, from the postal file (sources/jp-postal): one
 * file holds both keys of every record, the codes sorting among the digits
 * and the addresses among the CJK. `{ normalized, by, results }`, or
 * `{ error }` for more than seven digits.
 */
export async function postal(index, q, limit) {
  const digits = postalDigits(q);
  if (digits && digits.length > CODE_MAX) return { error: `a postal code has ${CODE_MAX} digits` };
  // The file's keys are written as Japan Post writes them (its tokenizer,
  // space-split, normalizes nothing), with no space inside an address.
  const normalized = digits ?? q.replace(/\s+/g, "");
  const hits = await lookup(index, normalized, limit, digits ? [] : [normalized]);
  const results = hits.map((h) => {
    const [code, address] = h.payload.split("|");
    return { code, address, match: h.match };
  });
  return { normalized, by: digits ? "code" : "address", results };
}

/**
 * The towns (町字) and municipalities of the Address Base Registry an address
 * begins, or that begin it, with a representative point each, from the
 * address file (sources/jp-abr); failing both, the towns most like it, from
 * the approximate file (`fuzzy`, a MokujiIndex or a promise of one, read only
 * then). The address is normalized by the file's tokenizer, `ja-address`, so
 * `一丁目`, `1丁目` and `１丁目` are one key. `{ normalized, results }`.
 */
export async function address(index, fuzzy, q, limit) {
  const normalized = index.normalize(q);
  const chome = chomeReading(normalized);
  const level = index.column("pos_level");
  const point = (payload, levelOf) => {
    const [lon, lat] = payload ? payload.split(",").map(Number) : [null, null];
    // Whose point lat and lon are: the town's own, its 大字・町's, or its
    // municipality's, for a town the registry has no point for.
    return { lat, lon, position_from: lat === null ? null : POSITION_FROM[levelOf] ?? null };
  };
  const hits = await lookup(index, normalized, limit, [normalized, ...(chome ? [chome] : [])]);
  let results = hits.map((h) => ({ address: h.term, ...point(h.payload, level?.values[h.doc]), match: h.match }));

  const approximate = results.length ? null : await fuzzy;
  if (approximate) {
    // The file's tokenizer, ja-address-bigram, normalizes q and cuts it into
    // bigrams; the ranking is mokuji search's.
    const found = (await approximate.search(q, { ...FUZZY, limit })).results;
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
  return { normalized, results };
}

/**
 * A 町丁目 as /v1/jp-reverse answers it, from the fields of its payload
 * (covering.py --payload-fields), written as `address` writes an address, so
 * the one's answer is the other's key.
 *
 * `address` is the Address Base Registry's for the area, when link.py
 * matched the area's name to exactly one of its 町字 (LINKED_ADDRESS), and
 * otherwise the census's names joined, with the municipality as the registry
 * writes it, 郡 included (MUNICIPALITY), both normalized by `ja-address`, so
 * `四丁目` is `4丁目`. `address_from` says which. A file without the fields
 * answers with its label as it is.
 */
export function reverseResult(label, fields, normalize = jaAddress) {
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
 * The 町丁目 holding a point, from the census's small-area boundaries
 * (sources/jp-estat-boundaries), named as reverseResult says. None when the
 * point is in no 町丁目: at sea, in a lake the census draws apart, or outside
 * Japan. With `geometry`, each has its polygon too, as the rings the point
 * was tested against (even-odd, [lon, lat]). `{ cell, results, candidates }`,
 * or `{ error }` for a file that does not say how it was built.
 */
export async function reverse(index, lat, lon, { geometry = false } = {}) {
  const precisions = precisionsOf(index);
  const scale = scaleOf(index);
  if (!precisions || !scale) return { error: "the file does not say its geohash precisions and geometry scale" };
  const fields = fieldsOf(index);
  const found = await locate(index, lat, lon, precisions, scale);
  const results = found.inside.map((c) => ({
    ...reverseResult(c.label, fields, jaAddress),
    ...(geometry ? { rings: c.rings } : {}),
  }));
  return { cell: found.cell, results, candidates: found.candidates };
}
