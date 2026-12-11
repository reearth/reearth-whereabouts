// Turn-by-turn instructions, made from the path found by mokuji/routing's
// `instructions`: which way to turn from the line's directions on either
// side of a vertex, and the road names and numbers (drives) or the ways'
// names and refs (walks) the steps carry. Nothing more is read for them.
// What is this package's is that a road is named by its route numbers too
// (RoadRoute), and the junctions given as the route's.

import { instructions as told } from "mokuji/routing";
import type { Instruction as Told, InstructionStep as Step } from "mokuji/routing";
import type { RoadRoute } from "./drive.ts";
import type { LonLat } from "./shared.ts";

export { TURN_DEGREES, directionOf, turnAngle } from "mokuji/routing";
export type { Direction, InstructionType } from "mokuji/routing";

/** What to do at a point of the route; its `junction` is a named junction
 * here (drives), such as 桜田門 or 霞が関IC. */
export type Instruction = Told<RoadRoute>;

/** A piece of the route, as instructions read it: its span of the
 * geometry, its length and its road. */
export interface InstructionStep extends Step<RoadRoute> {
  routes: RoadRoute[];
}

/**
 * The instructions for a route of one or more legs: `legs` are each leg's
 * steps, in order, over the one `geometry`; `junctions` the named junctions
 * passed, by their index in `geometry`.
 */
export function instructions(geometry: LonLat[], legs: InstructionStep[][], junctions: { name: string; at: number }[] = []): Instruction[] {
  return told(geometry, legs, { junctions });
}
