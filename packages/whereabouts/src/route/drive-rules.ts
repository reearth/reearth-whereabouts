// What a drive keeps to, as rules for mokuji/routing's search (its Rules):
// the turns a car may not make, the rules of two or three steps, no turning
// round in the road but at a dead end, the roads kept off or weighed off
// motorways, and the streets and main roads only in the cells read for the
// ends. The search over the drive file (drive.ts) asks them before each step;
// they read what they need of a cell from its payload (`t`, `m`, `h`, `hb`,
// as build.ts writes them), once a cell.
//
// The state is what drive.ts's own search kept: the segment the car came by,
// the keys (at every level) of the vertex it came from, and the longer rules
// it is part way along. drive.ts kept the segment only at a vertex with a
// turn or a rule, which a rule cannot tell before the vertex's cell is read;
// keeping it everywhere splits states more finely, which finds the same
// quickest drive.

import type { Rules, Step, Vertex } from "mokuji/routing";
import { onward } from "./drive.ts";
import type { OffMotorways } from "./drive.ts";

/** A drive's state, for the rules. */
export interface DriveState {
  /** The segment the car came by; 0 at the start. */
  seg: number;
  /** The keys of the vertex it came from, at every level; none at the start. */
  back: number[];
  /** The longer rules it is part way along, as [rule, next step]. */
  along: number[][];
}

/** What the rules refused, counted as drive.ts counted them. */
export interface DriveRuleStats {
  /** States expanded: each vertex a step is asked from, once a state. */
  expanded: number;
  banned: number;
  uturns: number;
}

/** What the rules read of a cell, by its payload. */
interface Restrictions {
  /** A vertex's place → "from,to" of the turns not to make there. */
  ban: Map<number, Set<string>>;
  /** A vertex's place → [rule, step, from, to, last] of the longer rules there. */
  multi: Map<number, number[][]>;
  /** An edge's offset in `e` → its motorway bits. */
  motor: Map<number, number>;
}

const read = new WeakMap<object, Restrictions>();

/** What a cell's payload restricts; `ew` the edge width of `e` (from, to, cost, decimetres, segment). */
function restrictionsOf(payload: Readonly<Record<string, unknown>>, ew: number): Restrictions {
  let r = read.get(payload);
  if (r) return r;
  const t = (payload.t as number[] | undefined) ?? [];
  const ban = new Map<number, Set<string>>();
  for (let j = 0; j < t.length; j += 3) {
    if (!ban.has(t[j])) ban.set(t[j], new Set());
    ban.get(t[j])!.add(`${t[j + 1]},${t[j + 2]}`);
  }
  const m = (payload.m as number[] | undefined) ?? [];
  const multi = new Map<number, number[][]>();
  for (let j = 0; j < m.length; j += 6) {
    if (!multi.has(m[j])) multi.set(m[j], []);
    multi.get(m[j])!.push(m.slice(j + 1, j + 6));
  }
  const h = (payload.h as number[] | undefined) ?? [];
  const hb = payload.hb as number[] | undefined;
  const motor = new Map(h.map((x, j) => [x * ew, hb?.[j] ?? 1]));
  r = { ban, multi, motor };
  read.set(payload, r);
  return r;
}

export interface DriveRuleOptions {
  /** Keep to the turns, the longer rules and no turning round. */
  turns: boolean;
  /** Off motorways: the roads kept off and weighed (null on motorways). */
  offMotorways: OffMotorways | null;
  /** The street and main-road cells the search may use (null for any). */
  allowed: Set<number> | null;
  /** A key's document and its level, as the drive file keys them. */
  unit: number;
  edgeWidth: number;
  levelOfDoc: (doc: number) => number;
  stats: DriveRuleStats;
}

/** The rules of a drive; with nothing to keep to, they count the states
 * expanded and refuse nothing. */
export function driveRules({ turns, offMotorways, allowed, unit, edgeWidth, levelOfDoc, stats }: DriveRuleOptions): Rules<DriveState> {
  // mokuji makes a Vertex for each state it expands (RoutingGraph.route's
  // `from`), and asks about each of its steps with that one.
  let last: Vertex | null = null;
  const outside = (to: number) => {
    if (!allowed) return false;
    const doc = Math.floor(to / unit);
    return levelOfDoc(doc) !== 0 && !allowed.has(doc);
  };
  return {
    start: () => ({ seg: 0, back: [], along: [] }),
    id: (s) => (turns ? `${s.seg}:${s.back[0] ?? -1}:${s.along.map((x) => x.join(".")).join(",")}` : 0),
    step(state: DriveState, step: Step) {
      // A vertex is asked about once for each state expanded, in a new object.
      if (step.from !== last) {
        last = step.from;
        stats.expanded++;
      }
      // Streets and main roads only in the cells read for the ends: checked
      // last, so that refusals are counted as the package's search counted them.
      if (step.kind === "level") return outside(step.to) ? null : { state };
      let cost = step.cost;
      const index = step.index;
      if (offMotorways) {
        const bits = restrictionsOf(step.cell, edgeWidth).motor.get(index);
        if (bits !== undefined) {
          if (bits & offMotorways.avoid) return null;
          if (bits & offMotorways.penalise) cost *= offMotorways.penalty;
        }
      }
      if (!turns) return outside(step.to) ? null : { state, cost };
      const out = step.numbers[4];
      const { ban, multi } = restrictionsOf(step.cell, edgeWidth);
      const place = step.from.place;
      if (ban.get(place)?.has(`${state.seg},${out}`)) {
        stats.banned++;
        return null;
      }
      const along = onward(state.along, multi.get(place), state.seg, out);
      if (!along) {
        stats.banned++;
        return null;
      }
      // No turning round in the road but at a dead end, which the file marks
      // over every level.
      if (!(step.from.numbers[2] & 2) && state.back.includes(step.to)) {
        stats.uturns++;
        return null;
      }
      if (outside(step.to)) return null;
      return { state: { seg: out, back: step.from.keys, along }, cost };
    },
  };
}
