#!/usr/bin/env node
// The top-N prefixes in the query-demand dataset (docs/query-demand.md), as a
// JSON array on stdout, for scripts/warm.ts --prefixes.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
//     node scripts/demand-prefixes.ts [--dataset v0/manifest.json] [--days 7] [--top 1000] > prefixes.json
//
// The token needs Account Analytics: Read. Nothing is written anywhere.

import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    dataset: { type: "string", default: "v0/manifest.json" },
    days: { type: "string", default: "7" },
    top: { type: "string", default: "1000" },
    table: { type: "string", default: "places_query_demand_1" },
  },
});

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) {
  console.error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  process.exit(2);
}
const days = Number(values.days);
const top = Number(values.top);
if (!Number.isInteger(days) || !Number.isInteger(top) || !/^[a-z0-9_]+$/.test(values.table)) {
  console.error("--days and --top must be integers; --table a plain name");
  process.exit(2);
}
// Single quotes are the only thing a dataset name could break out with.
const dataset = values.dataset.replaceAll("'", "''");

// Weighted by the sampling interval: a bare count() is not the demand
// (okibi spec/bindings/wae-1.md, "Reading").
const sql = `
SELECT blob3 AS prefix, SUM(_sample_interval * double1) AS requests
FROM ${values.table}
WHERE index1 = '${dataset}' AND timestamp > NOW() - INTERVAL '${days}' DAY
GROUP BY prefix
ORDER BY requests DESC
LIMIT ${top}
FORMAT JSON`;

const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` },
  body: sql,
});
if (!res.ok) {
  console.error(`Analytics Engine answered ${res.status}: ${await res.text()}`);
  process.exit(1);
}
// Analytics Engine's FORMAT JSON: the rows under `data`.
const body: unknown = await res.json();
const data = typeof body === "object" && body !== null && "data" in body ? body.data : undefined;
if (!Array.isArray(data) || !data.every((r: unknown) => typeof r === "object" && r !== null)) {
  console.error(`Analytics Engine answered no rows: ${JSON.stringify(body).slice(0, 200)}`);
  process.exit(1);
}
const rows: { prefix?: unknown; requests?: unknown }[] = data;
console.error(`${rows.length} prefixes, ${rows.reduce((a, r) => a + Number(r.requests), 0)} requests`);
console.log(JSON.stringify(rows.map((r) => r.prefix).filter(Boolean)));
