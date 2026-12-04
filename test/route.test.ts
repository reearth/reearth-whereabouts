// @reearth/whereabouts/route over the routing fixtures (test/fixtures/route,
// rebuilt by its build.sh from make.py's made-up town): a grid of streets
// with main roads, a one-way street, a motorway and a turn a car may not
// make, and a grid of paths with named ways and steps.

import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DriveCH, DriveGraph, directionOf, driveOver, instructions, longWalk, openDrive, openWalk, turnAngle } from "@reearth/whereabouts/route";
import { Groups, Heap, KeyMap, SlotHeap, packed } from "../packages/whereabouts/src/route/shared.ts";
import { States } from "../packages/whereabouts/src/route/states.ts";
import type { LonLat, NoRoute, Route } from "@reearth/whereabouts/route";
import { MokujiIndex } from "mokuji";
import type { Source } from "mokuji";

// The bindings vitest.config.ts adds: the fixtures' bytes.
interface Fixtures {
  FIXTURE_DRIVE: ArrayBuffer;
  FIXTURE_DRIVE_LINES: ArrayBuffer;
  FIXTURE_DRIVE_CH: ArrayBuffer;
  FIXTURE_DRIVE_CH_LOCAL: ArrayBuffer;
  FIXTURE_DRIVE_CH2: ArrayBuffer;
  FIXTURE_DRIVE_CH2_LOCAL: ArrayBuffer;
  FIXTURE_WALK: ArrayBuffer;
  FIXTURE_WALK_LINES: ArrayBuffer;
  FIXTURE_OTHER_DRIVE: ArrayBuffer;
  FIXTURE_OTHER_DRIVE_LINES: ArrayBuffer;
  FIXTURE_OTHER_WALK_LINES: ArrayBuffer;
}
const env = workerEnv as unknown as Fixtures;

/** A file's bytes as a mokuji Source, counting its reads. */
function source(buffer: ArrayBuffer): Source & { reads: number } {
  const s = {
    reads: 0,
    read(offset: number, length: number) {
      s.reads++;
      return new Uint8Array(buffer.slice(offset, offset + length));
    },
  };
  return s;
}

// The town's grid, as make.py lays it out: street r (north) by c (east).
const street = (r: number, c: number): LonLat => [139.6 + c * 0.001105, 35.6 + r * 0.000898];
const path = (r: number, c: number): LonLat => [139.7 + c * 0.000276, 35.66 + r * 0.000225];

const drive = () =>
  openDrive(source(env.FIXTURE_DRIVE), {
    lines: source(env.FIXTURE_DRIVE_LINES),
    hierarchies: [source(env.FIXTURE_DRIVE_CH2), source(env.FIXTURE_DRIVE_CH2_LOCAL)],
  });
const walk = () => openWalk(source(env.FIXTURE_WALK), { lines: source(env.FIXTURE_WALK_LINES) });

function found(r: Route | NoRoute): Route {
  if (!r.found) throw new Error(`no route: ${r.message}`);
  return r;
}
const roadNames = (r: Route) => r.roads.map((x) => x.name ?? x.routes.map((t) => t.name ?? t.ref).join("/"));

describe("drive", () => {
  it("takes the motorway across town, along its line, naming its roads and interchanges", async () => {
    const r = found(await (await drive()).route([street(16, 0), street(16, 33)]));
    expect(r.mode).toBe("drive");
    expect(r.seconds).toBe(333);
    expect(r.metres).toBe(3398);
    expect(r.detail).toBe(true);
    expect(roadNames(r)).toContain("テスト高速道路");
    expect(r.junctions.map((j) => j.name)).toEqual(["西IC", "東IC"]);
    expect(r.junctions.map((j) => j.kind)).toEqual(["motorway_junction", "motorway_junction"]);
    // The motorway's line bends between its vertices: more points than vertices.
    expect(r.geometry.length).toBeGreaterThan(r.steps.length + 1);
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0].line).toEqual([0, r.geometry.length - 1]);
    // The credit and license to show with it: OSM's ODbL and Overture's citation.
    expect(r.license).toBe("ODbL-1.0");
    expect(r.attribution).toContain("© OpenStreetMap contributors");
    expect(r.attribution).toContain("Overture Maps Foundation");
    const onto = r.instructions.find((i) => i.name === "テスト高速道路")!;
    expect(onto).toMatchObject({ type: "turn", junction: "西IC" });
    expect(r.instructions[0].type).toBe("depart");
    expect(r.instructions[r.instructions.length - 1].type).toBe("arrive");
    expect(r.instructions.reduce((t, i) => t + i.metres, 0)).toBeCloseTo(r.metres, -1);
  });

  it("keeps off motorways when asked, by the off-motorway hierarchy, as the levels do", async () => {
    const d = await drive();
    const r = found(await d.route([street(16, 0), street(16, 33)], { motorways: false }));
    expect(r.seconds).toBe(792);
    expect(roadNames(r)).not.toContain("テスト高速道路");
    const levels = found(await d.route([street(16, 0), street(16, 33)], { motorways: false, hierarchy: false }));
    expect(levels.seconds).toBe(r.seconds);
  });

  it("keeps off a toll road off motorways, which a drive on motorways takes", async () => {
    // テスト有料道路, a trunk road with the bits prepare.py gives a toll
    // road or 自動車専用道路, runs south of row 0 from column 4 to 28.
    const d = await drive();
    const by = found(await d.route([street(0, 0), street(0, 33)]));
    expect(roadNames(by)).toContain("テスト有料道路");
    for (const hierarchy of [true, false]) {
      const off = found(await d.route([street(0, 0), street(0, 33)], { motorways: false, hierarchy }));
      expect(roadNames(off)).not.toContain("テスト有料道路");
      expect(off.geometry.every(([, lat]) => lat >= street(0, 0)[1] - 1e-6)).toBe(true);
      expect(off.seconds).toBeGreaterThan(by.seconds!);
    }
  });

  it("keeps each edge's motorway bits in its cell, for hierarchies that keep off some of them", async () => {
    // `hb`, beside `h`: 1 motorway, 2 自動車専用道路, 4 toll; omitted where all are 1.
    const g = await DriveGraph.open(source(env.FIXTURE_DRIVE), { lines: null });
    const index = await MokujiIndex.open(source(env.FIXTURE_DRIVE));
    const level0 = Array.from({ length: g.levelStarts[1] }, (_, d) => d);
    const bits = (await index.payloadSpan(level0)).flatMap((text) => {
      const doc = JSON.parse(text) as { h?: number[]; hb?: number[] };
      return doc.hb ?? (doc.h ?? []).map(() => 1);
    });
    expect(new Set(bits)).toEqual(new Set([1, 6]));
  });

  it("finds the same drives with the hierarchies as with the levels", async () => {
    const pairs: [LonLat, LonLat][] = [[street(3, 3), street(30, 30)], [street(5, 2), street(12, 10)], [street(20, 30), street(20, 2)]];
    for (const ch of [[env.FIXTURE_DRIVE_CH, env.FIXTURE_DRIVE_CH_LOCAL], [env.FIXTURE_DRIVE_CH2, env.FIXTURE_DRIVE_CH2_LOCAL]]) {
      const d = await openDrive(source(env.FIXTURE_DRIVE), { lines: source(env.FIXTURE_DRIVE_LINES), hierarchies: ch.map(source) });
      for (const [a, b] of pairs) {
        for (const motorways of [true, false]) {
          const withCH = found(await d.route([a, b], { motorways }));
          const levels = found(await d.route([a, b], { motorways, hierarchy: false }));
          expect(withCH.seconds).toBe(levels.seconds);
          expect(withCH.geometry).toEqual(levels.geometry);
        }
      }
    }
  });

  it("does not make the turn the file bans, nor drive a one-way street the wrong way", async () => {
    // Left from 桜通り onto けやき通り at 桜通り交差点 is banned: the drive goes round.
    const d = await drive();
    const r = found(await d.route([street(5, 2), street(12, 10)]));
    expect(r.seconds).toBe(182);
    // Nowhere does the line come from the west into 桜通り交差点 and leave it north.
    const [x, y] = street(5, 10);
    const at = (p: LonLat) => Math.abs(p[0] - x) < 1e-6 && Math.abs(p[1] - y) < 1e-6;
    const turned = r.geometry.some((p, i) => at(p) && i > 0 && i + 1 < r.geometry.length && r.geometry[i - 1][0] < x && r.geometry[i + 1][1] > y);
    expect(turned).toBe(false);
    const ignoring = await (await DriveGraph.open(source(env.FIXTURE_DRIVE), { lines: null })).route(street(5, 2), street(12, 10), { turns: false });
    expect(ignoring.seconds).toBe(155);
    // Row 20 is one-way, eastbound: westward, the drive leaves it (off the
    // motorway, which would be quicker either way).
    const west = found(await d.route([street(20, 30), street(20, 2)], { hierarchy: false, motorways: false }));
    expect(west.geometry.some(([, lat]) => Math.abs(lat - street(20, 0)[1]) > 1e-6)).toBe(true);
    const east = found(await d.route([street(20, 2), street(20, 30)], { hierarchy: false, motorways: false }));
    expect(east.geometry.every(([, lat]) => Math.abs(lat - street(20, 0)[1]) < 1e-6)).toBe(true);
  });

  it("goes through points on the way, a leg each, and says where each is reached", async () => {
    const d = await drive();
    const points = [street(5, 2), street(12, 10), street(12, 20)];
    const r = found(await d.route(points));
    expect(r.legs).toHaveLength(2);
    const [one, two] = await Promise.all([d.route(points.slice(0, 2)), d.route(points.slice(1))]).then((x) => x.map(found));
    expect(r.legs.map((l) => l.seconds)).toEqual([one.seconds, two.seconds]);
    expect(r.seconds).toBe(one.seconds! + two.seconds!);
    expect(r.metres).toBe(one.metres + two.metres);
    expect(r.legs[0].line[1]).toBe(r.legs[1].line[0]);
    expect(r.legs[0].to).toEqual(points[1]);
    const waypoint = r.instructions.find((i) => i.type === "waypoint")!;
    expect(waypoint.at).toBe(r.legs[1].line[0]);
    expect(r.instructions.filter((i) => i.type === "waypoint")).toHaveLength(1);
  });

  it("reads nothing of the line file without detail, and then the vertices joined straight", async () => {
    const lines = source(env.FIXTURE_DRIVE_LINES);
    const d = await openDrive(source(env.FIXTURE_DRIVE), { lines, hierarchies: [source(env.FIXTURE_DRIVE_CH2)] });
    const plain = found(await d.route([street(3, 3), street(30, 30)], { detail: false }));
    expect(lines.reads).toBe(0);
    expect(plain.detail).toBe(false);
    expect(plain.junctions).toEqual([]);
    expect(plain.steps.every((s) => s.name === null)).toBe(true);
    const full = found(await d.route([street(3, 3), street(30, 30)]));
    expect(lines.reads).toBeGreaterThan(0);
    expect(full.seconds).toBe(plain.seconds);
    expect(full.geometry.length).toBeGreaterThan(plain.geometry.length);
    expect(roadNames(full)).toEqual(expect.arrayContaining(["桜通り", "けやき通り", "国道1号"]));
  });

  it("drives the same over a hierarchy's core read once and given to each drive, which then does not read it", async () => {
    const [file, lines, ch2, ch2Local] = await Promise.all(
      [env.FIXTURE_DRIVE, env.FIXTURE_DRIVE_LINES, env.FIXTURE_DRIVE_CH2, env.FIXTURE_DRIVE_CH2_LOCAL].map((b) => MokujiIndex.open(source(b), { residentDictionary: true })),
    );
    const cores = await Promise.all([DriveCH.readCore(ch2), DriveCH.readCore(ch2Local)]);
    const pairs: [LonLat, LonLat][] = [[street(3, 3), street(30, 30)], [street(16, 0), street(16, 33)], [street(20, 30), street(20, 2)]];
    for (const [a, b] of pairs) {
      for (const motorways of [true, false]) {
        const read = driveOver({ drive: file, lines, hierarchies: [ch2, ch2Local] });
        const given = driveOver({ drive: file, lines, hierarchies: [ch2, ch2Local], cores });
        const mine = found(await given.route([a, b], { motorways }));
        const theirs = found(await read.route([a, b], { motorways }));
        const { stats: _a, ...x } = mine;
        const { stats: _b, ...y } = theirs;
        expect(x).toEqual(y);
        expect(mine.stats.rounds).toBe(theirs.stats.rounds);
        // The core given is the cell the other drive read, and was not read again.
        const core = cores[motorways ? 0 : 1].cell;
        expect((motorways ? read.onMotorways : read.offMotorways)!.chCells.get(core.doc)!.e).toEqual(core.e);
        expect((motorways ? given.onMotorways : given.offMotorways)!.chCells.get(core.doc)).toBe(core);
        expect(mine.stats.bytes).toBeLessThan(theirs.stats.bytes);
      }
    }
    expect(() => new DriveCH(new DriveGraph(file, { source: lines }), ch2Local, cores[0])).toThrow(/core read from another file/);
  });

  it("refuses a line file or a hierarchy built with another drive file", async () => {
    const d = await openDrive(source(env.FIXTURE_DRIVE), { lines: source(env.FIXTURE_OTHER_DRIVE_LINES) });
    await expect(d.route([street(3, 3), street(30, 30)])).rejects.toThrow(/not built with this drive\.mokuji/);
    // Without its detail, the line file is not opened, and the drive is found.
    expect(found(await d.route([street(3, 3), street(30, 30)], { detail: false })).seconds).toBe(638);
    await expect(openDrive(source(env.FIXTURE_OTHER_DRIVE), { hierarchies: [source(env.FIXTURE_DRIVE_CH2)] })).rejects.toThrow(/not built against this drive\.mokuji/);
    await expect(openDrive(source(env.FIXTURE_DRIVE), { hierarchies: [source(env.FIXTURE_DRIVE_CH), source(env.FIXTURE_DRIVE_CH2)] })).rejects.toThrow(/two hierarchies/);
  });

  it("takes [lon, lat, height], gives a drive between two points at one vertex its point, and lists a junction at a point on the way once", async () => {
    const d = await drive();
    const r = found(await d.route([[...street(5, 2), 40] as unknown as LonLat, street(12, 10)]));
    expect(r.seconds).toBe(182);
    const still = found(await d.route([street(5, 5), street(5, 5)]));
    expect(still).toMatchObject({ seconds: 0, metres: 0 });
    expect(still.geometry).toHaveLength(1);
    expect(still.legs[0].line).toEqual([0, 0]);
    const through = found(await d.route([street(5, 2), street(5, 10), street(28, 10)], { hierarchy: false }));
    expect(through.junctions.filter((j) => j.name === "桜通り交差点")).toHaveLength(1);
  });

  it("says why there is no drive", async () => {
    const r = await (await drive()).route([street(3, 3), [135.5, 34.7]]);
    expect(r).toMatchObject({ found: false, reason: "no-road-near", leg: 0, license: "ODbL-1.0" });
    await expect((await drive()).route([street(3, 3)])).rejects.toThrow(/two points or more/);
  });
});

describe("walk", () => {
  it("follows a named way, with its line and the credit", async () => {
    const r = found(await (await walk()).route([path(25, 2), path(25, 47)]));
    expect(r.mode).toBe("walk");
    expect(r.seconds).toBeUndefined();
    expect(r.metres).toBe(1130);
    expect(r.roads).toEqual([{ name: "表参道", routes: [], metres: 1129.5, line: [0, r.geometry.length - 1] }]);
    // Each piece of 表参道 bends half way.
    expect(r.geometry.length).toBe(2 * r.steps.length + 1);
    expect(r.attribution).toBe("© OpenStreetMap contributors");
    expect(r.license).toBe("ODbL-1.0");
    expect(r.instructions.map((i) => i.type)).toEqual(["depart", "arrive"]);
    expect(r.instructions[0]).toMatchObject({ name: "表参道", metres: 1130 });
  });

  it("takes the steps, unless for a wheelchair", async () => {
    const w = await walk();
    const on = found(await w.route([path(8, 40), path(16, 40)]));
    expect(on.metres).toBe(201);
    expect(on.steps.filter((s) => s.stairs)).toHaveLength(2);
    const wheelchair = found(await w.route([path(8, 40), path(16, 40)], { wheelchair: true }));
    expect(wheelchair.metres).toBe(251);
    expect(wheelchair.steps.some((s) => s.stairs)).toBe(false);
    expect(wheelchair.instructions.filter((i) => i.type === "turn").map((i) => i.direction)).toEqual(["left", "right", "right", "left"]);
  });

  it("names a way's ref as a route, and goes through points on the way", async () => {
    const r = found(await (await walk()).route([path(2, 2), path(30, 25), path(40, 10)]));
    expect(r.legs).toHaveLength(2);
    const slope = r.roads.find((x) => x.name === "けやき坂")!;
    expect(slope.routes).toEqual([{ name: null, network: null, ref: "都道413" }]);
    expect(r.instructions.filter((i) => i.type === "waypoint")).toHaveLength(1);
    expect(r.metres).toBe(r.legs[0].metres + r.legs[1].metres);
  });

  it("refuses walks over 40 km before reading anything", async () => {
    const file = source(env.FIXTURE_WALK);
    const lines = source(env.FIXTURE_WALK_LINES);
    const w = await openWalk(file, { lines });
    const opened = file.reads;
    const r = await w.route([path(2, 2), path(3, 3), [140.2, 35.66]]);
    expect(r).toMatchObject({ found: false, reason: "too-far", leg: 1, stats: { rounds: 0, requests: 0, bytes: 0 } });
    expect(file.reads).toBe(opened);
    expect(lines.reads).toBe(0);
    // A lower maxKm refuses shorter walks; a higher one is taken as 40.
    expect(await w.route([path(2, 2), path(40, 40)], { maxKm: 1 })).toMatchObject({ found: false, reason: "too-far" });
    expect(await w.route([path(2, 2), [140.2, 35.66]], { maxKm: 50 })).toMatchObject({ found: false, reason: "too-far" });
    // 23 km is searched: there is no path there.
    expect(await w.route([path(2, 2), [139.95, 35.66]])).toMatchObject({ found: false, reason: "no-road-near" });
    // A walk with a leg over 20 km is long (it may read more cells).
    expect(longWalk([path(2, 2), path(40, 40), [139.95, 35.66]])).toBe(true);
    expect(longWalk([path(2, 2), path(40, 40)])).toBe(false);
    expect(longWalk([path(2, 2), [139.95, 35.66], [140.4, 35.66]])).toBe(false);
  });

  it("reads nothing of the line file without detail, and refuses one built with another walk file", async () => {
    const lines = source(env.FIXTURE_WALK_LINES);
    const w = await openWalk(source(env.FIXTURE_WALK), { lines });
    const plain = found(await w.route([path(25, 2), path(25, 47)], { detail: false }));
    expect(lines.reads).toBe(0);
    expect(plain.detail).toBe(false);
    expect(plain.geometry).toHaveLength(plain.steps.length + 1);
    const other = await openWalk(source(env.FIXTURE_WALK), { lines: source(env.FIXTURE_OTHER_WALK_LINES) });
    await expect(other.route([path(25, 2), path(25, 47)])).rejects.toThrow(/not built against this walk file/);
  });

  it("counts the cells each walk reads, not every cell the reader holds", async () => {
    const g = (await walk()).graph;
    expect((await g.route(path(0, 0), path(49, 49))).found).toBe(true);
    expect(g.cells.size).toBeGreaterThan(2);
    expect(await g.route(path(10, 10), path(12, 12), { maxCells: 2 })).toMatchObject({ found: true });
  });

  it("says there is no walk from a point far from any path", async () => {
    const r = await (await walk()).route([path(2, 2), [139.8, 35.7]]);
    expect(r).toMatchObject({ found: false, reason: "no-road-near", leg: 0 });
  });
});

describe("instructions", () => {
  // A line east, then north: a left turn at the corner (bearings clockwise).
  const east = 0.001, north = 0.001;
  const geometry: LonLat[] = [[139, 35], [139 + east, 35], [139 + 2 * east, 35], [139 + 2 * east, 35 + north], [139 + 2 * east, 35 + 2 * north]];

  it("tells the way from the bearings either side", () => {
    expect(turnAngle(geometry, 2)).toBeCloseTo(-90, 0);
    expect(turnAngle(geometry, 1)).toBeCloseTo(0, 0);
    expect(turnAngle(geometry, 0)).toBeNull();
    expect([directionOf(0), directionOf(30), directionOf(-90), directionOf(150), directionOf(179)]).toEqual(["straight", "slight right", "left", "sharp right", "uturn"]);
  });

  it("gives one where the road changes or the line turns, with the metres to the next", () => {
    const steps = [
      { line: [0, 1] as [number, number], metres: 90, name: "一番通り", routes: [] },
      { line: [1, 2] as [number, number], metres: 90, name: "二番通り", routes: [] },
      { line: [2, 3] as [number, number], metres: 110, name: null, routes: [] },
      { line: [3, 4] as [number, number], metres: 110, name: null, routes: [] },
    ];
    const out = instructions(geometry, [steps], [{ name: "角", at: 2 }]);
    expect(out.map((i) => [i.type, i.direction ?? null, i.name, i.junction, i.metres])).toEqual([
      ["depart", null, "一番通り", null, 90],
      ["continue", "straight", "二番通り", null, 90],
      ["turn", "left", null, "角", 220],
      ["arrive", null, null, null, 0],
    ]);
  });
});

describe("how cells are kept", () => {
  it("packs numbers as int32 when they all fit, else as float64, the same numbers", () => {
    expect(packed([1, -2, 2147483647])).toBeInstanceOf(Int32Array);
    const big = packed([1, 2147483648, -3]);
    expect(big).toBeInstanceOf(Float64Array);
    expect([...big]).toEqual([1, 2147483648, -3]);
    expect([...packed([0.5, 2])]).toEqual([0.5, 2]);
    expect(packed([])).toHaveLength(0);
  });

  it("groups values by vertex in the order given, and has none for a vertex without", () => {
    const keys = [2, 0, 2, 5, 0];
    const g = new Groups(keys.length, (i) => keys[i], (i) => i * 10);
    expect(g.get(0)).toEqual([10, 40]);
    expect(g.get(2)).toEqual([0, 20]);
    expect(g.get(5)).toEqual([30]);
    for (const none of [1, 3, 6, -1, 1.5, NaN]) expect(g.get(none)).toBeUndefined();
    expect(new Groups(0, () => 0, () => 0).get(0)).toBeUndefined();
    expect(() => new Groups(1, () => -1, () => 0)).toThrow();
    // start, end and at read what get gives, without the array: an empty range for none.
    for (const place of [0, 1, 2, 5, 6, -1, 1.5, NaN]) {
      const range: number[] = [];
      for (let x = g.start(place); x < g.end(place); x++) range.push(g.at(x));
      expect(range).toEqual(g.get(place) ?? []);
    }
  });

  it("maps keys past 2^31 to numbers as a Map would, as it grows", () => {
    const m = new KeyMap(2), map = new Map<number, number>();
    for (let i = 0; i < 5000; i++) {
      const key = (i % 97) * 2 ** 20 * 1009 + i * 7;
      m.set(key, i);
      map.set(key, i);
    }
    m.set(0, -5);
    map.set(0, -5);
    expect(m.size).toBe(map.size);
    for (const [k, v] of map) expect([m.find(k), m.get(k), m.has(k)]).toEqual([v, v, true]);
    // -1 marks an empty slot, and is no key; nor are other numbers below 0, nor NaN.
    for (const none of [-1, -2, 1, 2 ** 40 + 1, 0.5, NaN]) expect([m.find(none), m.get(none), m.has(none)]).toEqual([-1, undefined, false]);
    expect(() => m.set(-1, 0)).toThrow();
    expect(() => m.set(1.5, 0)).toThrow();
  });

  it("takes slots off its heap in the order Heap takes entries, ties included", () => {
    const heap = new Heap<[number, number]>(), slots = new SlotHeap();
    const order: number[] = [], fromSlots: number[] = [];
    const parts: number[] = [];
    let n = 0, seed = 1;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 3000; round++) {
      if (rand() < 0.6 || !heap.size) {
        // Few distinct estimates, so that many tie.
        const f = Math.floor(rand() * 20), id = n++;
        heap.push([f, id]);
        parts[slots.push(f)] = id;
      } else {
        order.push(heap.pop()[1]);
        fromSlots.push(parts[slots.pop()]);
      }
    }
    while (heap.size) {
      order.push(heap.pop()[1]);
      fromSlots.push(parts[slots.pop()]);
    }
    expect(slots.size).toBe(0);
    expect(fromSlots).toEqual(order);
  });

  it("numbers a search's states by their parts, and keeps them as they grow", () => {
    const s = new States(2);
    const a = s.make(2 ** 40 + 3, 0, -1, "", 0);
    expect(s.make(2 ** 40 + 3, 0, -1, "", 0)).toBe(a);
    // Each part tells states of one key apart.
    const others = [s.make(2 ** 40 + 3, 7, -1, "", 0), s.make(2 ** 40 + 3, 0, 9, "", 0), s.make(2 ** 40 + 3, 0, -1, "1.2", 0), s.make(2 ** 40 + 3, 0, -1, "", 1)];
    expect(new Set([a, ...others]).size).toBe(5);
    expect(s.find(2 ** 40 + 3, 0, -1, "1.2", 0)).toBe(others[2]);
    expect(s.find(2 ** 40 + 4, 0, -1, "", 0)).toBe(-1);
    // Past its first capacity, every state is kept as it was.
    s.best[a] = 12;
    s.prev[a] = others[0];
    for (let k = 0; k < 1000; k++) s.make(k, k % 3, k, "", k % 2);
    expect(s.size).toBe(1005);
    expect([s.best[a], s.prev[a], s.key[a]]).toEqual([12, others[0], 2 ** 40 + 3]);
    expect(s.find(999, 0, 999, "", 1)).toBe(1004);
    expect([s.best[1004], s.prev[1004]]).toEqual([Infinity, -1]);
  });
});
