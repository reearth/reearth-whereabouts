// Answers the same typed queries from two builds on disk, the way
// /v1/autocomplete answers them (src/dataset.js), and reports where they
// differ: what a new build changes before it is uploaded.
//
//   node scripts/compare-builds.mjs <old manifest.json> <new manifest.json> <queries> [--limit 10] [--out diff.json]
//
// <queries> has one query per line, or `kind<TAB>query` as the mokuji
// repository's tmp/data/geonames/typed.txt does. A place is the same in both
// when its name and coordinates are; v0 payloads have no id to compare.

import { open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { complete, nearFile } from "../src/dataset.js";
import { parsePlace, segmentsByCountry, soloFrom } from "../src/complete.js";
import { MokujiCollection, MokujiIndex } from "../src/vendor/mokuji/index.js";

const main = import.meta.url === `file://${process.argv[1]}`;
const { values, positionals } = main ? parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "10" },
    out: { type: "string" },
    // How the old build is answered: "legacy" is /v1/autocomplete before
    // exact and code matches; "current" is complete() as it is now.
    before: { type: "string", default: "legacy" },
    "exact-ratio": { type: "string" },
    "exact-ascii-min": { type: "string" },
    "no-codes": { type: "boolean", default: false },
    // The new build answered with stations spread out, as the Worker
    // answers POIs (src/complete.js, spreadStations).
    "spread-stations": { type: "boolean", default: false },
  },
}) : { values: {}, positionals: [] };
const [oldPath, newPath, queriesPath] = positionals;
const limit = Number(values.limit);

// Held for the life of the process: a FileHandle closed by the garbage
// collector is an error in current Node.
const handles = [];

async function openFile(path) {
  const file = await open(path);
  handles.push(file);
  return MokujiIndex.open({
    read: async (offset, length) => {
      const buf = new Uint8Array(length);
      const { bytesRead } = await file.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    },
  });
}

/** A dataset as src/dataset.js builds one, from files on disk. */
export async function load(manifestPath, opener = openFile) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const at = (p) => join(dirname(manifestPath), p);
  const segments = await Promise.all(manifest.segments.map((s) => opener(at(s.path))));
  const codes = {};
  for (const [scheme, c] of Object.entries(manifest.places_codes ?? {})) {
    codes[scheme] = { index: await opener(at(c.path)), path: c.path };
  }
  const p = manifest.places_planet;
  const planet = p ? soloFrom(p, await opener(at(p.path))) : null;
  const listed = manifest.places_countries;
  const opened = new Map();
  const country = listed
    ? (c) => {
        if (!Object.hasOwn(listed, c)) return Promise.resolve(null);
        if (!opened.has(c)) opened.set(c, opener(at(listed[c].path)).then((index) => soloFrom(listed[c], index)));
        return opened.get(c);
      }
    : null;
  const nearListed = manifest.pois_near;
  const nearOpened = new Map();
  const near = nearListed
    ? (c) => {
        if (!Object.hasOwn(nearListed, c)) return Promise.resolve(null);
        if (!nearOpened.has(c)) {
          nearOpened.set(c, opener(at(nearListed[c].path)).then((index) => nearFile(soloFrom(nearListed[c], index), c)));
        }
        return nearOpened.get(c);
      }
    : null;
  return {
    segments: manifest.segments.map((s) => s.path),
    sharded: manifest.segments.some((s) => s.region),
    codes,
    planet,
    country,
    near,
    nearListed: nearListed ?? null,
    stationsSource: typeof manifest.pois_stations === "string" ? manifest.pois_stations : null,
    segmentFor: segmentsByCountry(manifest.segments),
    collection: new MokujiCollection(manifest, segments),
  };
}

/** The ranking /v1/autocomplete had before exact and code matches. */
export async function legacy(dataset, q, limit) {
  const { collection } = dataset;
  if (dataset.sharded && collection.segments.length > 1) {
    const r = await collection.candidates(q, limit);
    const places = r.hits
      .map((h, order) => ({ ...parsePlace(r.payloads[order]), order }))
      .sort((a, b) => b.rank - a.rank || a.order - b.order)
      .slice(0, limit);
    return { places };
  }
  const r = await collection.complete(q, limit);
  return { places: r.payloads.map(parsePlace) };
}

const key = (p) => `${p.name}|${p.lon}|${p.lat}`;
const show = (p) => (p ? `${p.name} (${p.rank}${p.match ? `, ${p.match}` : ""})` : "-");

if (main) {
  const [before, after] = await Promise.all([load(oldPath), load(newPath)]);
  const queries = (await readFile(queriesPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const cols = line.split("\t");
      return cols.length > 1 ? { kind: cols[0], q: cols[1] } : { kind: "", q: cols[0] };
    });

  const byKind = {};
  const changed = [];
  for (const { kind, q } of queries) {
    const opts = { codes: !values["no-codes"], ...(values["exact-ratio"] ? { exactRatio: Number(values["exact-ratio"]) } : {}),
    ...(values["exact-ascii-min"] ? { exactAsciiMin: Number(values["exact-ascii-min"]) } : {}) };
  const [a, b] = await Promise.all([
    values.before === "legacy" ? legacy(before, q, limit) : complete(before, q, limit, opts),
    complete(after, q, limit, { ...opts, spreadStations: values["spread-stations"] }),
  ]);
    const k = (byKind[kind] ??= { queries: 0, top1Same: 0, top1Name: 0, overlap: 0, emptyBefore: 0, emptyAfter: 0, codeAt: {} });
    k.queries += 1;
  // Where the new build put a code match, by position (1 is first).
  const at = b.places.findIndex((p) => p.match === "code");
  if (at >= 0) k.codeAt[at + 1] = (k.codeAt[at + 1] ?? 0) + 1;
    const [a1, b1] = [a.places[0], b.places[0]];
    if (!a1) k.emptyBefore += 1;
    if (!b1) k.emptyAfter += 1;
    if ((a1 && b1 && key(a1) === key(b1)) || (!a1 && !b1)) k.top1Same += 1;
    else changed.push({ kind, q, before: show(a1), after: show(b1), afterSource: b1?.source ?? null });
    if (a1 && b1 && a1.name === b1.name) k.top1Name += 1;
    const bKeys = new Set(b.places.map(key));
    const shared = a.places.filter((p) => bKeys.has(key(p))).length;
    k.overlap += a.places.length ? shared / a.places.length : 1;
  }

  for (const k of Object.values(byKind)) k.overlap = Number((k.overlap / k.queries).toFixed(3));
  const report = { limit, byKind, changed };
  console.log(JSON.stringify({ limit, byKind }, null, 2));
  console.log(`${changed.length} of ${queries.length} queries changed their first result`);
  if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2));
}
