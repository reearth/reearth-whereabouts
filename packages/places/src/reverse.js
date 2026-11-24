// Which polygon holds a point, from an index of geohash coverings (mokuji
// demo/reverse): /v1/jp-reverse.
//
// A geohash cell is a string whose prefixes are the cells containing it, so
// the spatial part of the query is a few term lookups: the point's cell at
// each precision the file declares. Each polygon is covered by cells, coarse
// in its interior and fine along its boundary, and a cell on a boundary names
// every polygon it touches, so the lookups return candidates and a
// point-in-polygon test over the geometry in the payload settles them.
//
// decodeRings, contains and the file's attributes are read as mokuji's
// demo/web/reverse.js (at a0df2ff) reads them; the geohash is geohash.js's.

import { encode } from "./geohash.js";

/** The geohash precisions the file is keyed at, from its metadata
 * (`--meta geohash-precisions=5,6,7`), or null when it does not say. */
export function precisionsOf(index) {
  const declared = index.meta?.attrs?.["geohash-precisions"];
  if (typeof declared !== "string") return null;
  const parsed = declared.split(",").map((p) => Number(p.trim()));
  return parsed.length && parsed.every((p) => Number.isInteger(p) && p > 0 && p <= 12) ? parsed : null;
}

/** Integers per degree the geometry is stored at (`--meta
 * geometry=delta-int-1e5`), or null when the file does not say. */
export function scaleOf(index) {
  const declared = index.meta?.attrs?.geometry;
  const m = typeof declared === "string" && /^delta-int-1e(\d{1,2})$/.exec(declared);
  return m ? 10 ** Number(m[1]) : null;
}

/** The names of the fields a payload's label is cut into, at U+001F, from
 * the file's metadata (`--meta payload-fields=KEY_CODE,PREF_NAME,…`, from
 * covering.py --payload-fields), or null when the label is one name. */
export function fieldsOf(index) {
  const declared = index.meta?.attrs?.["payload-fields"];
  return typeof declared === "string" && declared ? declared.split(",").map((f) => f.trim()) : null;
}

/** The rings covering.py encodes: `;` between rings, each `x,y` then the
 * differences from the vertex before, in integers of 1/scale degree, without
 * the repeated closing vertex, which is put back. [[[lon, lat], …], …]. */
export function decodeRings(text, scale) {
  return text.split(";").map((part) => {
    const values = part.split(",");
    const ring = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i + 1 < values.length; i += 2) {
      x += Number(values[i]);
      y += Number(values[i + 1]);
      ring.push([x / scale, y / scale]);
    }
    ring.push(ring[0]);
    return ring;
  });
}

/** Even-odd point-in-polygon over every ring, holes included: the rule the
 * coverings were built and checked against. */
export function contains(rings, x, y) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[i + 1];
      if (y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1)) inside = !inside;
    }
  }
  return inside;
}

/**
 * The polygons holding (lat, lon), as `{ doc, label, rings }`, and how many
 * candidates the lookups returned.
 *
 * Every precision is looked up, not only the finest that matches: a point
 * can be in one polygon's coarse interior cell and another's fine boundary
 * cell at once. The lookups fall in neighbouring dictionary blocks, read
 * together; most cells' postings are in their entries, and a run stored
 * apart is read on its own, beside the others.
 */
export async function locate(index, lat, lon, precisions, scale) {
  const cell = encode(lat, lon, Math.max(...precisions));
  const found = (await index.exactMany(precisions.map((p) => cell.slice(0, p)))).filter(Boolean);
  const postings = await Promise.all(
    found.map((e) => (e.postingsLength === 0 ? index.implied(e) : index.postingsSpan([e]).then(([p]) => p)))
  );
  const docs = [...new Set(postings.flatMap((p) => p.docs))].sort((a, b) => a - b);
  const payloads = await index.payloadSpan(docs);
  const candidates = docs.map((doc, i) => {
    const cut = payloads[i].indexOf("|");
    return { doc, label: payloads[i].slice(0, cut), rings: decodeRings(payloads[i].slice(cut + 1), scale) };
  });
  return { cell, candidates: candidates.length, inside: candidates.filter((c) => contains(c.rings, lon, lat)) };
}
