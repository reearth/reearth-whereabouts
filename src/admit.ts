// How many route searches an isolate of the route Worker runs at once
// (route-worker.ts). A search holds tens of MB while it runs (docs/api.md,
// "What a route costs"), and an isolate has 128 MB: searches are let
// through by what they hold, one drive or one long walk at a time, or up
// to three walks.
//
// Others wait in line, first come first served, so that walks coming and
// going do not keep a drive waiting for ever; one still waiting after
// ADMIT_WAIT_MS is refused (a 503 with Retry-After, route.ts). The wait is
// a timer each request sets itself, so no request waits on a promise
// another made (the runtime refuses that; read.ts `remember`).
//
// A request the runtime cancels (its client gone, or out of CPU) never runs
// its `finally`, and so never gives its room back: a hold also ends by
// itself after HOLD_MS, longer than a search may run, and a place in line
// after its wait.

import type { Load } from "./route.ts";

/** What an isolate may hold at once, in walks. A drive held 15 to 34 MB
 * across 関東 and a walk up to 6 MB, measured in Node, which lays out
 * memory unlike workerd; and both hold more for a moment as they parse what
 * they read. A long walk (a leg over 20 km, up to 100) searches a drive
 * and then up to 1,200 cells along it, three times a walk's: one leg of
 * 98 km peaked at 77 MB under a 48 MB heap, four long legs at 110 MB under
 * 56 MB, as much as a walk of 1,200 cells searched without a drive. So it
 * takes the room of a drive. Room for
 * one drive at a time is kept on purpose, until the route Worker's memory
 * is seen in production. */
export const ADMIT_ROOM = 3;
export const ADMIT_COST: Record<Load, number> = { drive: 3, "long-walk": 3, walk: 1 };
export const ADMIT_WAIT_MS = 5000;
/** How long a hold lasts at most: past the 30 s of CPU a request has, and
 * a search's reads. */
export const HOLD_MS = 60_000;
const ADMIT_POLL_MS = 50;

type Hold = { cost: number; until: number };
/** The searches running, and the requests waiting in line, in order. */
const holds = new Set<Hold>();
const line: Hold[] = [];

/** Ends the holds past their time, and takes out of line the requests
 * past their wait, but `mine`. */
function prune(now: number, mine: Hold): void {
  for (const h of holds) if (h.until <= now) holds.delete(h);
  for (let i = line.length - 1; i >= 0; i--) if (line[i] !== mine && line[i].until <= now) line.splice(i, 1);
}

function held(): number {
  let n = 0;
  for (const h of holds) n += h.cost;
  return n;
}

/** Room for a search of `load` in this isolate, waited for in line up to
 * `wait` ms and held up to `hold` ms: what to call when it is done, or null. */
export async function admit(load: Load, wait = ADMIT_WAIT_MS, hold = HOLD_MS): Promise<(() => void) | null> {
  const cost = ADMIT_COST[load];
  const ticket: Hold = { cost, until: Date.now() + wait };
  line.push(ticket);
  for (;;) {
    const now = Date.now();
    prune(now, ticket);
    if (line[0] === ticket && held() + cost <= ADMIT_ROOM) break;
    if (now >= ticket.until) {
      line.splice(line.indexOf(ticket), 1);
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, ADMIT_POLL_MS));
  }
  line.shift(); // ticket
  const mine: Hold = { cost, until: Date.now() + hold };
  holds.add(mine);
  return () => {
    holds.delete(mine);
  };
}
