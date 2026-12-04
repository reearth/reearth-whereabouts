// Turn-by-turn instructions, made from the path found: which way to turn
// from the line's directions on either side of a vertex, and the road names
// and numbers (drives) or the ways' names and refs (walks) the steps carry.
// Nothing more is read for them. New in the package: the prototypes had no
// instructions.
//
// An instruction is given where a step starts on another road than the one
// before (another name or other numbers), or where the line turns by
// TURN_DEGREES or more between two steps, whatever their names: most streets
// and paths have none, and a turn from one nameless street into another is
// still a turn. The direction is the change of bearing between the line just
// before the vertex and just after it, each over up to LOOK metres of the
// line, so that a short kink at a junction does not set it.

import { metres } from "./shared.ts";
import type { LonLat } from "./shared.ts";
import type { RoadRoute } from "./drive.ts";

/** What to do at a point of the route. */
export type InstructionType =
  /** Set off, along `name`. */
  | "depart"
  /** Turn onto another road or way (or the same one, where it turns). */
  | "turn"
  /** Bear slightly to one side, onto another road. */
  | "keep"
  /** Go straight on, onto another road. */
  | "continue"
  /** A point on the way is reached; the route goes on from it. */
  | "waypoint"
  /** The destination is reached. */
  | "arrive";

/** Which way, for "turn", "keep" and "continue". */
export type Direction = "straight" | "slight right" | "right" | "sharp right" | "uturn" | "sharp left" | "left" | "slight left";

export interface Instruction {
  type: InstructionType;
  /** Which way, for "turn", "keep" and "continue". */
  direction?: Direction;
  /** The change of bearing, in degrees, right positive (-180 to 180). */
  angle?: number;
  /** Where, as an index into the route's `geometry`, and the point there. */
  at: number;
  point: LonLat;
  /** The road or way taken from here: its name, and its route numbers. */
  name: string | null;
  routes: RoadRoute[];
  /** The named junction here (drives), such as 桜田門 or 霞が関IC. */
  junction: string | null;
  /** Metres from here to the next instruction. */
  metres: number;
}

/** A piece of the route, as instructions read it: its span of the
 * geometry, its length and its road. */
export interface InstructionStep {
  line: [number, number];
  metres: number;
  name: string | null;
  routes: RoadRoute[];
}

/** A turn smaller than this is no turn: the road goes on. */
export const TURN_DEGREES = 45;
/** Below this, a change of road is "continue"; up to KEEP_DEGREES, "keep". */
const STRAIGHT_DEGREES = 15;
const KEEP_DEGREES = TURN_DEGREES;
/** Metres of line on either side of a vertex that set the bearings there. */
const LOOK = 20;

const rad = Math.PI / 180;

/** The initial bearing from one point to another, in degrees from north, clockwise. */
function bearing(a: LonLat, b: LonLat): number {
  const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
  const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
  return Math.atan2(y, x) / rad;
}

/** The point `look` metres along the line from index `i`, going by `dir` (-1 back, 1 on), within [lo, hi]. */
function along(geometry: LonLat[], i: number, dir: -1 | 1, lo: number, hi: number, look = LOOK): LonLat | null {
  let m = 0;
  let j = i;
  for (;;) {
    const k = j + dir;
    if (k < lo || k > hi) break;
    m += metres(...geometry[j], ...geometry[k]);
    j = k;
    if (m >= look) break;
  }
  return j === i ? null : geometry[j];
}

/** The turn at geometry[i], between the line before it (from `lo`) and after it (to `hi`): degrees, right positive, or null where either side has no length. */
export function turnAngle(geometry: LonLat[], i: number, lo = 0, hi = geometry.length - 1): number | null {
  const before = along(geometry, i, -1, lo, hi);
  const after = along(geometry, i, 1, lo, hi);
  if (!before || !after) return null;
  let d = bearing(geometry[i], after) - bearing(before, geometry[i]);
  while (d > 180) d -= 360;
  while (d <= -180) d += 360;
  return d;
}

/** The direction of a turn of `angle` degrees (right positive). */
export function directionOf(angle: number): Direction {
  const a = Math.abs(angle);
  const side = angle > 0 ? "right" : "left";
  if (a < STRAIGHT_DEGREES) return "straight";
  if (a < KEEP_DEGREES) return `slight ${side}`;
  if (a < 135) return side;
  if (a < 170) return `sharp ${side}`;
  return "uturn";
}

const sameRoad = (a: InstructionStep, b: InstructionStep) => a.name === b.name && JSON.stringify(a.routes) === JSON.stringify(b.routes);
const named = (s: InstructionStep) => s.name !== null || s.routes.length > 0;

/**
 * The instructions for a route of one or more legs: `legs` are each leg's
 * steps, in order, over the one `geometry`; `junctions` the named junctions
 * passed, by their index in `geometry`.
 */
export function instructions(geometry: LonLat[], legs: InstructionStep[][], junctions: { name: string; at: number }[] = []): Instruction[] {
  const out: Instruction[] = [];
  const junctionAt = new Map<number, string>();
  for (const j of junctions) if (!junctionAt.has(j.at)) junctionAt.set(j.at, j.name);
  const give = (type: InstructionType, at: number, step: InstructionStep | null, angle?: number) => {
    out.push({
      type,
      ...(angle === undefined ? {} : { direction: directionOf(angle), angle: Math.round(angle) }),
      at,
      point: geometry[at],
      name: step?.name ?? null,
      routes: step?.routes ?? [],
      junction: junctionAt.get(at) ?? null,
      metres: 0,
    });
  };
  const steps = legs.flat();
  if (!steps.length || !geometry.length) return [];
  let current = out.length;
  legs.forEach((leg, l) => {
    if (!leg.length) return;
    if (l === 0) give("depart", leg[0].line[0], leg[0]);
    else give("waypoint", leg[0].line[0], leg[0]);
    current = out.length - 1;
    const lo = leg[0].line[0], hi = leg[leg.length - 1].line[1];
    out[current].metres += leg[0].metres;
    for (let i = 1; i < leg.length; i++) {
      const prev = leg[i - 1], step = leg[i];
      const at = step.line[0];
      const angle = turnAngle(geometry, at, lo, hi);
      const other = !sameRoad(prev, step) && (named(prev) || named(step));
      const turning = angle !== null && Math.abs(angle) >= TURN_DEGREES;
      if (turning) give("turn", at, step, angle);
      else if (other) {
        const a = angle ?? 0;
        give(Math.abs(a) < STRAIGHT_DEGREES ? "continue" : "keep", at, step, a);
      }
      current = out.length - 1;
      out[current].metres += step.metres;
    }
  });
  const last = steps[steps.length - 1];
  give("arrive", last.line[1], null);
  for (const x of out) x.metres = Math.round(x.metres);
  return out;
}
