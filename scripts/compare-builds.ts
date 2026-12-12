// Answers the same typed queries from two builds on disk, the way
// /v1/autocomplete answers them (src/dataset.ts), and reports where they
// differ: what a new build changes before it is uploaded.
//
//   node scripts/compare-builds.ts <old manifest.json> <new manifest.json> <queries> [--limit 10] [--out diff.json]
//
// <queries> has one query per line, or `kind<TAB>query` as the mokuji
// repository's tmp/data/geonames/typed.txt does. A place is the same in both
// when its name and coordinates are; v0 payloads have no id to compare.

import { open, readFile, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { complete, nearFile } from "../src/dataset.ts";
import { parsePlace, segmentsByCountry, soloFrom } from "@reearth/whereabouts/internal/complete";
import type { CodeFile, CompleteOptions, Dataset, NearFile, Place, SoloFile } from "@reearth/whereabouts/internal/complete";
import type { WhereaboutsManifest } from "@reearth/whereabouts/internal/open";
import { MokujiCollection, MokujiIndex } from "mokuji";

/** Opens one file of a build, by its path on disk. */
export type Opener = (path: string) => Promise<MokujiIndex>;

const main = import.meta.url === `file://${process.argv[1]}`;
// Imported, this parses no arguments: the importer's are its own.
const { values, positionals } = parseArgs({
  args: main ? undefined : [],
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
    // answers POIs (packages/whereabouts/src/complete.ts, spreadStations).
    "spread-stations": { type: "boolean", default: false },
  },
});
const [oldPath, newPath, queriesPath] = positionals;
const limit = Number(values.limit);

// Held for the life of the process: a FileHandle closed by the garbage
// collector is an error in current Node.
const handles: FileHandle[] = [];

async function openFile(path: string): Promise<MokujiIndex> {
  const file = await open(path);
  handles.push(file);
  const { size } = await file.stat();
  return MokujiIndex.open({
    size,
    read: async (offset, length) => {
      const buf = new Uint8Array(length);
      const { bytesRead } = await file.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    },
  });
}

/** A manifest read from disk, checked as far as it lists segments; the rest
 * is as the pipeline writes it. */
function asManifest(value: unknown): WhereaboutsManifest {
  if (typeof value !== "object" || value === null || !("segments" in value) || !Array.isArray(value.segments)) {
    throw new Error("the manifest lists no segments");
  }
  return value as WhereaboutsManifest;
}

/** A dataset as src/dataset.ts builds one, from files on disk. */
export async function load(manifestPath: string, opener: Opener = openFile): Promise<Dataset> {
  const manifest = asManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  const at = (p: string) => join(dirname(manifestPath), p);
  const segments = await Promise.all(manifest.segments.map((s) => opener(at(s.path))));
  const codes: Record<string, CodeFile> = {};
  for (const [scheme, c] of Object.entries(manifest.places_codes ?? {})) {
    codes[scheme] = { index: await opener(at(c.path)), path: c.path };
  }
  const p = manifest.places_planet;
  const planet = p ? soloFrom(p, await opener(at(p.path))) : null;
  const listed = manifest.places_countries;
  const opened = new Map<string, Promise<SoloFile>>();
  const country = listed
    ? (c: string) => {
        if (!Object.hasOwn(listed, c)) return Promise.resolve(null);
        let file = opened.get(c);
        if (!file) opened.set(c, (file = opener(at(listed[c].path)).then((index) => soloFrom(listed[c], index))));
        return file;
      }
    : null;
  const nearListed = manifest.pois_near;
  const nearOpened = new Map<string, Promise<NearFile>>();
  const near = nearListed
    ? (c: string) => {
        if (!Object.hasOwn(nearListed, c)) return Promise.resolve(null);
        let file = nearOpened.get(c);
        if (!file) {
          nearOpened.set(c, (file = opener(at(nearListed[c].path)).then((index) => nearFile(soloFrom(nearListed[c], index), c))));
        }
        return file;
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
    collection: MokujiCollection.of(segments, manifest),
  };
}

/** A place as either ranking answers it: legacy() has no `match`. */
type Answered = Place & { match?: string };

/** The ranking /v1/autocomplete had before exact and code matches. */
export async function legacy(dataset: Dataset, q: string, limit: number): Promise<{ places: Answered[] }> {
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
  return { places: r.payloads.map((p) => parsePlace(p)) };
}

const key = (p: Answered) => `${p.name}|${p.lon}|${p.lat}`;
const show = (p: Answered | undefined) => (p ? `${p.name} (${p.rank}${p.match ? `, ${p.match}` : ""})` : "-");

/** What changed for one kind of query. */
interface KindStats {
  queries: number;
  top1Same: number;
  top1Name: number;
  overlap: number;
  emptyBefore: number;
  emptyAfter: number;
  codeAt: Record<number, number>;
}

if (main) {
  const [before, after] = await Promise.all([load(oldPath), load(newPath)]);
  const queries = (await readFile(queriesPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const cols = line.split("\t");
      return cols.length > 1 ? { kind: cols[0], q: cols[1] } : { kind: "", q: cols[0] };
    });

  const byKind: Record<string, KindStats> = {};
  const changed: { kind: string; q: string; before: string; after: string; afterSource: string | null }[] = [];
  for (const { kind, q } of queries) {
    const opts: CompleteOptions = { codes: !values["no-codes"], ...(values["exact-ratio"] ? { exactRatio: Number(values["exact-ratio"]) } : {}),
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
    const [a1, b1]: (Answered | undefined)[] = [a.places[0], b.places[0]];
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
