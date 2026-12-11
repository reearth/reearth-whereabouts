// What the routing readers share (drive.ts, drive-ch.ts, walk.ts): the
// distance between two points, a cell's size, and how a file's attrs, a
// line file's source and the phases of a search are read. The prototypes
// each had a copy (proto/drive-route/route.js, ch.js,
// proto/walk-route/route.js); these are those, typed. Internal.

import type { CborValue, MokujiIndex, Source } from "mokuji";

/** A point, as [longitude, latitude] in degrees (GeoJSON's order). */
export type LonLat = [lon: number, lat: number];

/** Where a file is read from: its URL, a Blob (a file on disk, or picked by
 * the reader), or anything with `read(offset, length)`. */
export type FileSource = string | Blob | Source;

/** A file's `attrs`, as its build script wrote them. */
export type Attrs = { [key: string]: CborValue };

/** The `attrs` of a file, or an empty map when it has none. */
export function attrs(index: MokujiIndex): Attrs {
  return index.attrs ?? {};
}

const rad = Math.PI / 180;

/** Metres between two points on a sphere (haversine), as the build scripts
 * and the A* bounds take them. */
export function metres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

/** Metres in a degree of latitude, near enough for covering cells. */
export const METRES_A_DEGREE = 111320;

/** The size of a geohash cell at a precision, in degrees (geohash alternates
 * bits, longitude first). */
export function cellSize(precision: number): { lon: number; lat: number } {
  const bits = precision * 5;
  return { lon: 360 / 2 ** Math.ceil(bits / 2), lat: 180 / 2 ** Math.floor(bits / 2) };
}

/** A line file's source guessed from its main file's: for a URL whose name
 * ends in .mokuji, the same with "-lines" before it; for anything else, none. */
export function guessLines(source: FileSource): string | null {
  return typeof source === "string" && /\.mokuji(?=$|[?#])/.test(source) ? source.replace(/\.mokuji(?=$|[?#])/, "-lines.mokuji") : null;
}

/** What was read, as mokuji counts it. */
export interface ReadStats {
  requests: number;
  bytes: number;
}

/** Milliseconds a route spent, by phase, as performance.now() counts them:
 * in a browser or Node, the time each took; in a Cloudflare Worker, where
 * the clock moves only with I/O, the time to the last I/O within it, so that
 * a phase of CPU alone reads 0. Legs searched at once each add theirs, and
 * the cells' reads (`io`, `parse`) are within the phase that made them; two
 * reads at once (of the drive file's cells and the hierarchy's, or of two
 * legs) each count their wait, so `io` may be more than its phase. */
export type Phases = Record<string, number>;

/** Adds the milliseconds since `since` to `phase`, and gives the time now. */
export function lap(phases: Phases, phase: string, since: number): number {
  const now = performance.now();
  phases[phase] = (phases[phase] ?? 0) + (now - since);
  return now;
}

/** What `after` adds to `before`, phase by phase: every phase `after` has
 * that `before` has not, or that took time since, 0 ms included where
 * `before` had none (a Worker's clock may not have moved in it). */
export function phasesSince(after: Phases, before: Phases): Phases {
  const out: Phases = {};
  for (const [k, v] of Object.entries(after)) if (!(k in before) || v !== before[k]) out[k] = v - (before[k] ?? 0);
  return out;
}
