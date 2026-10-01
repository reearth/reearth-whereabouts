// Answering what was typed: three lookups at once, then one payload read.
//
//   code     a query of exactly three ASCII letters, looked up in the IATA
//            code file (the manifest's places_codes), which holds airports
//            only; the highest-ranked one within `countries`, if any
//   exact    in every segment, the dictionary entry equal to the normalized
//            query: with the name-list tokenizer a name is one term, so this
//            is a place with that very name ("delhi" is Delhi, not Red Fort)
//   prefix   every segment's first documents for the prefix, as before
//
// Exact matches from every segment come first (those whose display name is
// the query before those matched by another of their names), then the rest.
// The airport a code found goes directly below the first of them: three
// letters are a code for some airport more often than not (11,403 of 17,576
// combinations), and listing it first changed the top result of 467 of the
// 500 three-letter queries in the latency set (`mos` gave Moses Point
// Airport). It goes first when it ranks above that first result (`hnd` is
// Tokyo International Airport), or when there is nothing
// else.
// Within exact and within prefix, shards are ranked by the rank in the
// payload, and a base with deltas keeps collection order (MANIFEST.md §3.3).
// From v2 a place with names besides its main ones is two documents, the
// second at a quarter of the rank (pipeline/policy.py), so a place found
// through a name in another language ranks lower than one found by the name
// it is known by. Both can match; a place is listed once, at the better.
// Without `countries`, the planet (the manifest's places_planet) stands in
// for every shard, and the lookups read one file instead of seven.
//
// Cost: an exact lookup is one dictionary block, plus one postings read when
// the term is there. On a prefix the completion table does not answer, the
// prefix walk starts at that same block and its postings span starts with
// that same term, so both land in chunks being read anyway. On a table
// prefix they are reads of their own, so the prefix hits' payload is fetched
// at once, beside them, and only exact documents it did not cover cost a
// payload read after.

import { MokujiCollection } from "./vendor/mokuji/index.js";

const CODE = /^[A-Za-z]{3}$/;
// From v2 a place is its main names and its other names, two documents at
// most (pipeline/policy.py, split_names).
const DOCS_PER_PLACE = 2;
// An exact match goes first when it has at least this share of the rank of
// the best place the prefix alone found, and the query, if it is all ASCII,
// has at least EXACT_ASCII_MIN characters. With both at 0 every exact match
// goes first. A short or partly typed query is often exactly the name of some
// small place, in some language, once accents are folded: "par" is Par in
// Cornwall, "bos" is Gabčíkovo (Bős), "edi" is Edd, "san ju" is Sanju, since
// the tokenizer drops spaces. Those stay where their own rank puts them.
export const EXACT_RATIO = 0.5;
export const EXACT_ASCII_MIN = 4;

/**
 * The payload these files carry: display name, longitude, latitude,
 * population, and the document's rank, which is what documents are numbered
 * by, so the one signal that ranks across shards: in v0 and v1 how many names
 * the place has, from v2 the prior pipeline/policy.py computes. Builds from
 * pipeline/ (v1 on) add the record id, `geonames:<id>`, as a sixth column;
 * v0's files, from the mokuji demo, have five, and their places have no
 * source. From v2 a seventh column holds labels, the place's name in some
 * languages: `ja:東京タワー` and `en:` (meaning the display name), U+001F
 * separated, or nothing. A code file adds the country as the last column,
 * since it has no region to filter by: the seventh in v1, the eighth once
 * labels are there.
 *
 * So the layout is told by the column count, and, for the seventh column,
 * by whether the file is a code file (`code`): v0 has 5, v1 6 (code file 7),
 * v2 7 (code file 8). Builds of v2 before labels have v1's layout.
 */
export function parsePlace(payload, { code = false } = {}) {
  const cols = payload.split("\t");
  const [name, lon, lat, population, rank, source] = cols;
  const labelsAt = code ? (cols.length >= 8 ? 6 : -1) : 6;
  const place = {
    name,
    lon: Number(lon),
    lat: Number(lat),
    population: Number(population),
    rank: Number(rank),
    source: source || null,
    labels: parseLabels(labelsAt >= 0 ? cols[labelsAt] : undefined),
  };
  if (code && cols.length >= 7) place.country = cols[cols.length - 1] || null;
  return place;
}

/** `ja:東京タワー\x1fen:` as { ja: "東京タワー", en: "" }; "" means the
 * display name is the name in that language. `zh:北京` (v4 on) is the name
 * in both zh-Hans and zh-Hant, written once because it is the same. */
function parseLabels(column) {
  const out = {};
  for (const part of (column ?? "").split("\x1f")) {
    const at = part.indexOf(":");
    if (at <= 0) continue;
    const lang = part.slice(0, at);
    const name = part.slice(at + 1);
    if (lang === "zh") {
      out["zh-Hans"] ??= name;
      out["zh-Hant"] ??= name;
    } else {
      out[lang] = name;
    }
  }
  return out;
}

/** A place's name in `lang` (a primary subtag) and the language it is in:
 * its label in `lang` if it has one, else the display name, whose language
 * is not recorded (`lang: null`). */
export function displayName(place, lang) {
  const label = lang ? place.labels?.[lang] : undefined;
  if (label === undefined) return { name: place.name, lang: null };
  return { name: label || place.name, lang };
}

/** Documents of one segment whose term is exactly `normalized`, live ones,
 * in document order, at most `need`. */
async function exactIn(collection, at, normalized, need) {
  const index = collection.segments[at];
  const entry = await index.exact(normalized);
  if (!entry) return [];
  const [postings] = await index.postingsSpan([entry]);
  const deleted = collection.deletes[at];
  return postings.docs.filter((d) => !deleted.has(d)).slice(0, need);
}

/** The first documents for the prefix: every segment's own when shards are
 * ranked against each other, else in collection order. */
async function prefixHits(collection, normalized, limit, sharded) {
  if (sharded) {
    const lists = await Promise.all(collection.segments.map((_, at) => collection.liveIn(at, normalized, limit)));
    return {
      hits: lists.flatMap(({ live }, segment) => live.map((doc) => ({ segment, doc }))),
      fromTable: lists.every((l) => l.fromTable),
    };
  }
  const hits = [];
  let fromTable = true;
  for (let at = 0; at < collection.segments.length && hits.length < limit; at++) {
    const { live, fromTable: t } = await collection.liveIn(at, normalized, limit - hits.length);
    fromTable &&= t;
    for (const doc of live) hits.push({ segment: at, doc });
  }
  return { hits, fromTable };
}

/** The airport a three-letter code names, the highest-ranked if several share
 * it, within `countries`; or none. */
async function codePlace(codes, q, countries) {
  if (!codes?.iata || !CODE.test(q)) return null;
  const { index, path } = codes.iata;
  const entry = await index.exact(index.normalize(q));
  if (!entry) return null;
  const [postings] = await index.postingsSpan([entry]);
  const payloads = await index.payloadSpan(postings.docs);
  const found = payloads
    .map((p) => ({ ...parsePlace(p, { code: true }), segment: path, match: "code" }))
    .find((p) => !countries || countries.includes(p.country));
  if (!found) return null;
  const { country, ...place } = found;
  return place;
}

/**
 * The planet a manifest lists under places_planet, opened as `index`: a
 * collection of one, and which shard each country's places are reported
 * from, so that an answer from the planet names the same segments as one
 * from the shards.
 */
export function planetFrom(entry, index, segments) {
  const segmentFor = new Map();
  for (const s of segments) for (const c of s.region?.countries ?? []) segmentFor.set(c, s.path);
  return {
    path: entry.path,
    segmentFor,
    collection: new MokujiCollection({ segments: [{ path: entry.path }] }, [index]),
  };
}

const key = (h) => `${h.segment}:${h.doc}`;

/** The first `limit` places for what was typed. */
export async function complete(dataset, q, limit, {
  countries = null,
  exactRatio = EXACT_RATIO,
  exactAsciiMin = EXACT_ASCII_MIN,
  codes: useCodes = true,
  planet: usePlanet = true,
} = {}) {
  const { collection } = dataset;
  const code = useCodes ? codePlace(dataset.codes, q.trim(), countries) : Promise.resolve(null);
  if (collection.segments.length === 0) {
    const found = await code;
    return { normalized: null, fromTable: true, planet: false, places: found ? [found] : [] };
  }

  const normalized = collection.normalize(q);
  const sharded = dataset.sharded && collection.segments.length > 1;
  // A query about no place reads the planet, when there is one, instead of
  // every shard: the shards' documents in one file, numbered as their
  // answers are ranked against each other, so its first documents for a
  // prefix are theirs. Each place carries its country, which names its shard.
  const planet = usePlanet && sharded && !countries ? dataset.planet : null;
  const from = planet ? planet.collection : collection;
  const segmentOf = planet ? (h, country) => planet.segmentFor.get(country) ?? planet.path : (h) => dataset.segments[h.segment];
  const exact = Promise.all(from.segments.map((_, at) => exactIn(from, at, normalized, limit)));
  // A place is up to DOCS_PER_PLACE documents, and the first `limit` places
  // are among the planet's first DOCS_PER_PLACE × limit documents. Seven
  // shards' first `limit` each usually hold them too, but one shard's can be
  // short of places when a place fills two of its slots.
  const prefix = prefixHits(from, normalized, planet ? DOCS_PER_PLACE * limit : limit, sharded);

  // The prefix hits' payload starts as soon as they are known, beside the
  // exact lookups, which are often still reading.
  const prefixPayloads = prefix.then(({ hits }) => from.payloads(hits));
  const [{ hits, fromTable }, exactLists] = await Promise.all([prefix, exact]);
  const exactHits = exactLists.flatMap((docs, segment) => docs.map((doc) => ({ segment, doc })));
  const known = new Set(hits.map(key));
  const missing = exactHits.filter((h) => !known.has(key(h)));
  const [payloads, missingPayloads] = await Promise.all([prefixPayloads, from.payloads(missing)]);

  const byKey = new Map();
  hits.forEach((h, i) => byKey.set(key(h), payloads[i]));
  missing.forEach((h, i) => byKey.set(key(h), missingPayloads[i]));
  const place = (h, order, match) => {
    // The planet's payload ends with the country, as a code file's does.
    const { country, ...p } = parsePlace(byKey.get(key(h)), { code: Boolean(planet) });
    return { ...p, segment: segmentOf(h, country), match, order };
  };

  const isExact = new Set(exactHits.map(key));
  const rank = (a, b) => (sharded ? b.rank - a.rank : 0) || a.order - b.order;
  // Every place, ranked as before: the prefix hits in their order, then the
  // exact documents the prefix lists did not reach. A place both of whose
  // documents were found is one place, at the better rank and order, exact
  // if either was.
  const all = [];
  const bySource = new Map();
  for (const p of [
    ...hits.map((h, i) => place(h, i, isExact.has(key(h)) ? "exact" : "prefix")),
    ...missing.map((h, i) => place(h, hits.length + i, "exact")),
  ]) {
    const seen = p.source && bySource.get(p.source);
    if (!seen) {
      if (p.source) bySource.set(p.source, p);
      all.push(p);
      continue;
    }
    if (p.match === "exact") seen.match = "exact";
    seen.rank = Math.max(seen.rank, p.rank);
    seen.order = Math.min(seen.order, p.order);
  }
  const best = Math.max(0, ...all.filter((p) => p.match === "prefix").map((p) => p.rank));
  const longEnough = !/^[\x00-\x7f]*$/.test(normalized) || normalized.length >= exactAsciiMin;
  const promoted = (p) => p.match === "exact" && longEnough && p.rank >= exactRatio * best;
  // Among them, places shown under that very name first: Red Fort is also
  // called "Delhi", and Odesa's airport "Odesa", but Delhi and Odesa are
  // shown as that.
  const shownAs = (p) => collection.normalize(p.name) === normalized;
  const exactPlaces = all.filter(promoted).sort((a, b) => shownAs(b) - shownAs(a) || rank(a, b));
  // The rest, exact or not, compete on rank as they always did.
  const prefixPlaces = all.filter((p) => !promoted(p)).sort(rank);

  // The airport a code found is not listed twice. v0 payloads have no id,
  // so name and position stand in for one.
  const airport = await code;
  const same = (p) => [p.source, `${p.name}|${p.lon}|${p.lat}`];
  const taken = new Set(airport ? same(airport) : []);
  const places = [...exactPlaces, ...prefixPlaces]
    .filter((p) => !same(p).some((k) => k && taken.has(k)))
    .map(({ order, ...rest }) => rest);
  if (airport) places.splice(places.length && places[0].rank >= airport.rank ? 1 : 0, 0, airport);
  return { normalized, fromTable, planet: Boolean(planet), places: places.slice(0, limit) };
}
