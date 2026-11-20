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
import { cellsAround, metres } from "./geohash.js";

const CODE = /^[A-Za-z]{3}$/;
// From v2 a place is its main names and its other names, two documents at
// most (pipeline/policy.py, split_names).
const DOCS_PER_PLACE = 2;
// How many times higher a place in a preferred country (prefer=) ranks.
export const PREFER_BOOST = 3;
// The place that would come first without a preference stays among the
// first this many with one.
export const PREFER_KEEP = 3;
// An exact match goes first when it has at least this share of the rank of
// the best place the prefix alone found, and the query, if it is all ASCII,
// has at least EXACT_ASCII_MIN characters. With both at 0 every exact match
// goes first. A short or partly typed query is often exactly the name of some
// small place, in some language, once accents are folded: "par" is Par in
// Cornwall, "bos" is Gabčíkovo (Bős), "edi" is Edd, "san ju" is Sanju, since
// the tokenizer drops spaces. Those stay where their own rank puts them.
export const EXACT_RATIO = 0.5;
export const EXACT_ASCII_MIN = 4;
// For POIs, an exact match needs 0.8 of the best prefix match's rank: a
// short name is exactly the name of many minor records (`新宿` is two
// historic sites named so, at 0.66 of 新宿御苑前駅), and a POI's rank spans
// less than a place's (pipeline/pois.py).
export const POI_EXACT_RATIO = 0.8;

// Near a point (near=, POIs only): a place's score is its rank times
// nearWeight(distance): 1 / (1 + d / NEAR_SCALE_M) close by, and never less
// than NEAR_FAR / (1 + d / NEAR_FAR_SCALE_M), which falls slowly. A chain
// store 500 m away (1,240 × 0.67) outranks a station 3 km away (1,700 ×
// 0.25); a famous place far away keeps a tenth of its rank, less a little
// for every thousand kilometres (東京タワー from Osaka, 2,000 × 0.071), which
// puts it above a shop of no account more than a few kilometres off, but
// not above the shops round the corner; and a shop 15 km away still ranks
// above the same chain's 600 km away (0.098 against 0.063).
export const NEAR_SCALE_M = 1000;
export const NEAR_FAR = 0.1;
export const NEAR_FAR_SCALE_M = 1_000_000;
// The near index is looked up, at every precision the file has
// (pipeline/pois.py, "near"), in the point's cell and the three beside the
// quarter of it the point is in (NEAR_RING 2; geohash.js cellsAround), each
// for its first NEAR_PER_CELL documents. That reaches at least half a cell
// in every direction, and found as much as the cell and all eight around it
// (ring 3) over the test set of README "Near a point", in 8 lookups rather
// than 18 and 43 range reads a keystroke rather than 71.
export const NEAR_RING = 2;
export const NEAR_PER_CELL = 10;

/** How much of its rank a place keeps at `d` metres from the point. */
export function nearWeight(d, scale = NEAR_SCALE_M, far = NEAR_FAR, farScale = NEAR_FAR_SCALE_M) {
  return Math.max(1 / (1 + d / scale), far / (1 + d / farScale));
}

/** The terms of the near index to complete around a point: `<cell>:<prefix>`
 * for every cell around it at each precision (pipeline/pois.py `near_key`).
 * `normalized` is the query through the file's tokenizer, which leaves the
 * cell and the separator as they are. */
export function nearKeys(normalized, { lat, lon }, precisions, separator = ":", ring = NEAR_RING) {
  return precisions.flatMap((p) => cellsAround(lat, lon, p, ring).map((cell) => `${cell}${separator}${normalized}`));
}

// A near file's area as a Set of its cover cells, made once per manifest entry.
const coverSets = new WeakMap();

/**
 * Whether a near file can have anything around a point: whether any cell
 * nearKeys would look in, at any of `precisions`, lies within one of the
 * cells its manifest entry lists as its area (`cover`, pipeline/pois.py
 * `COVER_PRECISION`). Every POI of the file is in one of them, so a point
 * this is false for finds nothing in the file, and the file is not read: in
 * Seoul or Paris a near= query costs what one without it does. An entry
 * without `cover` (pois-v4), or with no precisions known, is looked up.
 */
export function nearCovers(entry, { lat, lon }, precisions = entry?.precisions, ring = NEAR_RING) {
  const cover = entry?.cover;
  if (!cover?.cells || !precisions?.length) return true;
  let cells = coverSets.get(cover);
  if (!cells) coverSets.set(cover, (cells = new Set(cover.cells)));
  const p = cover.precision;
  return precisions.some((precision) =>
    cellsAround(lat, lon, precision, ring).some((cell) =>
      cell.length >= p ? cells.has(cell.slice(0, p)) : cover.cells.some((c) => c.startsWith(cell))
    )
  );
}

/** The places the near index has around a point for a prefix: every cell's
 * first `perCell` documents, each document once, read at once. */
async function nearLookups(file, normalized, point, { perCell, precisions, ring }, toPlace, offset) {
  const { collection } = file;
  const keys = nearKeys(normalized, point, precisions ?? file.precisions, file.separator, ring);
  const lists = await Promise.all(keys.map((k) => collection.liveIn(0, k, perCell)));
  const docs = [...new Set(lists.flatMap((l) => l.live))];
  const hits = docs.map((doc) => ({ segment: 0, doc }));
  const payloads = await collection.payloads(hits);
  return hits.map((h, i) => {
    const p = toPlace(payloads[i]);
    // A near term is a whole name keyed by its cell, so the name tells
    // whether it is the very one typed.
    const names = [p.name, ...Object.values(p.labels ?? {})].filter(Boolean);
    const exact = names.some((n) => collection.normalize(n) === normalized);
    return { ...p, match: exact ? "exact" : "prefix", order: offset + i };
  });
}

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
 *
 * `idPrefix` is the file's `id_prefix` (idPrefixOf): with it, a compact id
 * is written out (expandId).
 */
export function parsePlace(payload, { code = false, idPrefix = null } = {}) {
  const cols = payload.split("\t");
  const [name, lon, lat, population, rank, source] = cols;
  const labelsAt = code ? (cols.length >= 8 ? 6 : -1) : 6;
  const place = {
    name,
    lon: Number(lon),
    lat: Number(lat),
    population: Number(population),
    rank: Number(rank),
    source: expandId(source, idPrefix) || null,
    labels: parseLabels(labelsAt >= 0 ? cols[labelsAt] : undefined),
  };
  if (code && cols.length >= 7) place.country = cols[cols.length - 1] || null;
  if (!code && cols.length >= POI_COLUMNS) {
    // A POI file (pipeline/pois.py): the place columns, with population
    // empty, then category, city and the attribution codes of the datasets
    // the record came from, and from pois-v6 a station's lines.
    place.category = cols[7] || null;
    place.city = cols[8] || null;
    place.codes = cols[9] ?? "";
    place.lines = parseLines(cols[10]);
  }
  return place;
}

/** Payload columns of a POI file: the seven of a place file, then category,
 * city and attribution codes (pipeline/pois.py); pois-v6 adds an eleventh,
 * lines. */
export const POI_COLUMNS = 10;

/** A station's lines, `山手線␞東日本旅客鉄道␟京王線␞京王電鉄` (U+001F between
 * lines, U+001E between a line and its operator), as
 * `[{ name, operator }]`; null for a POI with none, or a file from before
 * pois-v6. */
export function parseLines(column) {
  if (!column) return null;
  return column.split("\x1f").map((s) => {
    const [name, operator] = s.split("\x1e");
    return { name, operator: operator || null };
  });
}

const COMPACT_ID = /^[A-Za-z0-9_-]{22}$/;

/**
 * A record id as the API gives it. From pois-v2 a POI file writes
 * `overture-places:<uuid>` as the UUID's 16 bytes in unpadded base64url (22
 * characters, pipeline/pois.py `compact_id`) and names the prefix in its
 * metadata (`id_prefix`); this puts both back:
 * `LtlTPenNRaO3_vh9pd_iiA` is `overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288`.
 * An id with a colon (every id of a place file and of pois-v1), or a file
 * without `id_prefix`, is returned as it is.
 */
export function expandId(id, prefix) {
  if (!prefix || !id || !COMPACT_ID.test(id)) return id;
  const bytes = atob(id.replace(/-/g, "+").replace(/_/g, "/") + "==");
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes.charCodeAt(i).toString(16).padStart(2, "0");
  return `${prefix}${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The prefix a file's compact ids leave out (its metadata's `id_prefix`),
 * or null when its ids are written out. */
export function idPrefixOf(index) {
  const prefix = index?.meta?.attrs?.id_prefix;
  return typeof prefix === "string" && prefix ? prefix : null;
}

/** `ja:東京タワー\x1fen:` as { ja: "東京タワー", en: "" }; "" means the
 * display name is the name in that language. */
function parseLabels(column) {
  const out = {};
  for (const part of (column ?? "").split("\x1f")) {
    const at = part.indexOf(":");
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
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
  return found ?? null;
}

/** A file the manifest lists apart from its segments (the planet, a country
 * file), opened as `index`, as a collection of one. */
export function soloFrom(entry, index) {
  return { path: entry.path, collection: new MokujiCollection({ segments: [{ path: entry.path }] }, [index]) };
}

/** Which segment each country's places are reported from, by the segments'
 * regions, so that an answer from the planet or a country file names the
 * same segments as one from the shards. */
export function segmentsByCountry(segments) {
  const out = new Map();
  for (const s of segments) for (const c of s.region?.countries ?? []) out.set(c, s.path);
  return out;
}

const key = (h) => `${h.segment}:${h.doc}`;

/**
 * The places one collection gives for a prefix: its first `need` documents,
 * then the documents named exactly `normalized` that those did not reach, at
 * most `exactNeed`, each made a place by `toPlace(payload, hit)`. `order`
 * starts at `offset`, so that lists from several collections can be merged.
 */
async function lookups(from, normalized, need, exactNeed, sharded, toPlace, offset = 0) {
  const exact = Promise.all(from.segments.map((_, at) => exactIn(from, at, normalized, exactNeed)));
  const prefix = prefixHits(from, normalized, need, sharded);
  // The prefix hits' payload starts as soon as they are known, beside the
  // exact lookups, which are often still reading.
  const prefixPayloads = prefix.then(({ hits }) => from.payloads(hits));
  const [{ hits, fromTable }, exactLists] = await Promise.all([prefix, exact]);
  const exactHits = exactLists.flatMap((docs, segment) => docs.map((doc) => ({ segment, doc })));
  const known = new Set(hits.map(key));
  const missing = exactHits.filter((h) => !known.has(key(h)));
  const [payloads, missingPayloads] = await Promise.all([prefixPayloads, from.payloads(missing)]);
  const isExact = new Set(exactHits.map(key));
  const places = [
    ...hits.map((h, i) => ({ ...toPlace(payloads[i], h), match: isExact.has(key(h)) ? "exact" : "prefix", order: offset + i })),
    ...missing.map((h, i) => ({ ...toPlace(missingPayloads[i], h), match: "exact", order: offset + hits.length + i })),
  ];
  return { places, fromTable };
}

/**
 * The first `limit` places for what was typed.
 *
 * `prefer` lists countries whose places rank `preferBoost` times higher than
 * their own rank. Each is looked up in its country file (the manifest's
 * places_countries) beside the planet or the shards, at once, so that its
 * places are found even when none is among the first of the rest; places
 * elsewhere still compete. Without country files nothing tells a place's
 * country, so `prefer` is not applied; the answer's `prefer` lists the
 * countries that were.
 */
export async function complete(dataset, q, limit, {
  countries = null,
  prefer = null,
  preferBoost = PREFER_BOOST,
  exactRatio = EXACT_RATIO,
  exactAsciiMin = EXACT_ASCII_MIN,
  codes: useCodes = true,
  planet: usePlanet = true,
  near = null,
  nearIndex: useNearIndex = true,
  nearScale = NEAR_SCALE_M,
  nearFar = NEAR_FAR,
  nearFarScale = NEAR_FAR_SCALE_M,
  nearPerCell = NEAR_PER_CELL,
  nearPrecisions = null,
  nearRing = NEAR_RING,
  spreadStations: spreadAsked = false,
} = {}) {
  const { collection } = dataset;
  // Alternating stations with the rest (spreadStations) needs candidates of
  // both, so twice as many are looked up and the list is cut after; only
  // for a collection whose manifest names its stations (pois-v6).
  const stationsPrefix = dataset.stationsSource ? `${dataset.stationsSource}:` : null;
  const spread = spreadAsked && Boolean(stationsPrefix);
  const asked = limit;
  limit = spread ? Math.min(limit * SPREAD_FETCH, SPREAD_FETCH_MAX) : limit;
  const code = useCodes ? codePlace(dataset.codes, q.trim(), countries) : Promise.resolve(null);
  if (collection.segments.length === 0) {
    const found = await code;
    const { country, ...airport } = found ?? {};
    return { normalized: null, fromTable: true, planet: false, prefer: [], places: found ? [airport] : [] };
  }

  const normalized = collection.normalize(q);
  const sharded = dataset.sharded && collection.segments.length > 1;
  // A query about no place reads the planet, when there is one, instead of
  // every shard: the shards' documents in one file, numbered as their
  // answers are ranked against each other, so its first documents for a
  // prefix are theirs. Each place carries its country, which names its shard.
  const planet = usePlanet && sharded && !countries ? dataset.planet : null;
  const from = planet ? planet.collection : collection;
  // A place is up to DOCS_PER_PLACE documents, and the first `limit` places
  // are among the planet's first DOCS_PER_PLACE × limit documents. Seven
  // shards' first `limit` each usually hold them too, but one shard's can be
  // short of places when a place fills two of its slots.
  const main = lookups(from, normalized, planet ? DOCS_PER_PLACE * limit : limit, limit, sharded, (payload, h) => {
    // The planet's payload ends with the country, as a code file's does.
    const p = parsePlace(payload, { code: Boolean(planet), idPrefix: idPrefixOf(from.segments[h.segment]) });
    return { ...p, segment: planet ? dataset.segmentFor.get(p.country) ?? planet.path : dataset.segments[h.segment] };
  });
  // The preferred countries that have a country file and, under a
  // countries= filter, are within it. Their lookups run beside the main one.
  const wanted = sharded && dataset.country
    ? [...new Set(prefer ?? [])].filter((c) => dataset.segments.includes(dataset.segmentFor.get(c)))
    : [];
  const files = await Promise.all(wanted.map((c) => dataset.country(c)));
  const homes = wanted.filter((_, i) => files[i]);
  const homeLookups = homes.map((c, i) =>
    lookups(files[wanted.indexOf(c)].collection, normalized, DOCS_PER_PLACE * limit, limit, true,
      (payload) => ({
        ...parsePlace(payload, { idPrefix: idPrefixOf(files[wanted.indexOf(c)].collection.segments[0]) }),
        country: c,
        segment: dataset.segmentFor.get(c),
      }),
      (i + 1) * 1e6)
  );
  // Near a point, each near file of a country in the dataset (POIs:
  // pipeline/pois.py, "near") is looked up around it, beside the rest. The
  // main lookup still runs: a famous place far away can outrank what is near.
  // A file whose area has no cell around the point is not opened or read.
  const nearCountries = near && useNearIndex && dataset.near
    ? [...dataset.segmentFor]
      .filter(([c, path]) => dataset.segments.includes(path) &&
        nearCovers(dataset.nearListed?.[c], near, nearPrecisions ?? undefined, nearRing))
      .map(([c]) => c)
    : [];
  const nearFiles = (await Promise.all(nearCountries.map((c) => dataset.near(c)))).filter(Boolean);
  const nearLists = nearFiles.map((file, i) =>
    nearLookups(file, normalized, near, { perCell: nearPerCell, precisions: nearPrecisions, ring: nearRing },
      (payload) => ({
        ...parsePlace(payload, { idPrefix: idPrefixOf(file.collection.segments[0]) }),
        segment: dataset.segmentFor.get(file.country),
      }),
      (homes.length + i + 1) * 1e6)
  );
  const [{ places: found, fromTable }, ...fromRest] = await Promise.all([main, ...homeLookups, ...nearLists]);
  const fromHomes = fromRest.slice(0, homes.length);
  const fromNear = fromRest.slice(homes.length);

  // Every place, ranked as before: the prefix hits in their order, then the
  // exact documents the prefix lists did not reach. A place both of whose
  // documents were found is one place, at the better rank and order, exact
  // if either was; so is a place found in its country file as well, whose
  // country the file tells.
  const all = [];
  const bySource = new Map();
  for (const p of [...found, ...fromHomes.flatMap((h) => h.places), ...fromNear.flat()]) {
    const seen = p.source && bySource.get(p.source);
    if (!seen) {
      if (p.source) bySource.set(p.source, p);
      all.push(p);
      continue;
    }
    if (p.match === "exact") seen.match = "exact";
    seen.rank = Math.max(seen.rank, p.rank);
    seen.order = Math.min(seen.order, p.order);
    seen.country ??= p.country;
  }
  const longEnough = !/^[\x00-\x7f]*$/.test(normalized) || normalized.length >= exactAsciiMin;
  // Among them, places shown under that very name first: Red Fort is also
  // called "Delhi", and Odesa's airport "Odesa", but Delhi and Odesa are
  // shown as that.
  const shownAs = (p) => collection.normalize(p.name) === normalized;
  // The places in order, with places in preferred countries `boost` times
  // their rank: qualifying exact matches first, then the rest by score.
  // Near a point, every place is as far as it is, and keeps nearWeight of
  // its rank for it.
  if (near) for (const p of all) p.distance = metres(near.lat, near.lon, p.lat, p.lon);
  const ranked = (boost) => {
    const score = (p) => (homes.includes(p.country) ? boost : 1) * p.rank *
      (near ? nearWeight(p.distance, nearScale, nearFar, nearFarScale) : 1);
    for (const p of all) p.score = score(p);
    // Near a point, distance reorders even a single file's list.
    const byScore = (a, b) => (sharded || near ? b.score - a.score : 0) || a.order - b.order;
    const best = Math.max(0, ...all.filter((p) => p.match === "prefix").map((p) => p.score));
    const promoted = (p) => p.match === "exact" && longEnough && p.score >= exactRatio * best;
    const exactPlaces = all.filter(promoted).sort((a, b) => shownAs(b) - shownAs(a) || byScore(a, b));
    // The rest, exact or not, compete on rank as they always did.
    const prefixPlaces = all.filter((p) => !promoted(p)).sort(byScore);
    return { places: [...exactPlaces, ...prefixPlaces], score };
  };
  // With a preference, the place that would come first without one keeps a
  // place among the first PREFER_KEEP: `par` preferring the US is Paris,
  // France, then Paradise, California, whatever the boost.
  const first = homes.length ? ranked(1).places[0] : null;
  const { places: list, score } = ranked(homes.length ? preferBoost : 1);
  const at = list.indexOf(first);
  if (first && at >= PREFER_KEEP) list.splice(PREFER_KEEP - 1, 0, ...list.splice(at, 1));

  // The airport a code found is not listed twice. v0 payloads have no id,
  // so name and position stand in for one.
  const airport = await code;
  const same = (p) => [p.source, `${p.name}|${p.lon}|${p.lat}`];
  const taken = new Set(airport ? same(airport) : []);
  const places = list.filter((p) => !same(p).some((k) => k && taken.has(k)));
  if (airport) places.splice(places.length && score(places[0]) >= score(airport) ? 1 : 0, 0, airport);
  const shown = spread && !STATION_QUERY.test(normalized) ? spreadStations(places, stationsPrefix) : places;
  return {
    normalized,
    fromTable,
    planet: Boolean(planet),
    prefer: homes,
    places: shown.slice(0, asked).map(({ order, score: _, distance: __, ...rest }) => rest),
  };
}

/** A query that asks for a station: then stations are not spread out. */
const STATION_QUERY = /(?:駅|えき|station)$/;
const SPREAD_FETCH = 2;
const SPREAD_FETCH_MAX = 50;

/**
 * POIs with stations no more than every other one after the leading exact
 * matches and the first result: from pois-v6 every station of 国土数値情報
 * ranks by ridership, and a busy one comes before the landmarks of its
 * prefix, so that `上野` was five stations (上野駅, 京成上野駅, 上野御徒町駅,
 * 上野広小路駅, 上野毛駅) and 上野の森美術館 sixth or later. Each kind keeps its
 * order; when one runs out the other follows. Not applied to a query ending
 * in 駅 or "station", which asks for stations.
 *
 * The stations are the records whose id starts with `prefix`, the stations
 * source's (`jp-ksj-n02:`, the manifest's pois_stations). Overture's station
 * records (渋谷駅地下, 品川駅東口) are not spread: they would take the
 * stations' turns above shops that outrank them.
 */
export function spreadStations(places, prefix) {
  const isStation = (p) => Boolean(p.source?.startsWith(prefix));
  let lead = 0;
  while (lead < places.length && places[lead].match === "exact") lead++;
  lead = Math.max(lead, Math.min(1, places.length));
  const out = places.slice(0, lead);
  const stations = places.slice(lead).filter(isStation);
  const others = places.slice(lead).filter((p) => !isStation(p));
  let station = !(out.length && isStation(out[out.length - 1]));
  while (stations.length || others.length) {
    const from = (station ? stations : others).length ? (station ? stations : others) : (station ? others : stations);
    out.push(from.shift());
    station = !station;
  }
  return out;
}
