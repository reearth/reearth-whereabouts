// What a drive keeps to of this package's own, as rules for mokuji/routing's
// search (its Rules): the roads kept off or weighed off motorways, and the
// streets and main roads only in the cells read for the ends. The turns a
// car may not make, the rules of two or three steps and no turning round in
// the road but at a dead end are the drive file's transitions and
// `turn-back` (graph-cells), which mokuji's search keeps to itself, before
// these: over the drive file (drive.ts), and through a hierarchy
// (drive-ch.ts), whose edges say how they start and end (graph-ch's `ends`).
//
// The rules have no state: what they refuse is the step alone. They read the
// motorway bits of a cell from its payload (`h`, `hb` as build.ts writes
// them in the drive file's), once a cell.

import type { Rules, Step } from "mokuji/routing";
import type { OffMotorways } from "./drive.ts";

const read = new WeakMap<object, Map<number, number>>();

/** An edge's offset in `e` → its motorway bits, from a cell's payload; `ew`
 * the edge width of the drive file's `e` (from, to, cost, decimetres,
 * segment), whose `h` and `hb` index it. */
function motorwaysOf(payload: Readonly<Record<string, unknown>>, ew: number): Map<number, number> {
  let motor = read.get(payload);
  if (motor) return motor;
  const h = (payload.h as number[] | undefined) ?? [];
  const hb = payload.hb as number[] | undefined;
  motor = new Map(h.map((x, j) => [x * ew, hb?.[j] ?? 1]));
  read.set(payload, motor);
  return motor;
}

export interface DriveRuleOptions {
  /** Off motorways: the roads kept off and weighed (null on motorways). */
  offMotorways: OffMotorways | null;
  /** The street and main-road cells the search may use (null for any), of
   * the levels from `allowedFrom` on: 1 over the levels, the first level
   * below a hierarchy through one (whose levels it follows everywhere). */
  allowed: Set<number> | null;
  allowedFrom?: number;
  /** A key's document and its level, as the drive file keys them. */
  unit: number;
  edgeWidth: number;
  levelOfDoc: (doc: number) => number;
}

/** The rules of a drive; undefined where there is nothing to keep to. */
export function driveRules({ offMotorways, allowed, allowedFrom = 1, unit, edgeWidth, levelOfDoc }: DriveRuleOptions): Rules<0> | undefined {
  if (!offMotorways && !allowed) return undefined;
  const outside = (to: number) => {
    if (!allowed) return false;
    const doc = Math.floor(to / unit);
    return levelOfDoc(doc) >= allowedFrom && !allowed.has(doc);
  };
  return {
    start: () => 0,
    id: () => 0,
    step(state, step: Step) {
      if (outside(step.to)) return null;
      // A hierarchy's edge (pipeline/drive-route/ch.ts) is over the weights
      // already, where the hierarchy is for drives off motorways.
      if (!offMotorways || step.kind !== "edge") return { state };
      let cost = step.cost;
      const bits = motorwaysOf(step.cell, edgeWidth).get(step.index);
      if (bits !== undefined) {
        if (bits & offMotorways.avoid) return null;
        if (bits & offMotorways.penalise) cost *= offMotorways.penalty;
      }
      return { state, cost };
    },
  };
}
