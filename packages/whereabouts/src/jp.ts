// Japan's postal codes, addresses and 町丁目, asked of their files: what
// /v1/jp-postal, /v1/jp-address and /v1/jp-reverse answer, and what a page
// or an app answers by itself with the same files (open.ts), online or with
// the files on disk.
//
// Each function takes the opened files (mokuji's MokujiIndex) and returns the
// answer, and leaves checking what was typed, credits and caching to the
// caller.

import { contains, decodeRings, fieldsOf, jaAddress, locate, lookupPrefix, scaleOf } from "mokuji";
import type { MokujiIndex, Normalize, PrefixMatch, Rings, SearchOptions } from "mokuji";
import { attrsOf } from "./attrs.ts";

/** An answer that could not be given, for what was asked or the file. */
export interface Refused {
  error: string;
}

/** One of postal()'s results: a code and an address it is for. */
export interface PostalResult {
  code: string;
  address: string;
  match: PrefixMatch;
}

/** What postal() answers: the query looked up, and whether as a code or an
 * address. */
export interface PostalAnswer {
  normalized: string;
  by: "code" | "address";
  results: PostalResult[];
}

/** Whose representative point a town was given (POSITION_FROM). */
export type PositionFrom = "self" | "oaza_cho" | "municipality";

/** An extent: west, south, east, north, in degrees. */
export type Bbox = [number, number, number, number];

/** Rings as GeoJSON has them (RFC 7946): each polygon its outline and then
 * its holes, the outline counterclockwise and the holes clockwise. */
export type Geometry =
  | { type: "Polygon"; coordinates: [number, number][][] }
  | { type: "MultiPolygon"; coordinates: [number, number][][][] };

/** What an address file built with the census areas (towns.py) says of a
 * town or municipality besides its point. */
export interface TownAreas {
  /** A town (町字), or a municipality's own record. */
  level: "town" | "municipality";
  /** The municipality it is in, or is, as the registry numbers it today:
   * five digits, the census's PREF and CITY. */
  municipality_code: string | null;
  /** The census small areas (KEY_CODE) it is drawn as, which reverseArea()
   * and /v1/jp-reverse?area_code= answer with their polygons. Empty for a
   * municipality, whose polygon is asked by its code, and for a town no
   * area was linked to. */
  area_codes: string[];
  /** The extent of those areas, or the municipality's. */
  bbox: Bbox | null;
  /** The census's (2020) population and households over those areas, each
   * counted whole, for ranking towns against each other (towns.py). */
  population: number | null;
  households: number | null;
  /** The registry's own key of the town: the town master's
   * 全国地方公共団体コード (six digits) and 町字ID (seven), for joining a
   * result to the registry's other tables or to records keyed by it. A
   * municipality's own record has its lg_code and no machiaza_id. Both
   * `null` from a file built before the payload had them. */
  lg_code: string | null;
  machiaza_id: string | null;
}

/** One of address()'s results: a town or municipality and its point. A
 * result of the approximate search has its score. A file built with the
 * census areas adds what TownAreas says. */
export type AddressResult = {
  address: string;
  lat: number | null;
  lon: number | null;
  position_from: PositionFrom | null;
  match: PrefixMatch | "fuzzy";
  score?: number | null;
} & Partial<TownAreas>;

/** What address() answers. */
export interface AddressAnswer {
  normalized: string;
  results: AddressResult[];
}

/** How address() orders what an address begins: as the dictionary does, or
 * by the households of each result's areas, most first. */
export type AddressOrder = "address" | "households";

/** A 町丁目 named from its payload's fields (reverseResult). A file built
 * with the census's counts (covering.py --areas) has them. */
export interface ReverseArea {
  address: string;
  address_from: "registry" | "census";
  prefecture: string;
  municipality: string;
  area: string;
  municipality_code: string;
  area_code: string;
  population?: number;
  households?: number;
}

/** A 町丁目 as reverseResult names it: from its fields, or, for a file
 * without them, its label alone. */
export type ReverseResult = ReverseArea | { address: string };

/** How a polygon is given: not at all, as the rings the file stores
 * (`rings`, even-odd), or as GeoJSON (`geojson`, outlines and holes told
 * apart by geojsonOf). `true` is `rings`. */
export type GeometryOption = boolean | "rings" | "geojson";

/** What a polygon comes with: its extent always, and its rings or its
 * GeoJSON when asked. */
export interface Shape {
  bbox: Bbox;
  rings?: Rings;
  geometry?: Geometry;
}

/** What reverse() answers: the point's cell, the 町丁目 holding it, and how
 * many the cell's lookups named. */
export interface ReverseAnswer {
  cell: string;
  results: (ReverseResult & Shape)[];
  candidates: number;
}

/** A municipality, designated city or prefecture of the municipality file
 * (sources/jp-estat-boundaries/municipalities.py). */
export interface MunicipalityArea {
  address: string;
  level: "municipality" | "prefecture";
  prefecture: string;
  /** Empty for a prefecture. */
  municipality: string;
  /** Five digits for a municipality, two for a prefecture. */
  municipality_code: string;
  population: number;
  households: number;
}

/** One of reverseArea()'s results: a census area (`level: "area"`), all its
 * parts as one, or a municipality or prefecture. */
export type AreaResult = ((ReverseResult & { level: "area" }) | MunicipalityArea) & Shape;

/** What reverseArea() answers: what was looked up, how it matched (an
 * address that runs past its key matches `within`), how many areas it
 * names, and as many of them as the limit lets. */
export interface AreaAnswer {
  normalized: string;
  by: "address" | "code";
  match: "exact" | "within" | null;
  matched: number;
  results: AreaResult[];
}

// A postal code is seven digits; what is typed around them is not part of it.
export const CODE_MAX = 7;
const CODE_SEPARATORS = /[\s〒\-‐‑–—−ー－]/g;
// pos_level in the address file (sources/jp-abr/corpus.py town --pos-level):
// whose representative point a town was given.
const POSITION_FROM: readonly PositionFrom[] = ["self", "oaza_cho", "municipality"];
// The approximate search (fuzzy), as MokujiIndex.search options: the union
// of the query's bigrams, postings read for the rarest six alone, BM25 with
// b at its usual 0.75, and the municipality column as a prior. Against no
// length normalization, b 0.75 ranks a municipality typed alone (和光市)
// above the towns that repeat its name, 99.3% of 1,912 against 64.1%, and
// leaves recall of damaged addresses as it was (docs/api.md, "/v1/jp-address").
export const FUZZY = { any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" } satisfies SearchOptions;

/** The digits of a postal code as typed (`100-0001`, `〒１００－０００１`), or
 * null when q is not one: anything but digits and separators is an address. */
export function postalDigits(q: string): string | null {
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
export function chomeReading(normalized: string): string | null {
  if (normalized.includes("丁目")) return null;
  const m = /^(\D+)(\d+)-(?=\d)/u.exec(normalized);
  return m ? `${m[1]}${m[2]}丁目${normalized.slice(m[0].length)}` : null;
}

/** The terms that begin with `normalized`, or failing that the longest term
 * one of `readings` begins with (`within`): mokuji's lookupPrefix. */
export const lookup = lookupPrefix;

/**
 * A postal code, or its first digits, to the addresses it is for, or an
 * address to its postal codes, from the postal file (sources/jp-postal): one
 * file holds both keys of every record, the codes sorting among the digits
 * and the addresses among the CJK. `{ normalized, by, results }`, or
 * `{ error }` for more than seven digits.
 */
export async function postal(index: MokujiIndex, q: string, limit: number): Promise<PostalAnswer | Refused> {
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
export async function address(
  index: MokujiIndex,
  fuzzy: MokujiIndex | Promise<MokujiIndex | null> | null | undefined,
  q: string,
  limit: number,
  { order = "address" }: { order?: AddressOrder } = {},
): Promise<AddressAnswer> {
  const normalized = index.normalize(q);
  const chome = chomeReading(normalized);
  const level = index.column("pos_level");
  const point = (payload: string, levelOf: number | undefined) => {
    const [lonLat, ...rest] = payload.split("|");
    const [lon, lat] = lonLat ? lonLat.split(",").map(Number) : [null, null];
    // Whose point lat and lon are: the town's own, its 大字・町's, or its
    // municipality's, for a town the registry has no point for.
    return {
      lat,
      lon,
      position_from: lat === null || levelOf === undefined ? null : POSITION_FROM[levelOf] ?? null,
      ...(rest.length ? townAreas(rest) : {}),
    };
  };
  // Ordered by households, every town the address begins is read, up to
  // ORDER_MAX, and the largest shown; a file without the counts keeps the
  // dictionary's order.
  const byHouseholds = order === "households" && townPayload(index);
  const hits = await lookup(index, normalized, byHouseholds ? ORDER_MAX : limit, [normalized, ...(chome ? [chome] : [])]);
  let results: AddressResult[] = hits.map((h) => ({ address: h.term, ...point(h.payload, level?.values[h.doc]), match: h.match }));
  if (byHouseholds) {
    // Stable, so towns of no count, or of the same, keep the dictionary's order.
    results = results
      .map((r, i) => [r, i] as const)
      .sort(([a, i], [b, j]) => (b.households ?? -1) - (a.households ?? -1) || i - j)
      .slice(0, limit)
      .map(([r]) => r);
  }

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
    const docs = keys.map((key) => (key && key.postingsLength <= 1 ? index.implied(key).docs[0] : undefined));
    // A file with the census areas has them in its own payload, which the
    // approximate file does not repeat: one more read, for the documents found.
    const own = new Map<number, string>();
    if (townPayload(index)) {
      const wanted = [...new Set(docs.filter((d): d is number => d !== undefined))].sort((a, b) => a - b);
      const payloads = await index.payloadSpan(wanted);
      wanted.forEach((doc, i) => own.set(doc, payloads[i]));
    }
    results = shown.map((s, i) => {
      const doc = docs[i];
      const ownPayload = doc === undefined ? undefined : own.get(doc);
      return {
        address: s.address,
        ...point(ownPayload ?? s.payload, doc === undefined ? undefined : level?.values[doc]),
        match: "fuzzy",
        score: s.score === null ? null : Math.round(s.score * 1000) / 1000,
      };
    });
  }
  return { normalized, results };
}

// The most towns address() reads to order them by households: more than any
// municipality has, with its 小字 (the most, 福井県福井市, has 15,400 with its
// own record).
export const ORDER_MAX = 20000;

/** Whether the address file's payload has the census areas (pipeline/jp.py
 * TOWN_PAYLOAD, recorded as `town-payload` in its metadata). */
function townPayload(index: MokujiIndex): boolean {
  return typeof attrsOf(index)["town-payload"] === "string";
}

/** The parts of a town's payload after its point (towns.py): level,
 * municipality code, area codes, extent, population and households, and
 * the registry's key, which a build before it leaves out. */
function townAreas([level, code, codes, box, counts, key]: string[]): TownAreas {
  const [population, households] = counts ? counts.split(",").map(Number) : [null, null];
  const [lgCode, machiazaId] = key ? key.split(",") : [];
  return {
    level: level === "m" ? "municipality" : "town",
    municipality_code: code || null,
    area_codes: codes ? codes.split(" ") : [],
    bbox: box ? (box.split(",").map(Number) as Bbox) : null,
    population,
    households,
    lg_code: lgCode || null,
    machiaza_id: machiazaId || null,
  };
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
export function reverseResult(label: string, fields: string[] | null, normalize: Normalize = jaAddress): ReverseResult {
  if (!fields) return { address: label };
  const values = label.split("\x1f");
  const f: Record<string, string> = Object.fromEntries(fields.map((name, i) => [name, values[i] ?? ""]));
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
    // The municipality as the registry numbers it today, the first five
    // digits of its lg_code (MUNICIPALITY_CODE, covering.py --areas): the
    // census's PREF and CITY but for Hamamatsu, whose wards of 2020 the
    // registry has replaced. A file without the field has the census's.
    municipality_code: f.MUNICIPALITY_CODE || f.KEY_CODE.slice(0, 5),
    // The census's KEY_CODE for the small area.
    area_code: f.KEY_CODE,
    ...(f.POPULATION !== undefined && f.POPULATION !== "" ? { population: Number(f.POPULATION) } : {}),
    ...(f.HOUSEHOLDS !== undefined && f.HOUSEHOLDS !== "" ? { households: Number(f.HOUSEHOLDS) } : {}),
  };
}

/** The extent of rings: west, south, east, north. */
export function bboxOf(rings: Rings): Bbox {
  let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < west) west = x;
      if (x > east) east = x;
      if (y < south) south = y;
      if (y > north) north = y;
    }
  }
  return [west, south, east, north];
}

// Twice a ring's signed area, positive when it runs counterclockwise.
function signedArea(ring: [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return sum;
}

// Whether (x, y) is on one of a ring's edges.
function onRing(ring: [number, number][], x: number, y: number): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    if (x < Math.min(x1, x2) || x > Math.max(x1, x2) || y < Math.min(y1, y2) || y > Math.max(y1, y2)) continue;
    if (Math.abs((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) <= 1e-12) return true;
  }
  return false;
}

/**
 * Rings read even-odd, as the files store them (the census does not say
 * which ring is a hole), as GeoJSON: a Polygon, or a MultiPolygon for more
 * than one outline, each outline with the holes inside it.
 *
 * A ring inside an even number of others is an outline, inside an odd number
 * a hole of the smallest that holds it, which is what even-odd means for
 * rings that do not cross, as a boundary layer's do not. Whether one ring is
 * inside another is asked of a vertex of it that is not on the other: two
 * rings of one area may touch at a vertex. Outlines are turned
 * counterclockwise and holes clockwise (RFC 7946 §3.1.6).
 */
export function geojsonOf(rings: Rings): Geometry {
  const order = rings.map((ring, i) => ({ ring, i, area: Math.abs(signedArea(ring)), box: bboxOf([ring]) }));
  order.sort((a, b) => b.area - a.area || a.i - b.i);
  const depth: number[] = [];
  const parent: (number | null)[] = [];
  order.forEach((r, k) => {
    let holder: number | null = null;
    for (let j = k - 1; j >= 0; j--) {
      const o = order[j];
      if (r.box[0] < o.box[0] || r.box[1] < o.box[1] || r.box[2] > o.box[2] || r.box[3] > o.box[3]) continue;
      const probe = r.ring.find(([x, y]) => !onRing(o.ring, x, y));
      if (probe && contains([o.ring], probe[0], probe[1]) && (holder === null || depth[j] > depth[holder])) holder = j;
    }
    parent.push(holder);
    depth.push(holder === null ? 0 : depth[holder] + 1);
  });
  const turned = (ring: [number, number][], counterclockwise: boolean) =>
    (signedArea(ring) > 0) === counterclockwise ? ring : [...ring].reverse();
  const polygons = new Map<number, [number, number][][]>();
  order.forEach((r, k) => {
    if (depth[k] % 2 === 0) polygons.set(k, [turned(r.ring, true)]);
  });
  order.forEach((r, k) => {
    if (depth[k] % 2 === 1) polygons.get(parent[k]!)!.push(turned(r.ring, false));
  });
  const parts = [...polygons.values()];
  return parts.length === 1 ? { type: "Polygon", coordinates: parts[0] } : { type: "MultiPolygon", coordinates: parts };
}

/** A polygon's extent, and its rings or GeoJSON as `geometry` asks. */
export function shapeOf(rings: Rings, geometry: GeometryOption = false): Shape {
  const shape: Shape = { bbox: bboxOf(rings) };
  if (geometry === "geojson") shape.geometry = geojsonOf(rings);
  else if (geometry) shape.rings = rings;
  return shape;
}

/**
 * The 町丁目 holding a point, from the census's small-area boundaries
 * (sources/jp-estat-boundaries), named as reverseResult says. None when the
 * point is in no 町丁目: at sea, in a lake the census draws apart, or outside
 * Japan. With `geometry`, each has its polygon too, as the rings the point
 * was tested against (even-odd, [lon, lat]). `{ cell, results, candidates }`,
 * or `{ error }` for a file that does not say how it was built.
 */
export async function reverse(
  index: MokujiIndex,
  lat: number,
  lon: number,
  { geometry = false }: { geometry?: GeometryOption } = {},
): Promise<ReverseAnswer | Refused> {
  let found;
  try {
    // mokuji's locate, which reads the precisions, the geometry's scale and
    // the payload's fields from the file's metadata.
    found = await locate(index, lat, lon);
  } catch (e) {
    // locate throws an Error.
    return { error: (e as Error).message };
  }
  const results = found.inside.map((c) => ({
    ...reverseResult(c.label, c.fields ? Object.keys(c.fields) : null, jaAddress),
    ...shapeOf(c.rings, geometry),
  }));
  return { cell: found.cell, results, candidates: found.candidates };
}

// A census KEY_CODE: nine digits for an area without a chome, eleven with
// one. An eleven-digit code ending 00 is also read as the nine before it,
// as some tables pad the one to the other.
const AREA_CODE = /^\d{9}(\d{2})?$/;
// A municipality's code (PREF and CITY), or a prefecture's.
const MUNICIPALITY_CODE = /^\d{2}(\d{3})?$/;

/** The 町丁目 and municipality files' documents for each of `terms`, at
 * once: for each, which file has it and its documents. */
async function docsOf(
  index: MokujiIndex,
  municipalities: MokujiIndex | null,
  terms: string[],
): Promise<({ file: MokujiIndex; docs: number[] } | null)[]> {
  // The municipality file first: a piece of land the census gives no small
  // area (covering.py) is keyed by its municipality's name too, and is not it.
  const [inMunicipalities, inAreas] = await Promise.all([
    municipalities ? municipalities.exactMany(terms) : terms.map(() => null),
    index.exactMany(terms),
  ]);
  const postings = async (file: MokujiIndex, entry: NonNullable<Awaited<ReturnType<MokujiIndex["exact"]>>>) =>
    (entry.postingsLength === 0 ? file.implied(entry) : (await file.postingsSpan([entry]))[0]).docs;
  return Promise.all(terms.map(async (_, i) => {
    const m = inMunicipalities[i];
    if (m && municipalities) return { file: municipalities, docs: await postings(municipalities, m) };
    const a = inAreas[i];
    return a ? { file: index, docs: await postings(index, a) } : null;
  }));
}

/**
 * The polygons of an address or a code, from the 町丁目 file (`index`, the
 * census's small areas, sources/jp-estat-boundaries) and the municipality
 * file (`municipalities`, their unions, municipalities.py), or `{ error }`.
 *
 * - `address` is normalized by `ja-address`, as /v1/jp-address writes its
 *   addresses, and looked up as a municipality or prefecture
 *   (`東京都渋谷区`, `東京都`), then as a town: the areas link.py linked it
 *   to, which are the areas /v1/jp-address lists as its `area_codes`. An
 *   address with more after its key (`東京都渋谷区宇田川町1-2`) is the
 *   longest one it begins with (`within`).
 * - `code` is a census KEY_CODE (9 or 11 digits), a municipality's code (5
 *   digits) or a prefecture's (2), or several of them, comma-separated (as
 *   many as CODES_MAX).
 *
 * An area in several parts is one result, its rings all of theirs. Each
 * result has its extent; `geometry` adds its rings, or GeoJSON. `limit`
 * caps the results, and `matched` says how many there were.
 */
export async function reverseArea(
  index: MokujiIndex,
  municipalities: MokujiIndex | null | undefined,
  query: { address: string } | { code: string },
  { geometry = false, limit = 20 }: { geometry?: GeometryOption; limit?: number } = {},
): Promise<AreaAnswer | Refused | FileRefused> {
  const scale = scaleOf(index);
  if (!scale) return { error: "the file does not say its geometry's scale", file: true };
  const others = municipalities ?? null;
  let by: AreaAnswer["by"];
  let normalized: string;
  let match: AreaAnswer["match"] = null;
  let found: { file: MokujiIndex; docs: number[] }[] = [];
  if ("code" in query) {
    by = "code";
    normalized = query.code.normalize("NFKC").replace(/\s+/g, "");
    // Several codes, comma-separated: the areas a town of /v1/jp-address is
    // drawn as (its area_codes), in one request.
    const codes = [...new Set(normalized.split(","))];
    if (codes.length > CODES_MAX) return { error: `at most ${CODES_MAX} codes at once` };
    if (!codes.every((c) => MUNICIPALITY_CODE.test(c) || AREA_CODE.test(c))) {
      return { error: "an area code is 9 or 11 digits, a municipality's 5 and a prefecture's 2" };
    }
    // An eleven-digit code ending 00 is looked for as the nine before it
    // too, and is that area when it is not one of its own.
    const asked = codes.flatMap((c) => (c.length === 11 && c.endsWith("00") ? [c, c.slice(0, 9)] : [c]));
    const hits = await docsOf(index, others, asked);
    let i = 0;
    for (const c of codes) {
      const tries = c.length === 11 && c.endsWith("00") ? 2 : 1;
      const hit = hits.slice(i, i + tries).find((h) => h);
      i += tries;
      // A municipality's or prefecture's code is the municipality file's
      // alone; an area's, the 町丁目 file's.
      if (hit && (MUNICIPALITY_CODE.test(c) ? hit.file !== index : hit.file === index)) found.push(hit);
    }
    if (found.length) match = "exact";
  } else {
    by = "address";
    normalized = jaAddress(query.address);
    if (!normalized) return { error: "the address is empty" };
    // As /v1/jp-address reads it: as typed, and with the first number of a
    // hyphenated block address as its chome (丸の内1-9-1 as 丸の内1丁目9-1).
    const chome = chomeReading(normalized);
    const [exact] = await docsOf(index, others, [normalized]);
    if (exact) {
      [found, match] = [[exact], "exact"];
    } else {
      // What a reading begins with, longest first: the town of a street
      // address, or its municipality when no town is keyed so.
      const prefixes = [...new Set([normalized, ...(chome ? [chome] : [])].flatMap((reading) => {
        const chars = Array.from(reading);
        return chars.slice(1, -1).map((_, i) => chars.slice(0, i + 2).join(""));
      }))];
      const hits = prefixes.length ? await docsOf(index, others, prefixes) : [];
      let longest = -1;
      hits.forEach((h, i) => {
        if (h && (longest < 0 || Array.from(prefixes[i]).length > Array.from(prefixes[longest]).length)) longest = i;
      });
      if (longest >= 0) [found, match] = [[hits[longest]!], "within"];
    }
  }
  if (!found.length) return { normalized, by, match, matched: 0, results: [] };

  // The parts of one area, under its KEY_CODE (or a municipality's code),
  // in the order asked and then the documents'.
  const parts = new Map<string, { file: MokujiIndex; label: string; rings: Rings }>();
  for (const { file, docs } of found) {
    const payloads = await file.payloadSpan([...new Set(docs)].sort((a, b) => a - b));
    for (const payload of payloads) {
      const cut = payload.indexOf("|");
      const label = payload.slice(0, cut);
      const rings = decodeRings(payload.slice(cut + 1), scaleOf(file) ?? scale);
      const key = `${file === index ? "a" : "m"}:${label.split("\x1f")[0]}`;
      const seen = parts.get(key);
      if (seen) seen.rings.push(...rings);
      else parts.set(key, { file, label, rings });
    }
  }
  const results: AreaResult[] = [...parts.values()].slice(0, limit).map(({ file, label, rings }) => {
    if (file === index) return { ...reverseResult(label, fieldsOf(file), jaAddress), level: "area", ...shapeOf(rings, geometry) };
    return { ...municipalityResult(label, fieldsOf(file) ?? []), ...shapeOf(rings, geometry) };
  });
  return { normalized, by, match, matched: parts.size, results };
}

// The most codes reverseArea() takes at once: more than any town is drawn as.
export const CODES_MAX = 200;

/** A refusal that is the file's, not the question's. */
export interface FileRefused {
  error: string;
  file: true;
}

/** A municipality or prefecture from the municipality file's fields
 * (municipalities.py FIELDS): CODE, LEVEL, PREF_NAME, MUNICIPALITY,
 * POPULATION, HOUSEHOLDS. */
function municipalityResult(label: string, fields: string[]): MunicipalityArea {
  const values = label.split("\x1f");
  const f: Record<string, string> = Object.fromEntries(fields.map((name, i) => [name, values[i] ?? ""]));
  return {
    address: jaAddress(f.PREF_NAME + f.MUNICIPALITY),
    level: f.LEVEL === "prefecture" ? "prefecture" : "municipality",
    prefecture: f.PREF_NAME,
    municipality: jaAddress(f.MUNICIPALITY),
    municipality_code: f.CODE,
    population: Number(f.POPULATION),
    households: Number(f.HOUSEHOLDS),
  };
}
