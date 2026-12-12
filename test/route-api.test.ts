// /v1/jp-route over the routing fixtures, uploaded as scripts/publish.py
// uploads routing files (route-files.ts): asked of the Worker, which
// forwards it to the route Worker (src/route-worker.ts, src/route.ts), run
// here as its ROUTE binding. The searches themselves are
// test/route.test.ts's; here, what the Workers add: the files found by
// their manifest, the input checked, the credit in every answer, the reads
// cached, the answers kept, and the searches an isolate lets through at once.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { forgetIsolate } from "../src/dataset.ts";
import { parseRoute, POINTS_MAX } from "../src/route.ts";
import type { RouteEnv } from "../src/route.ts";
import { admit, ADMIT_ROOM } from "../src/admit.ts";
import type { LonLat } from "@reearth/whereabouts/internal/route/open";
import { LABEL, routeService, settleRoutes, uploadRouting } from "./route-files.ts";
import type { RouteFixtures } from "./route-files.ts";

// An answer as the tests read it, field by field, as a client would.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = any;

const env = workerEnv as unknown as Env & RouteFixtures;

// The town's grid, as make.py lays it out (route.test.ts).
const street = (r: number, c: number): LonLat => [139.6 + c * 0.001105, 35.6 + r * 0.000898];
const path = (r: number, c: number): LonLat => [139.7 + c * 0.000276, 35.66 + r * 0.000225];
const points = (...ps: LonLat[]) => ps.map((p) => p.join(",")).join(";");

beforeAll(async () => {
  await uploadRouting("drive");
  await uploadRouting("walk");
});

/** The Worker asked, with the route Worker given these bindings, and the
 * Worker the same manifests, as the two have in production. `fresh`: not
 * answered from the answer cache (Cache-Control: no-cache), so that the
 * route Worker searches. */
async function callWith(query: string, routeEnv: unknown, mainEnv: Partial<Env> = {}, fresh = false) {
  const ctx = createExecutionContext();
  const { ROUTE_DRIVE_MANIFEST, ROUTE_WALK_MANIFEST } = routeEnv as RouteEnv;
  const e = { ...env, ROUTE_DRIVE_MANIFEST, ROUTE_WALK_MANIFEST, ROUTE: routeService(routeEnv as RouteEnv), ...mainEnv } as Env;
  const headers: Record<string, string> = fresh ? { "Cache-Control": "no-cache" } : {};
  const res = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>(`https://whereabouts.test/v1/jp-route?${query}`, { headers }), e, ctx);
  // Let the chunk cache writes land before the next request.
  await waitOnExecutionContext(ctx);
  await settleRoutes();
  return res;
}

const call = (query: string, e: unknown = env, fresh = false) => callWith(query, e, {}, fresh);

function timing(res: Response, name: string): number | null {
  const m = new RegExp(`${name};desc="(\\d+)"`).exec(res.headers.get("Server-Timing") ?? "");
  return m ? Number(m[1]) : null;
}

describe("GET /v1/jp-route", () => {
  it("drives across town by the motorway, with its line, roads, instructions and credit", async () => {
    const res = await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const body: Answer = await res.json();
    // As @reearth/whereabouts/route finds it (route.test.ts).
    expect(body).toMatchObject({ found: true, mode: "drive", seconds: 333, metres: 3398, detail: true });
    expect(body.junctions.map((j: Answer) => j.name)).toEqual(["西IC", "東IC"]);
    expect(body.roads.some((r: Answer) => r.name === "テスト高速道路")).toBe(true);
    expect(body.geometry[0]).toHaveLength(2);
    expect(body.legs).toHaveLength(1);
    expect(body.legs[0].line).toEqual([0, body.geometry.length - 1]);
    expect(body.instructions[0].type).toBe("depart");
    expect(body.instructions.at(-1).type).toBe("arrive");
    // The files' own credit, which the answer always carries.
    expect(body.license).toBe("ODbL-1.0");
    expect(body.attribution).toContain("© OpenStreetMap contributors");
    expect(body.attribution).toContain("Overture Maps Foundation");
    expect(body.dataset).toEqual({ name: "fixtures/route/jp-drive-latest.json", version: LABEL });
    expect(body.cost.rounds).toBeGreaterThan(0);
    expect(body.cost.range_reads).toBeGreaterThan(0);
    expect(body.cost.bytes).toBeGreaterThan(body.cost.range_reads);
    expect(body.stats).toBeUndefined();
  });

  it("keeps off motorways, and toll roads where it can, with avoid=motorways,motorroads,tolls", async () => {
    const body: Answer = await (await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}&avoid=motorways,motorroads,tolls`)).json();
    expect(body.seconds).toBe(792);
    expect(body.roads.some((r: Answer) => r.name === "テスト高速道路")).toBe(false);
    // テスト有料道路, a toll road of class trunk, is kept off too, and taken without avoid.
    const ends = points(street(0, 0), street(0, 33));
    const by: Answer = await (await call(`mode=drive&points=${ends}`)).json();
    expect(by.roads.some((r: Answer) => r.name === "テスト有料道路")).toBe(true);
    const off: Answer = await (await call(`mode=drive&points=${ends}&avoid=motorways,motorroads,tolls`)).json();
    expect(off.found).toBe(true);
    expect(off.roads.some((r: Answer) => r.name === "テスト有料道路")).toBe(false);
    // テスト有料橋, a toll road that is the only way, is taken, and the time is the time driven.
    const beyond = points(street(0, 30), street(0, 37));
    const plain: Answer = await (await call(`mode=drive&points=${beyond}`)).json();
    const only: Answer = await (await call(`mode=drive&points=${beyond}&avoid=motorways,motorroads,tolls`)).json();
    expect(only.roads.some((r: Answer) => r.name === "テスト有料橋")).toBe(true);
    expect(only.seconds).toBe(plain.seconds);
  });

  it("joins the vertices straight, without names, with detail=0", async () => {
    const body: Answer = await (await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}&detail=0`)).json();
    expect(body).toMatchObject({ found: true, seconds: 333, detail: false, junctions: [] });
    expect(body.steps.every((s: Answer) => s.name === null)).toBe(true);
    expect(body.attribution).toContain("© OpenStreetMap contributors");
  });

  it("goes through points on the way, a leg each", async () => {
    const body: Answer = await (await call(`mode=drive&points=${points(street(5, 2), street(12, 10), street(12, 20))}`)).json();
    expect(body.legs).toHaveLength(2);
    expect(body.legs[0].line[1]).toBe(body.legs[1].line[0]);
    expect(body.instructions.filter((i: Answer) => i.type === "waypoint")).toHaveLength(1);
    expect(body.seconds).toBe(body.legs[0].seconds + body.legs[1].seconds);
  });

  it("walks, at 80 m a minute, along the ways", async () => {
    const body: Answer = await (await call(`mode=walk&points=${points(path(2, 2), path(40, 30))}`)).json();
    expect(body).toMatchObject({ found: true, mode: "walk", detail: true, license: "ODbL-1.0" });
    expect(body.metres).toBeGreaterThan(0);
    expect(body.seconds).toBe(body.legs.reduce((t: number, l: { seconds: number }) => t + l.seconds, 0));
    expect(Math.abs(body.seconds - (body.metres / 80) * 60)).toBeLessThan(2);
    expect(body.attribution).toContain("OpenStreetMap");
    expect(body.dataset).toEqual({ name: "fixtures/route/jp-walk-latest.json", version: LABEL });
  });

  it("says why there is no route, with the credit still", async () => {
    // Over 100 km in a straight line: refused before anything is read.
    const far: Answer = await (await call(`mode=walk&points=${points(path(0, 0), [141, 35.66])}`)).json();
    expect(far).toMatchObject({ found: false, mode: "walk", reason: "too-far", leg: 0, license: "ODbL-1.0" });
    expect(far.attribution).toContain("OpenStreetMap");
    expect(far.cost.rounds).toBe(0);
    // A point where the town has no road.
    const res = await call(`mode=drive&points=${points(street(16, 0), [140.5, 36.5])}`);
    expect(res.status).toBe(200);
    const none: Answer = await res.json();
    expect(none).toMatchObject({ found: false, mode: "drive", reason: "no-road-near", leg: 0 });
    expect(none.attribution).toContain("Overture Maps Foundation");
  });

  // Each fixture is one chunk or two, so this shows the reads go through the
  // chunk cache, not how much a search over real files shares (docs/api.md,
  // "What a route costs", measured over 関東's).
  it("reads through the chunk cache: the same drive again reads nothing from R2", async () => {
    // Files listed under a version no chunk has been cached under yet.
    forgetIsolate();
    await uploadRouting("drive", undefined, "fixtures/route/cold-latest.json", "cold");
    const cold = { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/cold-latest.json" } as unknown as Env;
    const q = `mode=drive&points=${points(street(3, 3), street(30, 30))}`;
    const call = (query: string) => callWith(query, cold, {}, true);
    const first = await call(q);
    expect(timing(first, "chunk_miss")).toBeGreaterThan(0);
    const again = await call(q);
    expect(timing(again, "chunk_miss")).toBe(0);
    expect(timing(again, "chunk_hit")).toBeGreaterThan(0);
    // Nor does a drive nearby, in a new isolate: the edge cache is the data center's.
    forgetIsolate();
    const near = await call(`mode=drive&points=${points(street(4, 3), street(30, 29))}`);
    expect((await near.json<Answer>()).found).toBe(true);
    expect(timing(near, "chunk_miss")).toBe(0);
    // And the manifest is not read from R2 again in the isolate that has it.
    expect(/r2_meta;desc="0"/.test((await call(q)).headers.get("Server-Timing") ?? "")).toBe(true);
  });

  it("keeps an answer, and answers the same request again from it, with nothing read", async () => {
    const q = `mode=drive&points=${points(street(2, 4), street(28, 31))}&detail=1`;
    const first = await call(q);
    expect(first.status).toBe(200);
    const st = first.headers.get("Server-Timing") ?? "";
    expect(st).toContain(`answer;desc="miss"`);
    expect(st).toMatch(/forward;dur=\d+/);
    // The route Worker's own timing, passed on, with its phases and the search's.
    expect(st).toMatch(/total;dur=\d+/);
    for (const phase of ["request", "manifest", "admit", "prepare", "route", "body", "stringify", "route_ends", "route_search", "route_detail", "route_join", "route_instructions"]) {
      expect(st).toMatch(new RegExp(`(^|, )${phase};dur=[\\d.]+(,|$)`));
    }
    const searched: Answer = await first.json();
    expect(searched.cost.rounds).toBeGreaterThan(0);
    // The same parameters in another order are the same request.
    const again = await call(`detail=1&points=${points(street(2, 4), street(28, 31))}&mode=drive`);
    expect(again.status).toBe(200);
    expect(again.headers.get("Server-Timing")).toContain(`answer;desc="hit"`);
    expect(again.headers.get("Server-Timing")).not.toContain("forward");
    expect(again.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(again.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const kept: Answer = await again.json();
    expect(kept.cost).toEqual({ range_reads: 0, bytes: 0, rounds: 0 });
    expect(kept.searched_cost).toEqual(searched.cost);
    expect({ ...kept, cost: null, searched_cost: undefined }).toEqual({ ...searched, cost: null });
    // Asked not to be answered from a cache, it is searched again.
    const fresh = await call(q, env, true);
    expect(fresh.headers.get("Server-Timing")).toContain("forward");
    expect(fresh.headers.get("Server-Timing")).toContain(`answer;desc="miss"`);
    expect((await fresh.json<Answer>()).cost.rounds).toBeGreaterThan(0);
    // An answer is kept under its manifest, by key and ETag: files listed by
    // another manifest are searched.
    await uploadRouting("drive", undefined, "fixtures/route/again-latest.json", "again");
    const other = await call(q, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/again-latest.json" });
    expect(other.headers.get("Server-Timing")).toContain(`answer;desc="miss"`);
    // No route is an answer too, and kept.
    const none = `mode=drive&points=${points(street(16, 0), [140.5, 36.5])}`;
    expect((await (await call(none)).json<Answer>()).found).toBe(false);
    expect((await call(none)).headers.get("Server-Timing")).toContain(`answer;desc="hit"`);
    // A request asked not to be answered from a cache is searched, and its answer kept.
    const later = `mode=drive&points=${points(street(3, 9), street(27, 22))}`;
    expect((await call(later, env, true)).headers.get("Server-Timing")).toContain("forward");
    expect((await call(later)).headers.get("Server-Timing")).toContain(`answer;desc="hit"`);
    // An answer from files other than the ones the Worker's manifest names
    // (the route Worker's copy of it a minute older, say) is not kept.
    const mixed = `mode=drive&points=${points(street(6, 2), street(20, 30))}`;
    const elsewhere = { ROUTE_DRIVE_MANIFEST: "fixtures/route/jp-drive-latest.json" } as unknown as Partial<Env>;
    const routeOn = { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/again-latest.json" };
    expect((await callWith(mixed, routeOn, elsewhere)).status).toBe(200);
    expect((await callWith(mixed, routeOn, elsewhere)).headers.get("Server-Timing")).toContain(`answer;desc="miss"`);
    // The route Worker's header for it is not passed on.
    expect((await call(mixed)).headers.get("X-Manifest-Etag")).toBeNull();
  });

  it("searches a walk over 20 km along a drive, and keeps its answer under the drive's manifest too", async () => {
    // 23 km east of the paths there are none (nor roads): the drive files
    // are opened and searched, and the walk says where it has no path.
    const q = `mode=walk&points=${points(path(2, 2), [139.95, 35.66])}`;
    const res = await call(q, env, true);
    expect(res.status).toBe(200);
    const body: Answer = await res.json();
    expect(body).toMatchObject({ found: false, mode: "walk", reason: "no-road-near", leg: 0, license: "ODbL-1.0" });
    // The walk file's credit alone, and its dataset.
    expect(body.attribution).not.toContain("Overture");
    expect(body.dataset).toEqual({ name: "fixtures/route/jp-walk-latest.json", version: LABEL });
    expect(res.headers.get("Server-Timing")).toMatch(/route_corridor;dur=[\d.]+/);
    expect((await call(q)).headers.get("Server-Timing")).toContain(`answer;desc="hit"`);
    // The route Worker names both manifests' ETags; a short walk, its own.
    const searched = await routeService().fetch(`https://whereabouts.test/v1/jp-route?${q}`);
    const short = await routeService().fetch(`https://whereabouts.test/v1/jp-route?mode=walk&points=${points(path(2, 2), path(4, 4))}`);
    expect(searched.headers.get("X-Manifest-Etag")).toBe(`${short.headers.get("X-Manifest-Etag")}+${(await env.reearth_places.head("fixtures/route/jp-drive-latest.json"))!.etag}`);
    await settleRoutes();
    // Another drive build is another answer.
    await uploadRouting("drive", undefined, "fixtures/route/along-latest.json", "along");
    expect((await call(q, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/along-latest.json" })).headers.get("Server-Timing")).toContain(`answer;desc="miss"`);
    // With no drive manifest configured, it is searched as other walks are.
    const alone = await call(q, { ...env, ROUTE_DRIVE_MANIFEST: undefined }, true);
    expect(alone.status).toBe(200);
    expect((await alone.json<Answer>()).reason).toBe("no-road-near");
    expect(alone.headers.get("Server-Timing")).not.toContain("route_corridor");
    // A drive manifest without a hierarchy for drives off motorways cannot be walked along.
    await uploadRouting("drive", { "drive.mokuji": env.FIXTURE_DRIVE, "drive-ch2.mokuji": env.FIXTURE_DRIVE_CH2 }, "fixtures/route/onlyon-latest.json");
    const broken = await call(q, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/onlyon-latest.json" }, true);
    expect(broken.status).toBe(503);
    expect((await broken.json<Answer>()).error).toMatch(/no hierarchy for drives off motorways/);
  });

  it("refuses what is not a route with 400, in the API's error format", async () => {
    const two = points(street(1, 1), street(2, 2));
    const cases: [string, string][] = [
      [`points=${two}`, "mode must be drive or walk"],
      [`mode=bike&points=${two}`, "mode must be drive or walk"],
      ["mode=drive", "points is required"],
      [`mode=drive&points=${points(street(1, 1))}`, `points must be 2 to ${POINTS_MAX} points`],
      [`mode=drive&points=${points(...Array.from({ length: POINTS_MAX + 1 }, (_, i) => street(i, i)))}`, `points must be 2 to ${POINTS_MAX} points`],
      ["mode=drive&points=139.6,35.6;139.7", "each point must be lon,lat"],
      ["mode=drive&points=139.6,35.6;35.6,139.7", "each point must be lon,lat"],
      ["mode=drive&points=139.6,35.6;1e2,35", "each point must be lon,lat"],
      [`mode=walk&points=${two}&avoid=motorways,motorroads,tolls`, "avoid is for drives"],
      [`mode=drive&points=${two}&avoid=motorways`, "avoid must be motorways,motorroads,tolls, the three together"],
      [`mode=drive&points=${two}&avoid=tolls,motorroads`, "avoid must be motorways,motorroads,tolls, the three together"],
      [`mode=drive&points=${two}&avoid=ferries`, "avoid takes motorways, motorroads, tolls, not ferries"],
      [`mode=drive&points=${two}&detail=yes`, "detail must be 1 or 0"],
    ];
    for (const [q, error] of cases) {
      const res = await call(q);
      expect(res.status, q).toBe(400);
      const body: Answer = await res.json();
      expect(Object.keys(body)).toEqual(["error"]);
      expect(body.error, q).toContain(error);
    }
  });

  it("parses points as lon,lat, and the flags", () => {
    expect(parseRoute(new URLSearchParams("mode=drive&points=139.6,35.6; 139.7 ,35.7&avoid=tolls, motorways,motorroads&detail=0"))).toEqual({
      mode: "drive", points: [[139.6, 35.6], [139.7, 35.7]], avoid: ["motorways", "motorroads", "tolls"], detail: false,
    });
    expect(parseRoute(new URLSearchParams("mode=walk&points=-1,2;3,-4&detail="))).toMatchObject({ avoid: [], detail: true });
  });

  it("answers 503 until the manifest is uploaded, or when it is not one of routing files", async () => {
    const missing = await call(`mode=drive&points=${points(street(1, 1), street(2, 2))}`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/none.json" } as unknown as Env);
    expect(missing.status).toBe(503);
    expect(Object.keys(await missing.json<Answer>())).toEqual(["error"]);
    // A walk's manifest where the drives' should be.
    await uploadRouting("walk", undefined, "fixtures/route/walk-as-drive.json");
    const wrong = await call(`mode=drive&points=${points(street(1, 1), street(2, 2))}`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/walk-as-drive.json" } as unknown as Env);
    expect(wrong.status).toBe(503);
    expect((await wrong.json<Answer>()).error).toContain("not a manifest of jp-drive routing files");
  });

  it("reads a manifest uploaded before the jp- rename, its files under <label>/drive/", async () => {
    await uploadRouting("drive", undefined, "fixtures/route/old-drive-latest.json", "old", "drive");
    const res = await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/old-drive-latest.json" } as unknown as Env);
    expect(res.status).toBe(200);
    const body: Answer = await res.json();
    expect(body.found).toBe(true);
    expect(body.dataset).toEqual({ name: "fixtures/route/old-drive-latest.json", version: LABEL });
  });

  it("refuses a line file not built with the drive file, as a fault of the upload", async () => {
    forgetIsolate();
    await uploadRouting("drive", { "drive.mokuji": env.FIXTURE_DRIVE, "drive-lines.mokuji": env.FIXTURE_OTHER_DRIVE_LINES }, "fixtures/route/mixed-latest.json");
    const res = await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/mixed-latest.json" } as unknown as Env);
    expect(res.status).toBe(503);
    expect((await res.json<Answer>()).error).toContain("line file");
    // Without detail too: the files are checked as they are opened.
    const plain = await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}&detail=0`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/mixed-latest.json" } as unknown as Env);
    expect(plain.status).toBe(503);
  });

  it("drives without a hierarchy when the manifest lists none", async () => {
    forgetIsolate();
    await uploadRouting("drive", { "drive.mokuji": env.FIXTURE_DRIVE, "drive-lines.mokuji": env.FIXTURE_DRIVE_LINES }, "fixtures/route/levels-latest.json");
    const body: Answer = await (await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}`, { ...env, ROUTE_DRIVE_MANIFEST: "fixtures/route/levels-latest.json" } as unknown as Env)).json();
    expect(body).toMatchObject({ found: true, seconds: 333 });
  });

  it("lets one drive, one long walk or three walks search at once in an isolate, and turns the rest away in time", async () => {
    expect(ADMIT_ROOM).toBe(3);
    const drive = (await admit("drive", 0))!;
    expect(drive).not.toBeNull();
    expect(await admit("walk", 0)).toBeNull();
    // Waited for: room is made by the drive ending while the walk waits.
    const waiting = admit("walk", 1000);
    drive();
    drive(); // a second call gives back nothing more
    const walks = [(await waiting)!, (await admit("walk", 0))!, (await admit("walk", 0))!];
    expect(walks.every(Boolean)).toBe(true);
    expect(await admit("walk", 0)).toBeNull();
    expect(await admit("drive", 0)).toBeNull();
    walks.forEach((w) => w());
    const again = await admit("drive", 0);
    expect(again).not.toBeNull();
    again!();
    // A walk with a leg over 20 km takes the room of a drive, both ways.
    const long = (await admit("long-walk", 0))!;
    expect(long).not.toBeNull();
    expect(await admit("walk", 0)).toBeNull();
    long();
    const short = (await admit("walk", 0))!;
    expect(await admit("long-walk", 0)).toBeNull();
    short();
    // First come, first served: a walk does not go past a drive waiting for room.
    const walk = (await admit("walk", 0))!;
    const drive2 = admit("drive", 1000);
    expect(await admit("walk", 0)).toBeNull();
    walk();
    const d2 = (await drive2)!;
    expect(d2).not.toBeNull();
    d2();
    // A hold its request never gave back (cancelled) ends by itself.
    expect(await admit("drive", 0, 0)).not.toBeNull();
    const after = await admit("drive", 0);
    expect(after).not.toBeNull();
    after!();
    const holding = (await admit("drive", 0))!;
    // A request turned away is a 503 to try again.
    const busy = await call(`mode=drive&points=${points(street(16, 0), street(16, 33))}`, env, true);
    holding();
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("1");
    // With two walks held, a short walk is let through and a 23 km one is not.
    const two = [(await admit("walk", 0))!, (await admit("walk", 0))!];
    const near = await call(`mode=walk&points=${points(path(2, 2), path(3, 3))}`, env, true);
    const far = await call(`mode=walk&points=${points(path(2, 2), [139.95, 35.66])}`, env, true);
    two.forEach((w) => w());
    expect(near.status).toBe(200);
    expect(far.status).toBe(503);
  }, 20000);

  it("answers 503 when the route Worker is not bound, or fails", async () => {
    const q = `mode=drive&points=${points(street(16, 0), street(16, 33))}`;
    const unbound = await callWith(q, env, { ROUTE: undefined });
    expect(unbound.status).toBe(503);
    const failing = { fetch: () => Promise.reject(new Error("isolate exceeded its memory limit")) } as unknown as Fetcher;
    const failed = await callWith(q, env, { ROUTE: failing }, true);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(Object.keys(await failed.json<Answer>())).toEqual(["error"]);
    // A 5xx the runtime makes (no CORS headers) is answered as the Worker's own 503.
    const killed = { fetch: async () => new Response("Worker exceeded memory limit.", { status: 503 }) } as unknown as Fetcher;
    const answered = await callWith(q, env, { ROUTE: killed }, true);
    expect(answered.status).toBe(503);
    expect(answered.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(answered.headers.get("Retry-After")).toBe("1");
  });
});
