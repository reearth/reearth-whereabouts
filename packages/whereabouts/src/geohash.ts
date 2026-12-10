// Geohash cells, as pipeline/geohash.py computes them: the near index keys a
// POI's names by the cell it is in, so a cell has to come out the same here,
// to the last bit.

import { cellsAround as around, geohash } from "mokuji";

/** The cell of `precision` characters that holds (lat, lon): mokuji's, which
 * encodes as pipeline/geohash.py does, to the last bit. */
export const encode = geohash;

/** A cell's size in degrees, [height, width]: 5 × precision bits, split
 * between longitude (the extra one when odd) and latitude. */
export function cellSize(precision: number): [height: number, width: number] {
  const bits = 5 * precision;
  const lonBits = Math.ceil(bits / 2);
  return [180 / 2 ** (bits - lonBits), 360 / 2 ** lonBits];
}

/**
 * The cells to look in around a point, the point's own first: its cell and
 * the eight around it (`ring` 3), or its cell and the three on the side of
 * the point within it (`ring` 2), which still reach at least half a cell in
 * every direction. mokuji's `cellsAround`, whose `nearest` is `ring` 2.
 */
export function cellsAround(lat: number, lon: number, precision: number, ring = 3): string[] {
  return around(lat, lon, precision, ring === 2);
}

/** Metres between two points, on a sphere of the Earth's mean radius. */
export function metres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, a)));
}
