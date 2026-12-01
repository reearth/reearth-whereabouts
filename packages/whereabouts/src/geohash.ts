// Geohash cells, as pipeline/geohash.py computes them: the near index keys a
// POI's names by the cell it is in, so a cell has to come out the same here,
// to the last bit. Both encode by halving the interval, longitude first.

const ALPHABET = "0123456789bcdefghjkmnpqrstuvwxyz";

/** The cell of `precision` characters that holds (lat, lon). */
export function encode(lat: number, lon: number, precision: number): string {
  let latLo = -90, latHi = 90, lonLo = -180, lonHi = 180;
  let out = "";
  let bits = 0, value = 0, even = true;
  while (out.length < precision) {
    if (even) {
      const mid = (lonLo + lonHi) / 2;
      if (lon >= mid) { value = value * 2 + 1; lonLo = mid; } else { value *= 2; lonHi = mid; }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) { value = value * 2 + 1; latLo = mid; } else { value *= 2; latHi = mid; }
    }
    even = !even;
    if (++bits === 5) {
      out += ALPHABET[value];
      bits = 0;
      value = 0;
    }
  }
  return out;
}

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
 * every direction. Across the antimeridian longitude wraps; past a pole
 * there is nothing, and the cells are fewer.
 */
export function cellsAround(lat: number, lon: number, precision: number, ring = 3): string[] {
  const [h, w] = cellSize(precision);
  // The centre of the point's own cell, from which neighbours are a whole
  // cell away, so each lands well inside its cell, never on a boundary.
  const cLat = (Math.floor((lat + 90) / h) + 0.5) * h - 90;
  const cLon = (Math.floor((lon + 180) / w) + 0.5) * w - 180;
  let rows = [-1, 0, 1], cols = [-1, 0, 1];
  if (ring === 2) {
    rows = [0, lat >= cLat ? 1 : -1];
    cols = [0, lon >= cLon ? 1 : -1];
  }
  const out = [encode(lat, lon, precision)];
  for (const dy of rows) {
    for (const dx of cols) {
      const y = cLat + dy * h;
      if (y < -90 || y > 90) continue;
      const x = ((cLon + dx * w + 540) % 360) - 180;
      const cell = encode(y, x, precision);
      if (!out.includes(cell)) out.push(cell);
    }
  }
  return out;
}

/** Metres between two points, on a sphere of the Earth's mean radius. */
export function metres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, a)));
}
