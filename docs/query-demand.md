# Query demand

Version `query-demand/1`.

One data point per answered `/v1/autocomplete` request, written by the Worker
to Workers Analytics Engine. Its one purpose is warming: after a new dataset
version, the prefixes people actually type are read again so that their
chunks are in the edge cache before anyone asks (`README.md`, "Warming").

The approach is okibi's (`reearth/okibi`, `spec/tile-demand.md` and
`spec/bindings/wae-1.md`): write on the hot path, write hits as well as
misses, and read the ledger weighted by the sampling interval. The shape is
not. A tile has coordinates, a format and generation cost; a query has a
prefix and a number of reads. So this is a vocabulary of its own rather than
okibi's tile schema with fields left empty.

## Dataset

`places_query_demand_1`, bound as `query_demand`. The trailing number is the
schema version: Analytics Engine has no migrations, so a change of columns is
a new dataset, written beside the old one until readers move over.

## Columns

| Field | Column | Meaning |
|---|---|---|
| `query.dataset` | `index1`, `blob1` | What was searched: the manifest key (`v0/manifest.json`), or `file:<key>` for a request that named one file |
| `query.version` | `blob2` | The manifest's `generation`, or the file's ETag |
| `query.prefix` | `blob3` | The query after the index's own tokenizer normalized it (for `name-list`: NFKC, lowercase, spaces folded), cut to its first 32 code points |
| `query.countries` | `blob4` | The `countries=` filter, uppercase, sorted, comma separated; empty for none |
| `query.answer` | `blob5` | `table` when every segment consulted answered from its completions section, `dictionary` otherwise |
| `query.cache` | `blob6` | `answer` when the whole answer came from the answer cache and nothing was read, else `hit` when no chunk had to come from R2, `miss` otherwise. Before `answer` existed every request was `hit` or `miss` |
| `query.colo` | `blob7` | The data center that answered, e.g. `NRT`; empty when unknown |
| `query.count` | `double1` | How many requests the point stands for; always `1` (no sampling by the writer yet) |
| `query.reads` | `double2` | Range reads the mokuji reader made (the response's `cost.range_reads`) |
| `query.chunk_hits` | `double3` | 64 KiB chunks found in the edge cache |
| `query.chunk_misses` | `double4` | Chunks read from R2 |
| `query.r2_ms` | `double5` | Milliseconds spent reading R2 |
| `query.total_ms` | `double6` | Milliseconds from request to answer, inside the Worker |
| `query.limit` | `double7` | The `limit` asked for |
| `query.results` | `double8` | Results returned |
| `query.prefix_len` | `double9` | Length of the normalized query in code points, before the cut |

The index is the dataset, so sampling is applied per dataset, and a prefix's
rank is comparable with the other prefixes of the same dataset. That is the
comparison warming makes.

## Reading

Weight every row by the sampling interval, and by `double1`:

```sql
SELECT blob3 AS prefix, SUM(_sample_interval * double1) AS requests
FROM places_query_demand_1
WHERE index1 = 'v0/manifest.json' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY prefix ORDER BY requests DESC LIMIT 1000
```

`scripts/demand-prefixes.mjs` runs this query and prints the prefixes.

The Worker answers from its answer cache itself (`README.md`, "How it
reads"), so those requests reach it and are recorded, with `query.cache` =
`answer`. Browsers may keep an answer for five minutes (`Cache-Control:
public, max-age=300`), and a prefix asked again within them by the same
browser never reaches the Worker. So the ledger is a lower bound, as okibi's
is, though one that misses only repeats from one browser.

Warm runs do not write points: they call the read path inside the Worker, not
`/v1/autocomplete`, so what the Worker warmed never counts as demand.

Retention is three months. A service that wants a longer history has to keep
digests elsewhere; nothing does that yet.

## Privacy

A query can be an address, or part of one. These rules are what makes the
ledger safe to keep, and a change to any of them is a change to this spec:

- **Only the normalized prefix is stored, never the query as typed.** It is
  cut to 32 code points before it is written.
- **Nothing identifies who asked.** No IP address, no User-Agent, no
  `Origin` or `Referer`, no API key, no cookie, no request or session ID.
  `query.colo` is the data center, which says which region asked and nothing
  finer.
- **Nothing links one keystroke to the next.** Each point stands alone; a
  sequence of prefixes from one person cannot be put back together.
- **The query is not logged anywhere else.** Workers Logs invocation logs are
  turned off in `wrangler.jsonc`, because they record the request URL and so
  the query as typed. The Worker logs only errors, and no error message
  carries the query.

The index behind `/v1/autocomplete` today is place names. When an address
index is served, the cap should be revisited for that endpoint: 32 code points
is a whole Japanese address down to the block number.
