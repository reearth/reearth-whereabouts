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

/** Whether two points at these latitudes are surely more than `m` metres
 * apart by metres(), whatever their longitudes: the distance on the sphere
 * is never less than the difference in latitude (with a margin for rounding).
 * A cheap test before metres() over many points. */
export function apartByLatitude(lat1: number, lat2: number, m: number): boolean {
  return Math.abs(lat2 - lat1) * rad * 6371008.8 > m * (1 + 1e-9) + 1e-6;
}

/** Metres in a degree of latitude, near enough for covering cells. */
export const METRES_A_DEGREE = 111320;

/** A binary min-heap of entries ordered by their first number. */
export class Heap<T extends [number, ...unknown[]]> {
  a: T[] = [];
  get size(): number {
    return this.a.length;
  }
  // Sifting moves the entries past the one sifted and puts it once where it
  // stops: the same places as swapping it along, without the swaps.
  push(item: T): void {
    const a = this.a;
    let i = a.length;
    a.push(item);
    const v = item[0];
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= v) break;
      a[i] = a[p];
      i = p;
    }
    a[i] = item;
  }
  pop(): T {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    const n = a.length;
    if (n) {
      const v = last[0];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mv = v;
        if (l < n && a[l][0] < mv) (m = l), (mv = a[l][0]);
        if (r < n && a[r][0] < mv) m = r;
        if (m === i) break;
        a[i] = a[m];
        i = m;
      }
      a[i] = last;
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

/** Numbers of a cell, as kept once read: an Int32Array when every one is an
 * integer that fits in 32 bits, else a Float64Array, which holds any number
 * of the JSON exactly. */
export type Numbers = Int32Array | Float64Array;

/** `values` as Numbers: the same numbers in the same order. */
export function packed(values: ArrayLike<number>): Numbers {
  for (let i = 0; i < values.length; i++) {
    const x = values[i];
    if (!Number.isInteger(x) || x < -0x80000000 || x > 0x7fffffff) return Float64Array.from(values);
  }
  return Int32Array.from(values);
}

/** Numbers grouped by a vertex's place in its cell, in the order given: what
 * a Map from the place to an array held, in two typed arrays instead of an
 * array a vertex. `get` gives a vertex's numbers, or undefined when it has
 * none, as the Map did. */
export class Groups {
  /** Where each place's numbers start in `values`; the next place's start ends them. */
  private starts: Int32Array;
  private values: Numbers;

  /** `valueOf(i)` grouped by `keyOf(i)`, a place (a non-negative integer), for i below `count`. */
  constructor(count: number, keyOf: (i: number) => number, valueOf: (i: number) => number) {
    let max = -1;
    for (let i = 0; i < count; i++) {
      const k = keyOf(i);
      if (!(Number.isInteger(k) && k >= 0)) throw new Error(`not a vertex of the cell: ${k}`);
      max = Math.max(max, k);
    }
    const starts = new Int32Array(max + 2);
    for (let i = 0; i < count; i++) starts[keyOf(i) + 1]++;
    for (let k = 1; k < starts.length; k++) starts[k] += starts[k - 1];
    const at = starts.slice(0, max + 1);
    const values: number[] = new Array(count);
    for (let i = 0; i < count; i++) values[at[keyOf(i)]++] = valueOf(i);
    this.starts = starts;
    this.values = packed(values);
  }

  /** Whether any of a place's numbers is one `test` takes: get(place)?.some(test), without the array. */
  some(place: number, test: (x: number) => boolean): boolean {
    if (!(place >= 0 && place + 1 < this.starts.length)) return false;
    for (let i = this.starts[place], b = this.starts[place + 1]; i < b; i++) if (test(this.values[i])) return true;
    return false;
  }

  get(place: number): number[] | undefined {
    if (!(place >= 0 && place + 1 < this.starts.length)) return undefined;
    const a = this.starts[place], b = this.starts[place + 1];
    if (a === b) return undefined;
    // A small array, which costs the search less than a view of `values`.
    const out = new Array<number>(b - a);
    for (let i = a; i < b; i++) out[i - a] = this.values[i];
    return out;
  }
}
