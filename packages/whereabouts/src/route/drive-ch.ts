// Driving routes through the contraction hierarchy pipeline/drive-route/ch.ts
// writes over level 0, or over levels 0 and 1: a file of mokuji's graph-ch
// profile (drive-ch 7), bound to a drive file of graph-cells, searched by
// mokuji/routing's RoutingHierarchy through DriveGraph.routeOver. mokuji's
// search keeps to the drive file's turn rules through it, by the edges' ends
// the hierarchy keeps for them (graph-ch's `ends` and `turn-back`), and the
// drive's own rules (drive-rules.ts) are asked at its edges too. A drive
// through it keeps to the turns always: ch.ts proves a shortcut needless only
// by a path that keeps to them, so a search that ignored them would miss
// drives.
//
// One hierarchy is for drives on motorways, over the drive file's own costs;
// one off them is over their weights (graph-ch's `costs: weighed`): of its
// levels less the edges with a bit of OFF_MOTORWAYS.avoid, and the edges with a bit
// of its `penalise` weighed at its `penalty`. The rules weigh the drive
// file's edges near the ends alike, so a drive is the cheapest by the
// weights, and says its time driven (each edge's cost, the hierarchy's
// originals' included).
//
// A search follows the hierarchy's levels everywhere and the levels below
// them within radius[level] of an end. It reads, in the first round, the
// drive file's cells near the ends with the hierarchy's there and its core
// (routeThrough's `ahead`); then what the search reaches; then the unpack
// documents of the route's edges, a round each depth of shortcuts; last, in
// one round, the line file's documents of the cells of the route's edges
// (named by their places, graph-ch's `places`), for its line along the
// roads, their names and the junctions' (drive.ts's `detail`). The
// line file, like the hierarchy, has to be bound to the drive file, so the
// three are read together only if they were built together.

import { MokujiIndex } from "mokuji";
import type { OpenOptions } from "mokuji";
import { RoutingHierarchy } from "mokuji/routing";
import type { HierarchyCore } from "mokuji/routing";
import { DriveGraph, KEEP_OFF_ALL, OFF_MOTORWAYS } from "./drive.ts";
import type { DriveGraphOpenOptions, DriveResult, DriveSearchOptions, DriveStats, OffMotorways, RoundCounter } from "./drive.ts";
import { attrs } from "./shared.ts";
import type { FileSource, LonLat, Phases } from "./shared.ts";

/** The version of a hierarchy file, checked to be one read here: drive-ch 7,
 * which declares graph-ch with the edges' ends, `turn-back` and the
 * originals' places, over a drive file of drive-route 2. */
function checkVersion(ch: MokujiIndex): void {
  const a = attrs(ch);
  if (!a["drive-ch"]) throw new Error("not a drive-ch file");
  if (Number(a["drive-ch"]) !== 7 || ch.profile?.id !== "graph-ch") throw new Error("a drive-ch file of another version: build it again (drive-ch 7, graph-ch)");
}

/** A hierarchy's core, read (DriveCH.readCore): the cell of its top
 * vertices, which every search over the hierarchy reads whole in its first
 * round, 3 MB stored and 9.5 MB of JSON for Japan's drive-ch2. A server
 * keeps it and gives it to the DriveCH of each request (driveOver), which
 * then reads it neither from the file nor from its JSON. Nothing changes it. */
export interface CHCore {
  /** The hierarchy file it was read from. */
  file: MokujiIndex;
  /** As mokuji reads it. */
  routing: HierarchyCore;
}

export class DriveCH implements RoundCounter {
  graph: DriveGraph;
  ch: MokujiIndex;
  /** mokuji's search through the hierarchy. */
  hierarchy: RoutingHierarchy;
  /** The levels the hierarchy is over: level 0, or levels 0 and 1. */
  levels: number;
  /** Whether it is for drives on motorways (or off them). */
  motorways: boolean;
  /** Off motorways, what it was built with, and what the rules do with the
   * drive file's edges near the ends: OFF_MOTORWAYS, or KEEP_OFF_ALL. */
  offMotorways: OffMotorways;

  /** Rounds of reads: this class's own (the line file's, for a drive's
   * detail) and mokuji's, of the hierarchy and of the drive file. */
  get rounds(): number {
    return this.ownRounds + this.hierarchy.rounds + this.graph.rounds;
  }
  set rounds(n: number) {
    this.ownRounds = n - (this.hierarchy.rounds + this.graph.rounds);
  }
  private ownRounds = 0;

  /** `options.lines`: the line file's source, as DriveGraph.open takes it. */
  static async open(driveSource: FileSource, chSource: FileSource, options: DriveGraphOpenOptions = {}): Promise<DriveCH> {
    const { lines: _lines, ...rest } = options;
    const [graph, ch] = await Promise.all([DriveGraph.open(driveSource, options), MokujiIndex.open(chSource, { residentDictionary: true, ...rest })]);
    return new DriveCH(graph, ch);
  }

  /** A hierarchy file, opened as DriveCH reads it. */
  static openFile(chSource: FileSource, options: OpenOptions = {}): Promise<MokujiIndex> {
    return MokujiIndex.open(chSource, { residentDictionary: true, ...options });
  }

  /** The core of a hierarchy file opened by openFile, read, to be given to
   * every DriveCH over the file. */
  static async readCore(ch: MokujiIndex): Promise<CHCore> {
    checkVersion(ch);
    return { file: ch, routing: await RoutingHierarchy.readCore(ch) };
  }

  /** `core`: the hierarchy's core, read by readCore from this file. */
  constructor(graph: DriveGraph, ch: MokujiIndex, core: CHCore | null = null) {
    checkVersion(ch);
    const a = attrs(ch);
    // The hierarchy names drive.mokuji's keys: read with another drive.mokuji,
    // it would name other vertices and give wrong drives without an error.
    if (!graph.index.digest) throw new Error("drive.mokuji has no digest: build it with mokuji 0.4.0 or later, and the hierarchy against it");
    if (!ch.boundTo(graph.index)) throw new Error("this hierarchy was not built against this drive.mokuji (or before mokuji 0.4.0): build it again");
    if (core && core.file !== ch) throw new Error("a hierarchy's core read from another file");
    this.graph = graph;
    this.ch = ch;
    this.hierarchy = new RoutingHierarchy(ch, graph.routing, core?.routing);
    const { ends, places, turnBack } = this.hierarchy.params;
    if (!ends || !places || turnBack?.place !== 3) throw new Error("a drive-ch file without its edges' ends, places or turn-back: build it again");
    // The levels the hierarchy is over: level 0, or levels 0 and 1. A vertex
    // is in it by its level-0 key, or its level-1 key where it has none.
    this.levels = this.hierarchy.params.levels;
    this.motorways = Boolean(a.motorways ?? true);
    // Off motorways, the drive file's edges near the ends are weighed as the
    // hierarchy's were, and as a drive without it (DriveGraph) weighs them:
    // one built otherwise (ch.ts --avoid-bits, --penalise-bits, --penalty)
    // is refused. One keeping off every bit and weighing none is KEEP_OFF_ALL.
    this.offMotorways = OFF_MOTORWAYS;
    if (!this.motorways) {
      const built = { avoid: Number(a["avoid-bits"]), penalise: Number(a["penalty-bits"] ?? 0), penalty: Number(a.penalty ?? 1) };
      const same = (p: OffMotorways) => built.avoid === p.avoid && built.penalise === p.penalise && (built.penalise === 0 || built.penalty === p.penalty);
      if (same(KEEP_OFF_ALL)) this.offMotorways = KEEP_OFF_ALL;
      else if (!same(OFF_MOTORWAYS))
        throw new Error(`a hierarchy that keeps off motorway bits ${built.avoid} and weighs bits ${built.penalise} at ${built.penalty} times, not a drive off motorways (${JSON.stringify(OFF_MOTORWAYS)})`);
    }
  }

  /** What its searches spent, by phase: its graph's. */
  get phases(): Phases {
    return this.graph.phases;
  }

  get stats(): DriveStats {
    const a = this.graph.stats, b = this.ch.stats;
    return { requests: a.requests + b.requests, bytes: a.bytes + b.bytes, chBytes: b.bytes, linesBytes: a.linesBytes };
  }

  /** The quickest drive between two points ([lon, lat]). `radius` defaults
   * to the hierarchy's; `motorways` has to be the hierarchy's own, and
   * `turns` true (see the top). A drive not connected is searched again
   * with wider radii, as drive.ts does. */
  async route(from: LonLat, to: LonLat, options: Omit<DriveSearchOptions, "prefetch" | "offMotorways"> = {}): Promise<DriveResult> {
    return (await this.routeLegs([from, to], options))[0]!;
  }

  /** route() for each leg of `points` (two or more), searched at once over
   * this hierarchy's reader, as mokuji's routeThrough does. */
  async routeLegs(points: LonLat[], options: Omit<DriveSearchOptions, "prefetch" | "offMotorways"> = {}): Promise<DriveResult[]> {
    // Over two levels, the hierarchy has the main roads: the drive file's are
    // needed only as near the ends as the streets.
    const radius = options.radius ?? (this.levels === 2 ? [Infinity, 3000, 3000] : [Infinity, 10000, 3000]);
    // A hierarchy is of level 0 with or without its motorways, and drives only one way.
    const motorways = options.motorways ?? true;
    if (this.motorways !== motorways) throw new Error(`this hierarchy is for drives ${motorways ? "off" : "on"} motorways`);
    const { turns = true, maxCells = 3000, detail = true } = options;
    if (!turns) throw new Error("a drive through a hierarchy keeps to the turns: search the drive file's levels for one that does not");
    const hierarchy = this.hierarchy;
    const g = this.graph;
    const t0 = performance.now();
    const L = this.levels;
    if (radius.slice(L).some((r) => !Number.isFinite(r))) throw new Error(`the hierarchy needs finite radii for levels ${L} and on`);
    if (detail && g.hasDetail) g.openLines().catch(() => {});
    return g.routeOver(g.routing!, points, { prefetch: "none", radius, maxCells, turns, motorways, offMotorways: this.offMotorways, detail }, t0, {
      hierarchy,
      // Its core, and its cells within the reach of the levels below it
      // about the points asked for (cellsNear). mokuji covers the vertices
      // they snap to as well: where one is far from its point, its search
      // reads a round more.
      ahead: async ([from, to], r) => {
        const reach = Math.max(...r.slice(L));
        const near = await Promise.all([from, to].map((p) => hierarchy.cellsNear(p, reach)));
        return [...new Set([hierarchy.core, ...near.flat()])];
      },
      // The levels below the hierarchy's, as near the ends as three times.
      wider: (r) => r.map((x) => x * 3),
      counter: this,
      stats: () => this.stats,
    });
  }
}
