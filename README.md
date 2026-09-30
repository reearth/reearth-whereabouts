# Re:Earth Places

Place search from static files at the edge. The index is
[mokuji](https://github.com/reearth/mokuji): immutable files in R2, bounded
range reads per query, a manifest that says which files make up the current
collection. The same files are read two ways: by a browser running mokuji.js
directly, and by this Worker, which runs the same reader and answers JSON.

This is phase 0: autocomplete over GeoNames, cut into continent shards.

## Endpoints

### `GET /v1/autocomplete?q=&countries=&limit=`

Completes what has been typed, over the collection `PLACES_MANIFEST` names.

| Parameter | |
|---|---|
| `q` | Required. At most 100 characters. Normalized by the index's own tokenizer |
| `countries` | Optional. ISO 3166-1 alpha-2 codes, comma separated, at most 50. Only the segments whose region includes one of them are opened, plus any with no region (MANIFEST.md §7) |
| `limit` | Optional. 1 to 50, default 10 |
| `file` | Optional, for measurement. Reads one mokuji file by its R2 key instead of the manifest |

```json
{
  "q": "tokyo",
  "normalized": "tokyo",
  "results": [
    { "name": "Tokyo International Airport", "lat": 35.55226, "lon": 139.77969,
      "population": 0, "segment": "AS.mokuji" }
  ],
  "attribution": ["GeoNames (geonames.org), CC BY 4.0"],
  "license": ["CC-BY-4.0"],
  "dataset": { "name": "v0/manifest.json", "version": "8", "segments": ["AS.mokuji"] },
  "cost": { "range_reads": 4 }
}
```

`attribution` and `license` come from the files themselves (SPEC.md §6), one
entry per distinct value among the segments that were opened. `cost.range_reads`
is how many range reads the reader made for this request, including the ones
that opened a segment if this request was the first to open it.

When more than one shard is opened, each is asked for its own first `limit`
and the results are ranked by how many names a place has, which is in the
payload (MANIFEST.md §3.3). A single segment, or a base with deltas, keeps
collection order.

Results carry no stable id. The payload these files hold is display name,
longitude, latitude, population and name count; the GeoNames id is not in it.
A `source` like `geonames:1850144` needs the build to put the id in the
payload.

`Server-Timing` reports chunk cache hits and misses, reads, R2 time and total
time. Responses are `Cache-Control: no-store`.

### `GET /files/<key>`

The object itself, with `Range` support: 206 for a range, 416 for one past the
end, 200 with the whole object when no range is asked. This is the path a
browser running mokuji.js reads. `Cache-Control` is immutable.

### `POST /v1/_warm`

Fills the chunk cache. Off unless `WARM_SECRET` is set; see
[Warming](#warming).

## How it reads

Both paths read R2 in aligned 64 KiB chunks and keep each chunk in the edge
cache (`caches.default`), keyed by object key, ETag and chunk number. Objects
are immutable, so a chunk never goes stale. Reads that land in a chunk already
being fetched share that fetch.

Opened segments stay in isolate memory, so a segment's resident set is read
once per isolate. The manifest is the one object that changes; it is
re-checked at most once a minute, with a conditional GET.

`src/mokuji.js` is `demo/web/mokuji.js` from the mokuji repository at
`6dfeed4` (reearth/mokuji#6), unchanged.

## Latency

Measured from Tokyo on 2026-09-30 against places.reearth.land, R2 bucket in
APAC, 2,776 partly typed names of 1,000 well-known places, one request per
keystroke:

| | Japan shard (5.5 MB) p50 / p90 / p99 | Asia shard (161 MB) p50 / p90 / p99 |
|---|---|---|
| `/files`, one read, uncached | 151 / 218 / 292 ms | 277 / 515 / 672 ms |
| `/files`, one read, cached | 24 / 28 / 32 ms | 28 / 39 / 51 ms |
| API, first pass | 35 / 106 / 192 ms | 45 / 268 / 769 ms |
| API, second pass | 30 / 91 / 141 ms | 51 / 131 / 196 ms |

Cached, a keystroke through the API takes 30 to 51 ms at the median. The tail
is cache misses: an uncached R2 read costs 151 to 277 ms at the median, and a
query can need three in a row. That is what warming is for. These numbers were
taken before the parallel payload read in mokuji 6dfeed4, which cut a
completion spread over eight payload blocks from 273 ms to 93 ms in the
browser.

The concept memo has the model behind these numbers and the rest of the
measurements (mokuji repository, `tmp/places/README.md`, "レイテンシ").

## Query demand

Every answered autocomplete request writes one data point to Workers
Analytics Engine: the normalized prefix, cut to 32 characters, whether it was
answered from the completions table, and reads and cache hits. Nothing that
identifies who asked is written. The fields and the privacy rules are in
[docs/query-demand.md](docs/query-demand.md).

## Warming

After a new version is uploaded, its chunks are in no cache. `POST /v1/_warm`
reads, inside the Worker, what queries will read, so the chunks land in the
same cache the API reads from:

- **Structural**: every segment's resident set, then the payload blocks every
  completion-table entry points at. That covers every prefix in the table at
  a limit up to what an entry lists (20 in these builds). The request pages
  through the blocks, `budget` at a time.
- **Demand**: the top prefixes from the query-demand dataset, each answered
  as `/v1/autocomplete` answers it, over every segment. A segment reads the
  same for a prefix whichever others a `countries=` filter left out, so this
  covers filtered requests too.

```sh
WARM_SECRET=... node scripts/warm.mjs --structural
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/demand-prefixes.mjs --top 1000 > prefixes.json
WARM_SECRET=... node scripts/warm.mjs --prefixes prefixes.json
```

**One warm run fills the cache of one data center.** The Cache API is local
to the data center that runs the Worker; it is not tiered, and nothing copies
it elsewhere. `scripts/warm.mjs` is answered by the data center nearest the
machine that runs it, so run from Tokyo it warms Tokyo and nothing else. The
response's `colo` says which one it was. Warming another region means running
the script from there. A cron trigger would warm whatever data center the cron
happened to run in, which is why there is none. A warm run also does not
protect against eviction: the edge may drop chunks that nobody reads.

For the Asia shard the structural set is 1,021 payload blocks. Every block
read is at least one Cache API lookup, and every chunk missed is an R2 read
and a cache write, all of which count as subrequests; the default budget of
100 blocks keeps one call to a few hundred.

## Running locally

```sh
pnpm install
pnpm seed:local        # test fixtures into the local bucket, under fixtures/
pnpm dev --var PLACES_MANIFEST:fixtures/manifest.json --var WARM_SECRET:dev
curl 'http://localhost:8787/v1/autocomplete?q=lon&limit=3'
```

To serve the real shards locally, point `SHARDS` at a directory holding them
(the mokuji repository's `tmp/shards`); this puts `data/v0/manifest.json` and
every shard it names, and `JP.mokuji`, under `v0/` in the local bucket:

```sh
SHARDS=../mokuji/tmp/shards pnpm seed:local
pnpm dev
```

`pnpm test` runs the tests in the Workers runtime
(`@cloudflare/vitest-pool-workers`) against two small shards in
`test/fixtures`, which `test/fixtures/build.sh` rebuilds with the mokuji CLI.

## Data

The bucket holds immutable mokuji files and one manifest per dataset:

```
v0/manifest.json        the collection PLACES_MANIFEST names
v0/AF.mokuji … SA.mokuji   seven continent shards, each with a region
v0/JP.mokuji            Japan alone, for measurement with file=
```

`data/v0/manifest.json` is the manifest `mokuji manifest new` and
`mokuji manifest region` wrote for the seven shards (mokuji repository,
`demo/web/README.md`, "Shards"). Segment paths resolve against the manifest's
own key, so `AS.mokuji` in `v0/manifest.json` is `v0/AS.mokuji`.

Upload the segments first and the manifest last (MANIFEST.md §6): a manifest
that names a missing segment fails every query that opens it.

```sh
for c in AF AN AS EU NA OC SA; do
  pnpm exec wrangler r2 object put reearth-places/v0/$c.mokuji --file ../mokuji/tmp/shards/$c.mokuji --remote
done
pnpm exec wrangler r2 object put reearth-places/v0/manifest.json --file data/v0/manifest.json \
  --content-type application/json --remote
```

A new version goes under new keys, with a new manifest; objects are never
overwritten, since the chunk cache and the open segments assume they are
not.

## Deploying

```sh
pnpm exec wrangler secret put WARM_SECRET   # only to turn warming on
pnpm run deploy
```

The Worker needs the R2 bucket `reearth-places` (binding `reearth_places`), the
Analytics Engine dataset `places_query_demand_1` (binding `query_demand`,
created on the first write), and the custom domain `places.reearth.land`. The
Cache API does not work on workers.dev, so the custom domain is the only
route.

## Next steps

- API keys, rate limiting and usage accounting.
- `/v1/search`, `/v1/geocode`, `/v1/reverse`, `/v1/postal/{code}`,
  `/v1/place/{id}`, as the concept memo lists them.
- A stable source id in the payload.
- A daily demand digest kept beyond Analytics Engine's three months.
- Measuring the API again with mokuji 6dfeed4.
