// The named places nearest a point, anywhere (/v1/places/near): GeoNames'
// populated places, from the places collection's near file (pipeline/build.py,
// "near"; docs/datasets.md, "The places near file").
//
// The file's terms are cells: each place is one document whose only term is
// the geohash cell it is in. Its documents are numbered by a coarser cell,
// then by rank, highest first, so every prefix of a term at least that long
// (a cell, and every cell inside it) completes to its best-ranked places
// first. Around a point, the cells at each precision the file is looked up
// at are completed for their first few places, and those are ranked by rank
// and distance together.

import type { MokujiCollection, MokujiIndex } from "mokuji";
import { attrsOf } from "./attrs.ts";
import { cellsAround, metres } from "./geohash.ts";
import { parsePlace, soloFrom } from "./complete.ts";
import type { Place, Point } from "./complete.ts";

/** The near file, opened: its documents, and what its metadata says of its
 * terms (nearbyFile). */
export interface NearbyFile {
  path: string;
  collection: MokujiCollection;
  /** The precisions a point is looked up at, finest first. */
  precisions: number[];
  /** The precision its documents are numbered by: none coarser is looked up. */
  numberedBy: number;
}

/** A place near a point, as nearby() answers it. */
export interface NearbyPlace extends Place {
  distance_m: number;
}

export interface NearbyOptions {
  /** Metres at which a place keeps half its rank (nearbyWeight). */
  scale?: number;
  /** How many places each cell is completed for. */
  perCell?: number;
  /** cellsAround's ring: 2, the point's cell and three beside it. */
  ring?: number;
  /** The precisions to look up at, in place of the file's. */
  precisions?: number[] | null;
  /** Nothing farther than this many metres is answered. */
  maxDistance?: number;
}

// A place's score is its rank times nearbyWeight(distance), 1 / (1 + d /
// NEARBY_SCALE_M): at 100 m it keeps half of it, at 1 km an eleventh.
// Chosen over the test sets of docs/api.md, `GET /v1/places/near`
// (scripts/measure-nearby.ts): a larger scale lets a city a few kilometres
// off outrank the town the point is in, and a smaller one put fewer cities
// first 3 km from their centre.
export const NEARBY_SCALE_M = 100;
export const NEARBY_PER_CELL = 10;
// The point's cell and the three beside it, at each precision, each for its
// NEARBY_PER_CELL best-ranked places: with cells of 4 characters
// (pipeline/build.py, "near"), cells reaching at least 9.7 km in every
// direction between 60° S and 60° N. A place in them below a cell's first
// ten is not seen, so the ranking is of the places found, not of all. All nine around reached twice as far and
// named the same places first, for 60% more reads.
export const NEARBY_RING = 2;
// The cut-off: nothing farther is answered, so a point out at sea or in a
// desert answers an empty list rather than whatever a corner cell reaches.
export const NEARBY_MAX_M = 20_000;
export const NEARBY_LIMIT_MAX = 50;

/** How much of its rank a place keeps at `d` metres from the point. */
export function nearbyWeight(d: number, scale = NEARBY_SCALE_M): number {
  return 1 / (1 + d / scale);
}

/**
 * The near file of a places collection, as nearby() reads it, from its
 * metadata: the precisions it is looked up at (`near_precisions`, finest
 * first) and the cell its documents are numbered by (`near_numbered_by`). A
 * precision coarser than that cell would complete to the first cell's places
 * rather than the best, so the file is refused.
 */
export function nearbyFile(entry: { path: string }, index: MokujiIndex): NearbyFile {
  const attrs = attrsOf(index);
  const precisions = String(attrs.near_precisions ?? "").split(",").filter(Boolean).map(Number);
  const numberedBy = Number(attrs.near_numbered_by);
  if (!precisions.length || precisions.some((p) => !Number.isInteger(p) || p < 1 || p > 12) || !Number.isInteger(numberedBy)) {
    throw new Error(`${entry.path} does not say how its cells are made (near_precisions, near_numbered_by)`);
  }
  if (precisions.some((p) => p < numberedBy)) {
    throw new Error(`${entry.path} is looked up at cells coarser than it is numbered by`);
  }
  return { ...soloFrom(entry, index), precisions: [...precisions].sort((a, b) => b - a), numberedBy };
}

/**
 * The places nearest `point`, best first: every cell around it (cellsAround)
 * at each precision completed for its first `perCell` places, each place
 * once, ranked by rank × nearbyWeight(distance), nearer first among equals.
 * The finer cells bring what is close; the coarser, the towns farther off
 * that outrank it. Places beyond `maxDistance` are left out.
 */
export async function nearby(file: NearbyFile, point: Point, limit: number, options: NearbyOptions = {}): Promise<NearbyPlace[]> {
  const {
    scale = NEARBY_SCALE_M,
    perCell = NEARBY_PER_CELL,
    ring = NEARBY_RING,
    precisions = null,
    maxDistance = NEARBY_MAX_M,
  } = options;
  const { collection } = file;
  const at = precisions ?? file.precisions;
  if (at.some((p) => p < file.numberedBy)) {
    throw new Error(`${file.path} is numbered by cells of ${file.numberedBy}: a coarser cell would complete to its first cell's places, not its best`);
  }
  const cells = at.flatMap((p) => cellsAround(point.lat, point.lon, p, ring));
  const lists = await Promise.all(cells.map((c) => collection.liveIn(0, c, perCell)));
  const docs = [...new Set(lists.flatMap((l) => l.live))].sort((a, b) => a - b);
  const payloads = await collection.payloads(docs.map((doc) => ({ segment: 0, doc })));
  return payloads
    .map((payload): NearbyPlace => {
      // The planet's payload: a place's, then the country.
      const p = parsePlace(payload, { code: true });
      return { ...p, distance_m: metres(point.lat, point.lon, p.lat, p.lon) };
    })
    .filter((p) => p.distance_m <= maxDistance)
    .map((p) => ({ p, score: p.rank * nearbyWeight(p.distance_m, scale) }))
    .sort((a, b) => b.score - a.score || a.p.distance_m - b.p.distance_m)
    .slice(0, limit)
    .map(({ p }) => p);
}
