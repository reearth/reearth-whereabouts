// What the routing readers share (drive.ts, drive-ch.ts, walk.ts): the
// distance they bound their searches by, their heap, and a cell's size. The
// prototypes each had a copy (proto/drive-route/route.js, ch.js,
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

/** A binary min-heap of entries ordered by their first number. */
export class Heap<T extends [number, ...unknown[]]> {
  a: T[] = [];
  get size(): number {
    return this.a.length;
  }
  push(item: T): void {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): T {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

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
