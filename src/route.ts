// Walking and driving routes: /v1/jp-route, answered by the route Worker
// (route-worker.ts), to which the Worker forwards it (index.ts).
//
// The routing files are not a collection (/v1/datasets lists them beside the
// collections, as jp-drive and jp-walk: catalog.ts ROUTINGS): each
// kind's last upload is named by its manifest, routing/<kind>-latest.json
// (scripts/publish.py routing-jp-drive and routing-jp-walk, pipeline/routing.py),
// which ROUTE_DRIVE_MANIFEST and ROUTE_WALK_MANIFEST name. It is read as the
// collections' manifests are (dataset.ts loadManifest: kept in the isolate,
// re-checked every minute after the response), and the files it lists are
// opened once per isolate by their sha256, through the chunk cache.
//
// A route is searched by @reearth/whereabouts/route, as a page or an app can
// do itself over the same files, once admit (admit.ts) lets it. Each
// request searches with a Drive or Walk of its own over the opened files
// (driveOver, walkOver): what a search reads, a few MB of cells kept in
// tens of MB, is freed when it ends, but for the core of a drive's
// hierarchy, which every drive over it reads whole and is kept (coreOf),
// and requests at once in an isolate share no search. A walk with a leg over
// 20 km (longWalk) is searched along a drive off motorways: it opens the
// drive file and its off-motorway hierarchy too, with that hierarchy's core
// (walk-corridor.ts). What is here is the
// HTTP: what was asked, checked; the files' credit, which every answer
// carries (a route is a Produced Work of an ODbL database); and the headers.

import type { MokujiIndex } from "mokuji";
import { DriveCH, driveOver, longWalk, walkOver } from "@reearth/whereabouts/internal/route/open";
import type { CHCore, CorridorDrive, Drive, LonLat, NoRoute, Phases, Route, Walk } from "@reearth/whereabouts/internal/route/open";
import type { ListedFile } from "@reearth/whereabouts/internal/complete";
import type { Refused } from "@reearth/whereabouts/internal/jp";
import { DatasetError, isRecord, loadManifest, messageOf, openListed } from "./dataset.ts";
import { current, remember, serverTiming } from "./read.ts";
import type { BucketEnv, Remembered } from "./read.ts";
import { jsonText } from "./http.ts";
import type { Json } from "./http.ts";

/** The route Worker's bindings (route/wrangler.jsonc): the bucket, and the
 * manifests of the routing files. */
export type RouteEnv = BucketEnv & { ROUTE_DRIVE_MANIFEST?: string; ROUTE_WALK_MANIFEST?: string };

/** Waits for room to search a route of this load, and gives what to call
 * when it is done; null when there was none in time (route-worker.ts). */
export type Admit = (load: Load) => Promise<(() => void) | null>;
/** What a search holds, for admit: a walk with a leg over 20 km is a long
 * walk, searched along a drive. */
export type Load = Mode | "long-walk";

/** How a route is travelled; it reads the routing files of kind jp-<mode>. */
export type Mode = "drive" | "walk";

/** What /v1/jp-route takes, checked (parseRoute). */
export interface RouteInput {
  mode: Mode;
  points: LonLat[];
  /** Drives: what to keep off, in AVOID's order: none, or all of AVOID
   * (motorways kept off, 自動車専用道路 and toll roads where possible, as
   * the package's OFF_MOTORWAYS says). */
  avoid: readonly Avoid[];
  detail: boolean;
}

/** A file a routing manifest lists (pipeline/routing.py assemble). */
interface RoutingFile {
  path: string;
  length: number;
  sha256: string;
}

/** A routing manifest, as scripts/publish.py uploads it: the build's
 * manifest with its paths under `<label>/<kind>/`, and what it was built
 * from, with the label. */
export interface RoutingManifest {
  routing: `jp-${Mode}` | Mode;
  license: string;
  attribution: string;
  files: RoutingFile[];
  build_inputs?: { label?: string };
}

/** Which dataset answered, and what the answer cost, as every answer of
 * the API says. */
interface Described {
  dataset: { name: string; version: string };
  cost: { range_reads: number; bytes: number; rounds: number };
}

/** What /v1/jp-route answers: a route found or not, with the files' credit,
 * which is never null here. The landing page reads its fields (site/app.js,
 * "routes"); change it with them. */
export type RouteBody = (Omit<Route, "stats" | "attribution" | "license"> | Omit<NoRoute, "stats" | "attribution" | "license">) &
  Described & { attribution: string; license: string };

// Two points, and up to three on the way. Legs are searched at once and
// share their reader's cells: a drive of four legs across 関東 held 39 MB
// of the isolate's 128 (docs/api.md, "What a route costs").
export const POINTS_MAX = 5;
/** The header a route's answer names its manifest's ETag in, for the
 * Worker, which takes it off before passing the answer on. */
export const MANIFEST_ETAG = "X-Manifest-Etag";
const CLIENT_MAX_AGE_S = 300;
const COORDINATE = /^-?\d{1,3}(\.\d+)?$/;
const FLAGS = ["", "0", "1", "true", "false"];
// The hierarchies, by preference: over levels 0 and 1, else over level 0
// (pipeline/routing.json), one for drives on motorways and one off them.
const HIERARCHIES = [["drive-ch2.mokuji", "drive-ch.mokuji"], ["drive-ch2-local.mokuji", "drive-ch-local.mokuji"]];

/** What avoid= may name: motorways, 自動車専用道路 and toll roads, the bits
 * 1, 2 and 4 of the drive file's marks. Each could be a switch of its own,
 * but only the three together have a hierarchy (drive-ch*-local), so only
 * the three together are taken for now. */
export const AVOID = ["motorways", "motorroads", "tolls"] as const;
export type Avoid = (typeof AVOID)[number];

/** mode, points, avoid and detail checked, or `{ error }`. */
export function parseRoute(params: URLSearchParams): RouteInput | Refused {
  const mode = params.get("mode");
  if (mode !== "drive" && mode !== "walk") return { error: "mode must be drive or walk" };
  const raw = (params.get("points") ?? "").trim();
  if (!raw) return { error: "points is required" };
  const parts = raw.split(";");
  if (parts.length < 2 || parts.length > POINTS_MAX) {
    return { error: `points must be 2 to ${POINTS_MAX} points, separated by ;` };
  }
  const points: LonLat[] = [];
  for (const part of parts) {
    const xy = part.split(",").map((s) => s.trim());
    const [lon, lat] = xy.map(Number);
    if (xy.length !== 2 || !xy.every((s) => COORDINATE.test(s)) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
      return { error: `each point must be lon,lat in decimal degrees, longitude from -180 to 180 and latitude from -90 to 90: ${part}` };
    }
    points.push([lon, lat]);
  }
  let avoid: readonly Avoid[] = [];
  const a = params.get("avoid");
  if (a !== null && a.trim() !== "") {
    const asked = new Set(a.split(",").map((s) => s.trim()).filter(Boolean));
    const unknown = [...asked].filter((x) => !(AVOID as readonly string[]).includes(x));
    if (unknown.length) return { error: `avoid takes ${AVOID.join(", ")}, not ${unknown.join(", ")}` };
    if (asked.size !== AVOID.length) return { error: `avoid must be ${AVOID.join(",")}, the three together: no other combination is offered yet` };
    if (mode !== "drive") return { error: "avoid is for drives" };
    avoid = AVOID;
  }
  const d = params.get("detail");
  if (d !== null && !FLAGS.includes(d)) return { error: "detail must be 1 or 0" };
  return { mode, points, avoid, detail: d !== "0" && d !== "false" };
}

/** A routing manifest of `mode` (loadManifest's check): of jp-<mode>, or of
 * <mode> as uploaded before the jp- rename (a copy of routing/drive-latest.json
 * as jp-drive-latest.json reads the files where they are). */
export function routingManifest(mode: Mode) {
  return (value: unknown, key: string): RoutingManifest => {
    const ok =
      isRecord(value) &&
      (value.routing === `jp-${mode}` || value.routing === mode) &&
      typeof value.license === "string" &&
      typeof value.attribution === "string" &&
      (value.build_inputs === undefined || (isRecord(value.build_inputs) && ["string", "undefined"].includes(typeof value.build_inputs.label))) &&
      Array.isArray(value.files) &&
      value.files.every((f) => isRecord(f) && typeof f.path === "string" && Number.isInteger(f.length) && typeof f.sha256 === "string");
    if (!ok) throw new DatasetError(503, `${key} is not a manifest of jp-${mode} routing files`);
    return value as unknown as RoutingManifest;
  };
}

/** The file a manifest lists by this name, as openListed reads it (its
 * sha256 keys its chunks), or null. */
export function listed(manifest: RoutingManifest, name: string): ListedFile | null {
  const f = manifest.files.find((x) => x.path === name || x.path.endsWith(`/${name}`));
  return f ? { path: f.path, length: f.length, content_hash: f.sha256 } : null;
}

/** The manifest of a mode's files, or a 503 when none is configured. */
function manifestKey(env: RouteEnv, mode: Mode): string {
  const key = mode === "drive" ? env.ROUTE_DRIVE_MANIFEST : env.ROUTE_WALK_MANIFEST;
  if (!key) throw new DatasetError(503, `no ${mode} routing manifest configured`);
  return key;
}

// A hierarchy file, as openListed keeps it open (one per key and sha256) -> its core
// (DriveCH.readCore), read by a drive over it and kept for the drives after
// it: Japan's drive-ch2 reads 3 MB for it, 47 chunks, and parses 9.5 MB of
// JSON into 15 MB. One core at a time, the last one searched, so that an
// isolate holds 15 MB of cores at most beside the drive it runs (docs/api.md,
// "What a route costs"): a drive off motorways reads its hierarchy's core,
// 13 MB, in place of the one for drives on them, and the next drive on them
// reads theirs again, from the edge cache.
const cores = new Map<MokujiIndex, Remembered<CHCore>>();

/** The core of a hierarchy file, opened, as the isolate keeps it: keyed by
 * the file itself, which DriveCH checks a core against. */
function coreOf(file: MokujiIndex): Promise<CHCore> {
  for (const known of cores.keys()) if (known !== file) cores.delete(known);
  return remember(cores, file, () => DriveCH.readCore(file));
}

/** Drops the hierarchies' cores this isolate holds, as a new isolate starts. For tests. */
export function forgetCores(): void {
  cores.clear();
}

/** Whether a walk is searched along a drive, and reads the drive files as
 * well as its own: one with a leg over 20 km (longWalk). */
export function alongDrive(input: RouteInput): boolean {
  return input.mode === "walk" && longWalk(input.points);
}

/** The ETag a route's answer is kept under (index.ts routeAnswerKey): its
 * mode's manifest's, and for a walk along a drive the drive manifest's
 * after it, as a new drive build may change the walk found along it. */
export function answerEtag(input: RouteInput, etag: string, driveEtag: string | null): string {
  return alongDrive(input) && driveEtag !== null ? `${etag}+${driveEtag}` : etag;
}

/** The drive file and the hierarchy a long walk is searched along: the one
 * for drives off motorways, with its core (coreOf, so one core at a time
 * still: a walk along a drive drops the core for drives on motorways). */
async function openCorridor(env: RouteEnv): Promise<{ drive: () => CorridorDrive; etag: string }> {
  const key = manifestKey(env, "drive");
  const { manifest, etag } = await loadManifest(env, key, routingManifest("drive"));
  const drive = listed(manifest, "drive.mokuji");
  const local = HIERARCHIES[1].map((n) => listed(manifest, n)).find((f) => f !== null);
  if (!drive || !local) throw new DatasetError(503, `${key} lists no drive.mokuji or no hierarchy for drives off motorways`);
  try {
    const [index, file] = await Promise.all([
      openListed(env, key, drive, { residentDictionary: true }),
      openListed(env, key, local, { residentDictionary: true }),
    ]);
    const core = await coreOf(file);
    // A DriveCH of its own for each long leg, as each drive has, so that
    // what one leg's drive read is freed before the next.
    const along = () => driveOver({ drive: index, hierarchies: [file], cores: [core] }).offMotorways;
    if (!along()) throw new Error(`${local.path} is not for drives off motorways`);
    return { drive: () => along()!, etag };
  } catch (e) {
    if (e instanceof DatasetError) throw e;
    throw new DatasetError(503, `${key}: ${messageOf(e)}`);
  }
}

/** A Drive or a Walk for this request, over the files the manifest lists,
 * which the isolate keeps open (openListed), with the core of the hierarchy
 * a drive searches (on motorways or off them) read with the files, once per
 * isolate (coreOf). A walk with `corridor` searches its long legs along it. */
async function open(env: RouteEnv, key: string, manifest: RoutingManifest, mode: Mode, motorways: boolean, corridor: (() => CorridorDrive) | null): Promise<Drive | Walk> {
  const need = (name: string) => {
    const f = listed(manifest, name);
    if (!f) throw new DatasetError(503, `${key} lists no ${name}`);
    return f;
  };
  const maybe = (name: string) => {
    const f = listed(manifest, name);
    return f ? openListed(env, key, f) : null;
  };
  try {
    if (mode === "walk") {
      const [walk, lines] = await Promise.all([openListed(env, key, need("walk.mokuji"), { residentDictionary: true }), maybe("walk-lines.mokuji")]);
      const w = walkOver({ walk, lines, drive: corridor });
      // The line file checked now, not when a walk first reads it.
      await w.graph.openLines();
      return w;
    }
    const chosen = HIERARCHIES.map((names) => names.map((n) => listed(manifest, n)).find((f) => f !== null) ?? null);
    const [drive, lines, ...hierarchies] = await Promise.all([
      openListed(env, key, need("drive.mokuji"), { residentDictionary: true }),
      maybe("drive-lines.mokuji"),
      ...chosen
        .filter((f) => f !== null)
        .map(async (f) => {
          // As DriveCH.openFile opens them.
          const file = await openListed(env, key, f, { residentDictionary: true });
          // Its core read while the drive file opens, if this drive searches it.
          const searched = Boolean(file.attrs?.motorways ?? true) === motorways;
          return { file, core: searched ? await coreOf(file) : null };
        }),
    ]);
    const d = driveOver({
      drive,
      lines,
      hierarchies: hierarchies.map((h) => h.file),
      cores: hierarchies.flatMap((h) => (h.core ? [h.core] : [])),
    });
    // The line file checked now, not when a drive first reads it.
    await d.graph.openLines();
    return d;
  } catch (e) {
    // A file not in the bucket, or a line file or hierarchy not built with
    // the drive file (DriveCH, driveOver): the upload is broken, not the request.
    if (e instanceof DatasetError) throw e;
    throw new DatasetError(503, `${key}: ${messageOf(e)}`);
  }
}

/** GET /v1/jp-route?mode=&points=&avoid=&detail=: the quickest drive or the
 * shortest walk through two points or more (@reearth/whereabouts/route).
 * The search waits for `admit`, and one there is no room for in time is a
 * 503 to try again. */
export async function findRoute(url: URL, env: RouteEnv, json: Json, admit: Admit): Promise<Response> {
  // Each phase's milliseconds, for Server-Timing (timings).
  const phases: Phases = {};
  let t = Date.now();
  const input = parseRoute(url.searchParams);
  if ("error" in input) return json({ error: input.error }, 400);
  const key = manifestKey(env, input.mode);
  t = lap(phases, "request", t);
  const { manifest, etag } = await loadManifest(env, key, routingManifest(input.mode));
  t = lap(phases, "manifest", t);
  const release = await admit(alongDrive(input) ? "long-walk" : input.mode);
  t = lap(phases, "admit", t);
  if (!release) return json({ error: "too many routes are being searched here; try again" }, 503, { "Retry-After": "1" });
  let found: Route | NoRoute;
  let driveEtag: string | null = null;
  try {
    // Without a drive manifest configured, searched as other walks are.
    const along = alongDrive(input) && env.ROUTE_DRIVE_MANIFEST ? await openCorridor(env) : null;
    driveEtag = along?.etag ?? null;
    const router = await open(env, key, manifest, input.mode, input.avoid.length === 0, along?.drive ?? null);
    t = lap(phases, "prepare", t);
    found =
      input.mode === "drive"
        ? await (router as Drive).route(input.points, { motorways: input.avoid.length === 0, detail: input.detail })
        : await (router as Walk).route(input.points, { detail: input.detail });
    t = lap(phases, "route", t);
  } finally {
    release();
  }
  const { stats, attribution, license, ...route } = found;
  // The files' own credit, else the manifest's: one or the other is always
  // given. A walk along a drive has the walk file's alone: the drive only
  // chose which cells to read, and nothing of the drive file is in it.
  const credit = { attribution: attribution ?? manifest.attribution, license: license ?? manifest.license };
  if (!credit.attribution || !credit.license) throw new DatasetError(503, `${key}: the files carry no credit`);
  const value: RouteBody = {
    ...route,
    ...credit,
    dataset: { name: key, version: manifest.build_inputs?.label ?? etag },
    cost: { range_reads: current().stats.reads, bytes: current().stats.bytes, rounds: stats.rounds },
  };
  t = lap(phases, "body", t);
  const text = JSON.stringify(value);
  lap(phases, "stringify", t);
  // The manifest's ETag (answerEtag), by which the Worker keeps the answer
  // (index.ts forwardRoute): its own copy of the manifest may be a minute
  // newer or older.
  return jsonText(text, 200, {
    "Cache-Control": `public, max-age=${CLIENT_MAX_AGE_S}`,
    "Server-Timing": serverTiming(current().stats, timings(phases, stats.phases ?? {})),
    [MANIFEST_ETAG]: answerEtag(input, etag, driveEtag),
  });
}

/** Adds the milliseconds since `since` to `phase`, by Date.now(); gives the time now. */
function lap(phases: Phases, phase: string, since: number): number {
  const now = Date.now();
  phases[phase] = (phases[phase] ?? 0) + (now - since);
  return now;
}

/** A route's phases as Server-Timing entries: this Worker's (request,
 * manifest, admit; prepare, the files opened and a hierarchy's core read;
 * route, the search; body; stringify), then the search's own (RouteStats'
 * phases) as route_<phase>: a walk along a drive's route_corridor is the
 * drive searched (beside route_ends) and the corridor's cells looked up;
 * the drive's own io and search are not in the others. In a Worker the clock moves only with I/O
 * (Phases): a phase of CPU alone, after the last I/O, reads 0, and its CPU
 * is in neither its phase nor `total`. */
function timings(mine: Phases, search: Phases): string[] {
  const dur = (ms: number) => Math.round(ms * 10) / 10;
  return [
    ...Object.entries(mine).map(([name, ms]) => `${name};dur=${dur(ms)}`),
    ...Object.entries(search).map(([name, ms]) => `route_${name};dur=${dur(ms)}`),
  ];
}
