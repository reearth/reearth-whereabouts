// Query demand: which normalized prefixes are asked for, written to Workers
// Analytics Engine so that a warm run can put the ones people type back in
// the edge cache. The fields and the privacy rules are in
// docs/query-demand.md; the column order below is the one it specifies.

import type { IncomingRequest, Stats } from "./read.ts";

export const PREFIX_MAX = 32;

/** What one answered autocomplete request records (recordDemand). */
export interface DemandEvent {
  dataset: string;
  version: string;
  normalized: string | null;
  countries: string[] | null;
  fromTable: boolean;
  answerCached?: boolean;
  limit: number;
  results: number;
  stats: Stats;
}

/** The prefix as recorded: normalized, and cut to PREFIX_MAX code points. */
export function recordedPrefix(normalized: string): string {
  return Array.from(normalized).slice(0, PREFIX_MAX).join("");
}

/** One data point per answered autocomplete request. Never throws: losing a
 * point is better than failing the request it describes. */
export function recordDemand(
  env: { query_demand?: Pick<AnalyticsEngineDataset, "writeDataPoint"> },
  request: IncomingRequest,
  ev: DemandEvent,
): void {
  const ds = env.query_demand;
  const normalized = ev.normalized;
  if (!ds || normalized === null) return;
  try {
    const prefix = recordedPrefix(normalized);
    ds.writeDataPoint({
      indexes: [ev.dataset],
      blobs: [
        ev.dataset,
        ev.version,
        prefix,
        ev.countries ? ev.countries.join(",") : "",
        ev.fromTable ? "table" : "dictionary",
        ev.answerCached ? "answer" : ev.stats.misses === 0 ? "hit" : "miss",
        request.cf?.colo ?? "",
      ],
      doubles: [
        1,
        ev.stats.reads,
        ev.stats.hits,
        ev.stats.misses,
        ev.stats.r2ms,
        Date.now() - ev.stats.start,
        ev.limit,
        ev.results,
        Array.from(normalized).length,
      ],
    });
  } catch (e) {
    console.error("query demand not recorded", e);
  }
}
