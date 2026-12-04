# How the Worker works

How the Worker reads the files and caches what it reads, what a query costs
in time, what is recorded of queries, how the edge is warmed, how routes are
made faster, and what is next. The endpoints are in [api.md](api.md).

## How it reads

Both paths read R2 in aligned 64 KiB chunks and keep each chunk in the edge
cache (`caches.default`), keyed by object key, a version of the content and
chunk number. The version is the `content_hash` the manifest lists the file
with, so a chunk names one content and never goes stale, and a file rebuilt
under its key is read under its new hash once the new manifest is (below);
`/files` and `file=`, which have no manifest, use the object's ETag. A chunk
read from R2 whose object is not the size the file was opened at fails the
request and is not cached: the file was replaced after its manifest was
read. A replacement of the same size is not caught. Reads of one request that land in
a chunk already being fetched share that fetch. The chunks the reads of a
request ask for in one turn of the event loop are gathered by object, and
the ones not in the cache are read from R2 in runs, a range GET each, of
up to 64 chunks and across up to 8 that no read asked for (kept for the
request, not cached), then cut into chunks and cached each under its own
key: a Worker has six connections waiting at once, and the rest queue
behind them. A cold drive across Japan's routing files misses 223 chunks,
which were 223 GETs and are 27 (api.md, "What a route costs"). What an isolate keeps
(opened files, sizes and ETags, the manifest) is shared between requests
once it has settled, and not before: the runtime settles a promise only in
the request that made it, and drops it if that request ends first, as one
does when the client gives up on it.

Opened segments stay in isolate memory, so a segment's resident set is read
once per isolate. A data center runs many isolates, and from Tokyo most
keystrokes land in one that has nothing open yet, so opening has to be cheap
too. Every file a dataset reads (segments, code files, the planet) is opened
at once, and what opening needs before the first chunk comes from the
manifest: each file's length and hash, with no R2 head (one costs 100 to
150 ms from Tokyo), and the manifest itself from the edge cache (kept a
minute; a cache lookup costs 3 to 5 ms). `/files` and `file=` take an
object's size and ETag from a head, kept five minutes. An isolate re-checks
it with a conditional GET at most once a minute, after answering, so no
request waits for the check. A rewritten manifest is served within two
minutes.

With R2 delayed by 120 ms per head and 200 ms per range read (in the Workers
test runtime, fixture shards, `countries=JP,GB&prefer=JP`), a request in a
new isolate whose chunks are all cached took 519 to 527 ms before and 11 to
14 ms after; the first request with nothing cached, 1,349 ms before and
991 ms after.

**The answer cache.** A whole `/v1/autocomplete` answer is kept in the edge
cache too, for seven days, keyed by the manifest's key and ETag and by `q`
(trimmed), `limit`, `countries`, `prefer`, `near` (as rounded) and the language resolved from
`lang=` or `Accept-Language`. A new dataset is a new ETag and so a new key:
an answer never outlives the data it came from. `q` is keyed as typed, not
normalized, because the tokenizer that normalizes it is known only once a
file is open, and a hit opens nothing: it costs the manifest lookup and one
cache lookup, in any isolate. Like the chunk cache, it is per data center.

The reader is the `mokuji` package from npm (reearth/mokuji's `js/`, MIT OR
Apache-2.0), pinned in `package.json`; until mokuji was published, a copy
of it was kept in `src/vendor/mokuji/`.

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
[docs/query-demand.md](query-demand.md).

## Warming

After a new version is uploaded, its chunks are in no cache. `POST /v1/_warm`
reads, inside the Worker, what queries will read, so the chunks land in the
same cache the API reads from:

- **Structural**: every segment's resident set and the planet's, then the
  payload blocks every completion-table entry points at. That covers every
  prefix in the table at a limit up to what an entry lists (20 in these
  builds). The request pages through the blocks, `budget` at a time.
- **Demand**: the top prefixes from the query-demand dataset, each answered
  as `/v1/autocomplete` answers it without `countries=` (from the planet), and
  again over every segment. A segment reads the same for a prefix whichever
  others a `countries=` filter left out, so this covers filtered requests too.

```sh
WARM_SECRET=... node scripts/warm.ts --structural
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/demand-prefixes.ts --top 1000 > prefixes.json
WARM_SECRET=... node scripts/warm.ts --prefixes prefixes.json
```

**One warm run fills the cache of one data center.** The Cache API is local
to the data center that runs the Worker; it is not tiered, and nothing copies
it elsewhere. `scripts/warm.ts` is answered by the data center nearest the
machine that runs it, so run from Tokyo it warms Tokyo and nothing else. The
response's `colo` says which one it was. Warming another region means running
the script from there. A cron trigger would warm whatever data center the cron
happened to run in (Cloudflare runs them where it has spare capacity, not
where they are asked for), which is why there is none. A warm run also does
not protect against eviction: the edge may drop chunks that nobody reads.

**Sharing chunks between data centers** (not set up). What would make a
chunk missed in one data center cheap is Tiered Cache, which the Cache API
does not take part in: only a `fetch()` through Cloudflare's cache does. With
an R2 custom domain and Smart Tiered Cache, a data center that misses asks
one upper tier chosen near the bucket before R2, so every data center shares
that tier, and one warm run from anywhere fills it. Reading chunks that way
instead of through the R2 binding needs:

1. A custom domain on the bucket (R2 → Settings → Public access → Custom
   Domains, e.g. `data.whereabouts.reearth.land`), which makes every object in it
   publicly readable there. The files are CC BY and `/files` serves them
   already, but the manifests and `sources.lock.json` become public too.
2. Chunks as whole objects. On a cacheable miss Cloudflare drops a request's
   `Range` and fetches the object, or 1 MiB-aligned ranges with Origin Range
   Requests, and refuses to cache an object over the plan's maximum file
   size (512 MB below Enterprise), which `planet.mokuji` (546 MiB) is. So
   each file would also be uploaded as its 64 KiB chunks,
   `<key>.chunks/<n>`: 26,145 objects for v3 with its country files and the
   planet, about $0.12 in R2 Class A operations and the storage again.
3. Smart Tiered Cache on the zone (Caching → Tiered Cache), and a Cache Rule
   for that hostname: eligible for cache, edge TTL a year (the keys are
   immutable).
4. `read.ts` fetching `https://<domain>/<key>.chunks/<n>` with
   `cf: { cacheEverything: true, cacheTtl: 31536000 }` instead of
   `env.reearth_places.get` plus `caches.default`, still keyed by ETag (as
   a query string, or a versioned path) and still sharing a fetch in flight.

A miss in Tokyo would then cost a round trip to the upper tier rather than an
R2 read (135 to 630 ms from Tokyo, measured on uncached country files), and
the answer cache would stay as it is.

For the Asia shard the structural set is 1,021 payload blocks. Every block
read is at least one Cache API lookup, and every chunk missed is an R2 read
and a cache write, all of which count as subrequests; the default budget of
100 blocks keeps one call to a few hundred.

## Routes

`/v1/jp-route` is CPU-bound once its chunks are cached: the search and
the parsing of the cells it reads take most of a route's time. What a
route reads and holds is in api.md ("What a route costs"); this section
is how to find where its time goes, what has been done, and what is left.

**Measuring in production.** Ask with `Cache-Control: no-cache`, which
skips the answer cache (and keeps the new answer), and ask each route
twice: the first may open the files in a new isolate or miss chunks.
Server-Timing says where the time went, phase by phase (api.md,
`/v1/jp-route`): `forward` is what the Worker waited for the route Worker,
`total` the route Worker's own, and `r2`, `open` and `chunk_miss` what a
cold request spent reading. The clock moves only with I/O, so the CPU
after the last I/O is in `forward` less `total`. `wrangler tail
--format json` of `whereabouts-jp-route` gives each request's `cpuTime`
and `wallTime`; it also shows the URL, and so the points asked for, which
the Worker's own logs leave out (`route/wrangler.jsonc`), so it is for
the developer's own requests.

**Measuring locally.** Node runs the same V8 over the same files,
downloaded from R2 and opened as Blobs (`driveOver` and `walkOver`, as
`src/route.ts` does, or `DriveCH.open` and `WalkGraph.open`; see
`proto/drive-route/cli-ch.ts`), and `--cpu-prof` says which functions
the time goes to. Production took 4 to 5 times Node's CPU for the same
warm route, so a change is measured in Node and checked in production.
Answers are compared byte for byte before and after, over drives and walks
short and long, with points on the way and with `avoid`.

**What has been done:**

| Change | What it gave |
|---|---|
| Chunks not cached read from R2 in runs, a GET each (d8cb747) | A cold 東京駅 → 横浜駅 makes 27 GETs, not 223: 9.6 s in production before, 2.6 s after in Node with each GET made to take 200 ms |
| The core of the hierarchy last searched kept in the isolate (d8cb747) | A later drive over that hierarchy neither reads nor parses its 9.5 MB of JSON |
| The search's states in typed arrays; read bytes freed (435348a) | The 439 km drive 房総半島 → 岐阜 holds 121 MB, not 145 MB |
| Whole answers in the edge cache for a day (435348a) | A route asked again: 0.12 s |
| Phases in Server-Timing; less work per state (dbbec9a) | 3 to 5% |
| A key looked up once a state, in typed arrays (`KeyMap`, `SlotHeap`; ad68beb) | 1.6 times in Node |

In production, asked twice with `no-cache` before and after ad68beb (2026-12-04),
`forward`:

| Drive | Before | After |
|---|---|---|
| 139.7000,35.6600 → 139.7360,35.6690 (渋谷, 3.4 km) | 1.15 to 1.24 s | 0.55 to 0.87 s |
| 135.4959,34.7025 → 135.5260,34.6840 (大阪, 3.4 km) | 2.1 to 2.4 s | 0.88 to 1.08 s |
| 139.8811,35.1709 → 136.76,35.40 (房総半島 → 岐阜, 439 km) | 3.9 s | 3.0 s |

Tried and not taken: the search and the cell decoding in Rust compiled to
WASM (branch `experimental/route-wasm`). The search was 1.3 to 1.8 times
faster, decoding no faster than `JSON.parse`, and WASM's memory grew to
70 MB, which it never gives back.

**What is left.** For speed, by what each would give:

1. **Numbering a cell's vertices when it is read.** The search turns each
   vertex's key into a slot as it goes, and that is most of what ad68beb
   did not take away: a search over a graph numbered beforehand ran 3 to 5
   times faster. A large change to `drive.ts`, `drive-ch.ts` and `walk.ts`.
2. **Cells in a binary format.** Decoding binary cells took a 25th of the
   time of parsing their JSON, in Node. It changes the drive and walk files
   and their builds, and is best done together with 1.
3. **A narrower retry.** A drive whose ends are not connected within 3 km
   (streets and main roads alike) is searched again with the streets at
   9 km and the main roads at 30 km, from either end (`drive-ch.ts`), as
   the 439 km drive is. Widening only the end that needs it would read
   less; the radius is now one for both ends, and some answers could
   change.
4. **WASM again**, if after 1 and 2 the search is still most of the time.
5. **A hierarchy over the walking graph.** A walk's rounds grow with the
   area it explores (343 for 東京駅 → 橋本駅, 39 km), and each round is a
   read. A leg over 20 km is now searched within a corridor 2 km either
   side of a drive off motorways, read in one round (`walk-corridor.ts`):
   10 to 12 rounds up to 100 km, but the walk found is the shortest near
   that drive (6% longer to 橋本), and the drive's hierarchy core is read
   for it. A hierarchy over the walking graph, as driving has, would find
   the shortest of all in a few rounds, at ten times the drive hierarchy's
   vertices.

And not for speed: **the code's version in the answer cache's key.** A
change to what a route answers is served only after a day, or after new
files.

## Next steps

- API keys, rate limiting and usage accounting.
- `/v1/search`, `/v1/geocode`, `/v1/reverse`, `/v1/place/{id}`, as the
  concept memo lists them.
- `/v1/jp-reverse` naming an area the registry names differently by the
  町字 whose point it holds.
- Recipes for the Japan files in `sources/`, as the place names have; they
  are built in the mokuji repository today ([Japan](operations.md#japan)).
- A daily demand digest kept beyond Analytics Engine's three months.
- Measuring the API again with mokuji 6dfeed4.
