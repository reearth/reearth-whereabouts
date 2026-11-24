# Re:Earth Places

Place search from static files at the edge. The index is
[mokuji](https://github.com/reearth/mokuji): immutable files in R2, bounded
range reads per query, a manifest that says which files make up the current
collection. The same files are read two ways: by a browser running mokuji.js
directly, and by this Worker, which runs the same reader and answers JSON.

This is phase 0: autocomplete over GeoNames, cut into continent shards, with
Japan's POIs, postal codes, addresses and 町丁目 beside it, all built from
the recipes in `sources/`, `indexes/` and `pipeline/`
([docs/datasets.md](docs/datasets.md)).

## Datasets at a glance

Each is a collection of mokuji files under one manifest in the bucket
([Data](#data)), described by [`/v1/datasets`](#get-v1datasets) and
answered at `/v1/<dataset>`. The files are the product: a page or an app
can read them itself, over range requests or from a copy on disk, with
[`@reearth/places`](packages/places), and the endpoints are that same
library run in the Worker.

| Dataset | Endpoint | Answers | Built from | Updated |
|---|---|---|---|---|
| `places` | `/v1/places` | Place names of the world (countries, cities, mountains, landmarks) | [GeoNames](sources/geonames/README.md) | by hand |
| `jp-pois` | `/v1/jp-pois` | Japan's shops, restaurants, stations, schools, offices, airports, mountains, rivers, lakes; also near a point | [Overture](sources/overture-places/README.md), 国土数値情報 ([stations](sources/jp-ksj-n02/README.md), [schools and offices](sources/jp-ksj-facilities/README.md)), GeoNames' airports and natural features, named by [Wikidata](sources/wikidata-geonames/README.md), [厚生労働省's permits](sources/jp-mhlw-food/README.md) | weekly, when a source changes |
| `jp-postal` | `/v1/jp-postal` | Japan's postal codes, both ways | [Japan Post](sources/jp-postal/README.md) | weekly, when the table changes |
| `jp-address` | `/v1/jp-address` | Japan's addresses to the 町字, as typed or loosely written | [Address Base Registry](sources/jp-abr/README.md) | weekly, when the registry changes |
| `jp-reverse` | `/v1/jp-reverse` | The 町丁目 a point is in | [census small areas](sources/jp-estat-boundaries/README.md), named by the registry | by hand, with each census |

`places` is GeoNames' world; the `jp-` collections are Japan's own data.
`/v1/autocomplete` still answers place names and, with `types=poi`, POIs
ranked together, and [`/v1/search`](#get-v1searchqlimitdatasets) asks
several collections at once, a section each.

## Offline

Every collection can be downloaded and searched with no server and no
network:

```sh
curl -fsSL https://places.reearth.land/download.sh | sh -s -- jp-address jp-postal   # or: all (about 2 GB)
```

`download.sh` (`scripts/download.sh`) needs only curl and `sha256sum` or
`shasum`. It saves each collection's manifest and files under
`places-data/<id>/` as the bucket lays them out, checks each against
[`SHA256SUMS`](#get-filesidsha256sums) before it replaces what was there,
and writes each one's credits beside it (`ATTRIBUTION.txt`, from
`/attribution/<id>.txt`) and `places-data/catalog.json`. Run again, it fetches only what
changed and removes the builds no longer served. Without the script, the
same is `curl` for `SHA256SUMS` and each path it names, then `sha256sum -c
SHA256SUMS`. The copy is asked as the files online are, with mokuji and
each collection's `query`, in any language, or with `@reearth/places`:

```js
import { openAsBlob } from "node:fs";
import { connect } from "@reearth/places";

const places = await connect("places-data", { read: (p) => openAsBlob(`places-data/${p}`) });
await places.address("東京都千代田区丸の内1-9-1");   // the town, from disk
```

## Endpoints

### `GET /`

The landing page, in English; `/ja/` is the same page in Japanese, and `/`
sends a browser that prefers Japanese there. It is static (`site/`, built
into `dist-site/` by `scripts/build-site.py` and served as the Worker's
assets), and searches with this API. Its rules are in `site/DESIGN.md`.

### `GET /v1/autocomplete?q=&countries=&prefer=&limit=&lang=&types=&near=`

Completes what has been typed, over the collection `PLACES_MANIFEST` names,
and with `types=poi` over the POIs of the collection `JP_POIS_MANIFEST` names
([below](#pois)).

| Parameter | |
|---|---|
| `q` | Required. At most 100 characters. Normalized by the index's own tokenizer |
| `countries` | Optional. ISO 3166-1 alpha-2 codes, comma separated, at most 50. Only the segments whose region includes one of them are opened, plus any with no region (MANIFEST.md §7). Without it, the planet answers, when the manifest lists one ([below](#queries-about-no-place)) |
| `prefer` | Optional. Up to 3 ISO 3166-1 alpha-2 codes, comma separated. Places in these countries rank higher; places elsewhere still appear. A bias, not a filter ([below](#preferring-countries)) |
| `limit` | Optional. 1 to 50, default 10 |
| `lang` | Optional. A BCP 47 tag (`ja`, `en-GB`, `zh-TW`): the language to show names in, `ja`, `en`, `ko`, `zh-Hans`, `zh-Hant`, `fr`, `de` or `es`. Its primary subtag, except for Chinese: `zh-Hans`/`zh-Hant` by script, else `zh-CN` and `zh-SG` are `zh-Hans`, `zh-TW`, `zh-HK` and `zh-MO` `zh-Hant`, and plain `zh` is `zh-Hans`. Without it, the first language of `Accept-Language` that is one of these, else none |
| `types` | Optional. `place` (the default), `poi`, or `place,poi`: place names, POIs (Japan's shops, stations, landmarks), or both ([below](#pois)) |
| `near` | Optional. `lat,lon` in decimal degrees (`35.658,139.7016`): POIs near this point rank higher, and every result says how far it is (`distance_m`). Place names keep their order ([below](#near-a-point)) |
| `file` | Optional, for measurement. Reads one mokuji file by its R2 key instead of the manifest |

```json
{
  "q": "東京タ",
  "normalized": "東京タ",
  "results": [
    { "source": "geonames:8030107", "name": "東京タワー", "name_default": "Tokyo Tower",
      "name_lang": "ja", "lat": 35.65861, "lon": 139.74541, "population": 0,
      "match": "prefix", "segment": "2026-10-01/AS.mokuji" }
  ],
  "lang": "ja",
  "prefer": [],
  "attribution": ["GeoNames (geonames.org), CC BY 4.0"],
  "license": ["CC-BY-4.0"],
  "dataset": { "name": "places/manifest.json", "version": "8",
    "segments": ["2026-10-01/AF.mokuji", "2026-10-01/AN.mokuji", "2026-10-01/AS.mokuji", "2026-10-01/EU.mokuji",
                 "2026-10-01/NA.mokuji", "2026-10-01/OC.mokuji", "2026-10-01/SA.mokuji"],
    "planet": "2026-10-01/planet.mokuji" },
  "cost": { "range_reads": 15 }
}
```

`attribution` and `license` come from the files themselves (SPEC.md §6), one
entry per distinct value among the segments that were opened. `cost.range_reads`
is how many range reads the reader made for this request, including the ones
that opened a segment if this request was the first to open it. A range asked
for twice in one request is read once. `dataset.planet` names the planet when
it answered for the segments. `prefer` lists the preferred countries the bias
was applied for.

`name` is the place's name in the language asked for (`lang`, as the
response echoes it) when the place has one, and its display name otherwise.
`name_default` is always the display name, mostly English or romanized, and
`name_lang` the language `name` is in, or `null` when `name` is the display
name because the place has no name in that language, or no language was
asked for. Names are in the files from v2 on, in `ja` and `en`, and from v3
in `ko`, `zh-Hans`, `zh-Hant`, `fr`, `de` and `es` too
([docs/datasets.md](docs/datasets.md#labels)); with v0 and v1 files, `name`
is always the display name. A response without `lang=` varies by
`Accept-Language`.

`match` says how a result was found: `exact`, `prefix` or `code`.

- **Exact matches** are places with a name equal to the normalized query,
  from every shard. One goes above the prefix matches when it has at least
  half the rank of the best prefix match, and, for an all-ASCII query, only
  from four characters on. Among those, places shown under that very name come
  first: `delhi` is Delhi before Red Fort, which is also called Delhi. An
  exact match that does not qualify keeps its rank, still marked `exact`.
  Without the two conditions, every exact match first changed the top result
  of 848 of the 2,776 partly typed names of the latency set, since a short or
  partly typed query is often exactly some small place's name once accents
  are folded and spaces dropped: `par` is Par in Cornwall, `bos` is Gabčíkovo
  (Bős), `san ju` is Sanju. With them, 20 changed, nearly all for the better
  (`ドバイ` gives Dubai rather than its airport, `カイロ` Cairo), and 53 of
  1,000 famous names typed whole (`Moscow`, `Kyiv`, `Berlin`, `Delhi`, all
  for the better).
- **Prefix matches** are the rest. When more than one shard is opened, each
  is asked for its own first `limit` and the results are ranked by the rank
  in the payload (MANIFEST.md §3.3; [Ranking](#ranking)). A single segment,
  or a base with deltas, keeps collection order.
- **A code match** is the one airport a query of exactly three ASCII letters
  names as its IATA code (`hnd`, `LAX`), from the code file the manifest lists
  under `places_codes` ([docs/datasets.md](docs/datasets.md#code-files)),
  within `countries` if given. It goes directly below the first result, or
  first when it ranks above that result or there is none: `hnd` is Tokyo
  International Airport first; `mos` is Moses Point Airport second, below
  Moscow (in v1, below Sultan Ahmed Mosque). Three letters are an airport's code more often than not, and
  putting every such airport first changed the top result of 467 of the 500
  three-letter queries in the latency set.

A place is listed once.

### Ranking

Documents in a shard are numbered by a rank, highest first, so a completion
list is a prefix's highest-ranked documents, and the rank is in the payload
so that shards can be merged. In v0 and v1 the rank is how many distinct
names a place has. That favours places whose name every language translates
(Dome of the Rock, 112 names) over places whose name is the same everywhere
(Paris, 100; Berlin, 54), and a place matches through any of its names, so
`par` gave Dome of the Rock (through the Tamil transliteration "paraik
kuvimatam"), `ber` Mount Everest (Afrikaans "Berg Everest"), `man` New York
City ("manhattan"), `mos` Sultan Ahmed Mosque ("Mosquée bleue") and `sha` the
Château de Montsoreau (a transliteration from Arabic).

From v2 ([docs/datasets.md](docs/datasets.md#ranking)) the rank is the
geometric mean of the number of languages a place has a name in and its
number of names, plus 10 for every factor of ten of population above 10,000,
and a place is two documents: its main names (the display name and its ASCII
form, English names, abbreviations, names in its country's first language) at
that rank, and every other name at a quarter of it. `par` is Paris, `mos`
Moscow, `sha` Shanghai, `man` Manchester (New Hampshire, then Manila and
Manchester, England), `ber` Bering Strait then Berlin. The Worker needs
nothing more than listing a place found by both its documents once, which it
does for v1 too.

Measured on files from disk (`scripts/compare-builds.ts` and a judged set
of the prefixes of 3, 4 and 6 letters and the whole display names of every
capital, every place of a million people and the 1,000 most-named display
names, 5,336 queries, the place itself as the answer):

| | v1 | v2 |
|---|---|---|
| judged set, first result right | 53.5% | 70.2% |
| judged set, in the first ten | 83.3% | 95.1% |
| cities typed to 3 letters, first right | 10.4% | 45.8% |
| cities typed whole, first right | 89.8% | 96.3% |
| one-word prefixes of the latency set whose first result's display name starts with them | 28.5% | 89.9% |

Against v1, 796 of the 2,776 partly typed names of the latency set change
their first result, and 8 of the 1,000 famous names typed whole (Detroit was
Bering Strait, Cambridge Harvard University, Kyzyl Red Square; the other five
are another place of the same name). The famous names were chosen by name count, which
v1 ranks by, so a change there is not a regression by itself; most of the
others are the place whose name starts with the query replacing one found
through another language (`ist` Easter Island to Istanbul, `gen` Geneva
airport to Geneva, `kuala lum` the airport to Kuala Lumpur).

v2's seven shards are 544 MB, 20% more than v1's 453 MB: 4.17 million
documents of other names (531 MB without the names in `ja` and `en`, which
add 2.3%; v3's six more languages add 3.9%, to 565 MB). Over the latency set, range reads per query go
from 37.0 to 40.8 at the mean (p50 25 to 27, p99 100 to 108), chunks
fetched on a miss from 1.71 to 1.96, and round trips stay at 3.21.

The lookups run at once, and the prefix hits' payload is fetched while
the exact lookups are still reading, so exact matches cost range reads more
than round trips: an exact lookup is one dictionary block per opened shard,
plus a postings read where the name exists. Over the 2,776 partly typed names
of the latency set, from files on disk with a delay per read (`node
scripts/measure-cost.ts`), against v1 without exact and code matches:

| | range reads, mean / p50 / p99 | round trips, mean / p99 |
|---|---|---|
| before, first pass | 25.9 / 17 / 72 | 3.24 / 5 |
| now, first pass | 37.0 / 25 / 100 | 3.32 / 6 |
| before, second pass | 25.9 / 17 / 72 | 3.22 / 5 |
| now, second pass | 37.0 / 25 / 100 | 3.27 / 5 |

Chunks fetched on a miss went from 1.31 to 1.71 a query in the first pass,
and are none in the second either way. What would remove the extra reads
needs the reader: `completeDocs` could return the entry equal to the prefix
when its walk passes it, and a completions entry could record whether its
prefix is itself a term.

### Preferring countries

`prefer=JP` ranks places in Japan higher without leaving anything out: a
place there counts as three times its rank (`PREFER_BOOST` in
`packages/places/src/complete.ts`), and the place that would come first without the
preference stays among the first three (`PREFER_KEEP`). Exact matches and
the airport a code names keep their rules, compared on the boosted rank.
`パリ` preferring Japan is still Paris; `to` is Tokyo, its airport, then
Tashkent; `par` preferring the US is Paris, France, then Paradise and Park
Ridge.

A preferred country's places may be none of the first the planet or the
shards give, so each preferred country is also looked up in its country file
(`countries/JP.mokuji`, listed under `places_countries`;
[docs/datasets.md](docs/datasets.md#country-files)), at once with the main
lookup, and the two lists are merged. A country file is also what tells which
places are in that country: the shards' payload has no country. A manifest
without country files therefore applies no bias, and the response's `prefer`
is empty; nor does a country outside a `countries=` filter. Without `prefer=`
there is no bias at all: the API does not guess the caller's country.

Over the 2,776 partly typed names and the 1,000 famous names typed whole,
preferring Japan changes the first result of 109 and 0, and preferring the
US of 598 and 12 (`Athens` is an Athens in the US, then Athens, Greece; `ber`
Berkeley before the Bering Strait; `san` San Francisco). Of the partly typed
names, a boost of 5 changes the first result of 293 preferring Japan and 833
preferring the US, and 10 of 574 and 965; at 10, before the place that comes
first without a preference was kept, places in the US alone filled the first
ten of 487. 3 brings the preferred country's places up without taking over
the list.

The preferred country's lookup runs at once with the main one, so it adds
range reads and no round trips. On v3 with its country files, measured as
above (round trips first pass / second pass; they include CPU time on a
loaded machine, and the median was 3 in every row):

| | no preference | `prefer=JP` | `prefer=US` |
|---|---|---|---|
| partly typed, planet: reads mean / p50 / p99 | 14.8 / 14 / 34 | 19.1 / 17 / 53 | 23.1 / 19 / 56 |
| partly typed, planet: round trips | 3.05 / 3.46 | 3.45 / 3.19 | 3.37 / 3.13 |
| partly typed, shards: reads | 34.4 / 20 / 103 | 38.8 / 22 / 119 | 42.8 / 25 / 125 |
| partly typed, shards: round trips | 3.30 / 3.30 | 3.27 / 3.77 | 3.45 / 3.29 |
| typed whole, planet: reads | 11.8 / 8 / 31 | 12.9 / 9 / 32 | 16.8 / 11 / 55 |
| typed whole, planet: round trips | 3.04 / 3.02 | 3.09 / 3.09 | 3.11 / 3.05 |
| typed whole, shards: reads | 21.2 / 14 / 85 | 22.3 / 15 / 86 | 26.2 / 17 / 107 |
| typed whole, shards: round trips | 3.54 / 3.81 | 3.40 / 3.09 | 3.11 / 3.08 |

The first time an isolate prefers a country, opening its file costs one more
read and one more round trip.

### Queries about no place

Without `countries=`, every shard used to be asked, and each costs its own
dictionary block for the exact lookup and the prefix, and postings and
payload wherever the prefix matches. From v2 the build also publishes a
planet (`planet.mokuji`, listed in the manifest under `places_planet`;
[docs/datasets.md](docs/datasets.md#the-planet)): every shard's documents in
one file, numbered as the shards' answers are ranked against each other, so
its first documents for a prefix are theirs. Such a query reads the planet
alone; a query with `countries=` reads the shards as before. Each document
in the planet carries its country, so `segment` still names the shard a
place is in. A place is up to two documents, so the planet is asked for
twice `limit`, which always holds the first `limit` places.

Over the latency set's 2,776 partly typed names and the 1,000 famous names
typed whole, against v2's shards, measured as above (round trips first pass
/ second pass; the round trips include CPU time on a loaded machine, and
compare only with each other):

| | range reads, mean / p50 / p99 | round trips, mean, p99 | chunks fetched, first pass |
|---|---|---|---|
| partly typed, seven shards | 40.8 / 27 / 108 | 3.70 / 3.70, 5 | 2.00 |
| partly typed, seven shards, ranges read once | 34.4 / 20 / 103 | 3.65 / 3.63, 5 | 2.00 |
| partly typed, planet | 14.8 / 14 / 34 | 3.06 / 3.05, 5 | 1.51 |
| typed whole, seven shards | 28.8 / 22 / 92 | 3.68 / 3.42, 5 | 4.53 |
| typed whole, seven shards, ranges read once | 21.2 / 14 / 85 | 3.64 / 3.28, 5 | 4.53 |
| typed whole, planet | 11.8 / 8 / 31 | 3.11 / 3.06, 5 | 3.59 |

"Ranges read once" is the Worker remembering, for the length of a request,
the ranges it has read: an exact lookup and a prefix walk start at the same
dictionary block, and exact and prefix hits share payload blocks. Asking for
`limit` documents rather than twice as many would save four more reads, but
the first ten documents name fewer than ten places for 488 of the partly
typed names and 332 of the famous ones.

The first result is the same as from the shards for all 2,776 and all 1,000.
The whole list differs for 146 and 160. In 83 and 58 of them the shards gave
fewer than ten places: each shard is asked for its first ten documents, and
when a place fills two of a shard's ten, places of a lower rank from other
shards take their place, or nobody does. In 140 and 141 the places only the
planet lists rank higher than the ones only the shards list, and once the
other way (`Saint-Étienne`, in its tenth place).

A smaller file was measured first, on v1: the 1,579,087 places with at least
4 names (125 MB), answering only when it could show that the shards would
answer the same, and asking the shards otherwise. It answered 1,298 of the
partly typed names and 208 of the famous ones; the others paid for both, and
round trips rose from 3.2 to 4.7 and 5.6 at the mean.

`source` is the record id, `<source id>:<upstream id>`, which files built by
`pipeline/build.py` (v1 on) carry as the last payload column. v0's files do
not, and their results have `source: null`.

`Server-Timing` reports whether the answer came from the answer cache
(`answer`, `hit` or `miss`), chunk cache hits and misses, reads, R2 time for
chunks, R2 metadata calls (heads and manifest reads) and their time, the time
spent opening the dataset in this request (`open`, 0 when the isolate had it
open), and total time.

Answers are kept whole in the edge cache ([How it reads](#how-it-reads)), and
sent with `Cache-Control: public, max-age=300`, with `Vary: Accept-Language`
when `lang=` is absent, so a browser asks again for a prefix it typed five
minutes ago at the earliest. Five minutes is also how long a browser can keep
an answer from the previous dataset after a new one is served. A request with
`Cache-Control: no-cache` (a hard reload, or DevTools with the cache off)
passes the answer cache and reads; `file=` answers are never kept.

### POIs

`types=poi` completes points of interest (shops, restaurants, stations,
landmarks) instead of place names: for now the 2.6 million places of
[Overture Maps Places](sources/overture-places/README.md) in Japan, and
from pois-v6 Japan's 9,043 railway stations from
[国土数値情報](sources/jp-ksj-n02/README.md) (鉄道データ, ranked by its
駅別乗降客数データ) in place of Overture's records of them, and its 56,807
schools and 79,532 municipal offices and halls
([学校データ, 市町村役場等及び公的集会施設データ](sources/jp-ksj-facilities/README.md))
in place of Overture's records of the same name nearby, and 130,295
restaurants from 厚生労働省's food business permits
([食品衛生申請等システム](sources/jp-mhlw-food/README.md)) that no other source
has, from a collection of their own (`JP_POIS_MANIFEST`; built by `pipeline/pois.py`,
[docs/datasets.md](docs/datasets.md#poi-indexes)). They are kept out of
place-name completion, which stays the default, so that `セブン` or `渋` do not
fill with convenience stores unless POIs are asked for. A POI is found from
the start of its name, and from where a word of it may start, after a space
or where the script changes (`たらこスパ` finds 東京たらこスパゲティ 渋谷店),
below the names that start with what was typed
([Names from the middle](docs/datasets.md#names-from-the-middle)).

POIs are rebuilt weekly from their sources, and their ranking changes with
them. The data has known faults: Overture's records include places that
have closed and copies filed far from the place (the table below, and the
[caveats](sources/overture-places/README.md#caveats)).

```json
{
  "q": "東京タワ",
  "normalized": "東京タワ",
  "results": [
    { "type": "poi", "source": "overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288",
      "name": "東京タワー", "name_default": "東京タワー", "name_lang": null,
      "lat": 35.6586007, "lon": 139.7456626, "category": "historic_site", "city": "港区",
      "match": "prefix", "segment": "2026-11-24/JP.mokuji" }
  ],
  "lang": "ja",
  "types": ["poi"],
  "prefer": [],
  "attribution": ["Overture Maps Foundation, overturemaps.org", "Data from Meta. Available under CDLA Permissive 2.0."],
  "license": ["CDLA-Permissive-2.0"],
  "pois_dataset": { "name": "jp-pois/manifest.json", "version": "2", "segments": ["2026-11-24/JP.mokuji"] },
  "cost": { "range_reads": 6 }
}
```

- A POI result has `type: "poi"`, `source` (the
  record's GERS id, `overture-places:<uuid>`; from pois-v2 the file stores
  it compact and the Worker writes it out, so the answer is the same),
  `category` (Overture's taxonomy:
  `convenience_store`, `train_station`, `japanese_restaurant`), and `city`,
  the locality of its address as the source wrote it (`港区`, `大阪市北区`,
  sometimes romanized: `Sapporo`), or `null`. It has no `population`.
- From pois-v6 a station of 国土数値情報 has `source`
  `jp-ksj-n02:<code>` (the code is not stable across the data's yearly
  editions), `category` `train_station`, `city` the municipality its point
  is in (国土数値情報's 行政区域データ: `神戸市東灘区`), and `lines`, the lines that stop there with the company running
  each, as the data names them:
  `[{ "name": "山手線", "operator": "東日本旅客鉄道" }, …]`. Other POIs have
  no `lines`.
  `name` follows `lang` as for places, from the names the record has in
  `ja`, `en`, `ko` and Chinese; few records in Japan have them.
- `attribution` and `license` are those of **the POIs returned**, not of
  the whole file: Overture's credit when an Overture record is among them,
  then the credit of each dataset the results came from, as Overture words it (`Data from Meta. Available
  under CDLA Permissive 2.0.`). A result from Foursquare adds Foursquare's
  copyright line and its NOTICE, under Apache-2.0; one from AllThePlaces adds
  CC0-1.0. A station of 国土数値情報 adds 「国土数値情報（鉄道データ）」
  （国土交通省）…を加工して作成 and the same for 駅別乗降客数データ, when its
  rank used the ridership, and for 行政区域データ, for its city, under
  CC-BY-4.0; an answer of stations alone
  carries no Overture credit. Show them with the results.
- `countries` filters POIs as it does places (only `JP` has any); `prefer`
  does not apply to them, since a POI file is one country's.
- With `types=place,poi` both lookups run at once and the lists are merged:
  the leading exact matches of each first (places', then POIs'), then a
  place and a POI in turn. Their ranks are not on one scale, so neither list
  can push the other out. Results carry `type` (`place` or `poi`), the
  response `dataset` for places and `pois_dataset` for POIs, and
  `attribution` the credits of both.
- An exact match is promoted with 0.8 of the best prefix match's rank, not
  0.5: `新宿` is exactly the name of two minor historic sites, at 0.66 of
  新宿御苑前駅.
- The answer cache keys POI answers by both manifests' ETags and `types`;
  place-only answers keep the key they had.

**Ranking.** Shops have no population or names in many languages, so the
prior is the source's confidence (0 to 1), plus 1 for a landmark (stations,
airports, museums, stadiums, malls, department stores, universities, and
GeoNames' mountains, rivers and lakes), 0.5 for
a facility (parks, hotels, hospitals, temples and shrines, historic sites,
libraries), 0.25 for a brand Wikidata knows (a chain), and 0.25 less for a
company or contractor, a parking lot or a record with no category.
Overture has not conflated its datasets in Japan (every record has one), so
the number of sources says nothing and is not used.

From pois-v6, stations come from 国土数値情報, whose 鉄道データ has every
passenger station: Overture's station records near a station of their name
are left out as the same station, and those far from every one of their
name lowered as misplaced copies (`新大阪駅` in 墨田区). A station ranks at
0.9 plus 1 for a landmark, plus 0.1 for every factor of ten of its
ridership above 1,000 a day: `新宿駅` 2,243, `札幌駅` 2,124, a station
without a number 1,900, so that `渋谷`, `札幌` or `横浜` start with the
station. After the first result these stations take every other place, so
that `上野` is 上野駅, 上野マルイ, 京成上野駅, 上野城 rather than five
stations; a query ending in `駅` is answered by rank. Twice the limit is
looked up for that, about half as many range reads again
([Stations](docs/datasets.md#stations)).

The landmark and facility bonus goes only where the category can be
believed (from pois-v2): Meta's and Foursquare's categories earn it, but a
record from Microsoft, AllThePlaces or another dataset earns it only when its
name agrees (`金沢21世紀美術館` is a museum, `タカラスタンダード 福井ショールーム`
is not an exhibition venue), and no record named as a shop does (a branch,
`…店`, outside stores and malls, or a name with a word for food and drink
outside museums: `ラーメン大学城北キャンパス`). What was measured to choose this
is in [docs/datasets.md](docs/datasets.md#category-trust).

From pois-v3, a chain's branch filed as a mall or department store earns no
landmark bonus (`ユニクロ 原宿`, `イオン江別店`; `イオンモール常滑` keeps it),
chains being told by the records' brand field
([Chains](docs/datasets.md#chains)), and a landmark's misplaced copy, a
record named after it far from where GeoNames has a feature of that name,
is ranked as low as a parking lot (`仙台駅` in さいたま市, `羽田空港` in 川越市;
[Misplaced copies](docs/datasets.md#misplaced-copies)).

Measured from files on disk (`node scripts/measure-cost.ts
build/pois-v2/manifest.json`), every prefix of 18 queries (102 keystrokes:
`スタバ`, `東京タワー`, `マクドナルド`, `starbucks`, `tokyo station`, …): 10.5
range reads at the mean (p50 11, p99 22), 2.6 round trips (p99 5), 3.1
chunks fetched on a miss in the first pass (pois-v1: 10.7, 2.6, 3.2;
pois-v3: 10.7, 2.6, 3.1).
`types=place,poi` adds these reads to the place lookup's, in the same round
trips.

What `types=poi` gives (first results, `lang=ja`, pois-v3):

| Query | First results |
|---|---|
| `東京タワ` | 東京タワー (observatory, 港区), 東京タワーと東京スカイツリーの中間地近辺, 東京タワーズ |
| `東京タワー` | 東京タワー (observatory), 東京タワー (historic_site, 港区), … |
| `スターバックス` | the records named exactly スターバックス (AllThePlaces, a brand: 千葉市美浜区, 宗像市, 武蔵野市, …); pois-v1 put Microsoft's branches filed as `shopping_mall`, `park` and `resort` first |
| `スタバ` | the two records named exactly スタバ (神戸市), then スタバイオンモール, … |
| `セブン` | セブンパークアリオ柏, セブンパーク天美, セブンタウンせんげん台 (shopping malls); pois-v2 had a セブン-イレブン Meta calls a mall sixth, pois-v1 a セブン銀行 ATM booth fifth |
| `マクドナルド` | マクドナルド (meta, many records named so), then the branches |
| `渋谷` | 渋谷区立松濤美術館, 渋谷マルイ, 渋谷フクラス, … (no 渋谷駅 record exists) |
| `新宿` | 新宿御苑前駅, 新宿歴史博物館, 新宿ミロード |
| `羽田` | 羽田空港 新整備場, 羽田空港anaサテライト, 羽田空港 航空貨物ターミナル |
| `羽田空港` | 羽田空港 (大田区), then the records named 羽田空港 …; pois-v2 had 羽田空港 in 横浜市, 京都市, 岡山市, 加古川市, 川越市, 松戸市 and 千代田区 next |
| `仙台駅` | 仙台駅 (仙台市青葉区, twice), 仙台駅 (太白区), then 仙台駅 exits; pois-v2 put 白石市, さいたま市 and 福島市 first |
| `新大阪駅` | 新大阪駅 (大阪市北区, 3.5 km off: too near to call a copy), 新大阪駅 20番線ホーム, 新大阪駅 Shin-Osaka Station; pois-v2 put 長岡京市 and 大田区 first |
| `イオン` | イオン (shopping_mall, 由利本荘市), then AllThePlaces' イオンモール |
| `ユニクロ` | ユニクロ (the records so named); pois-v2 put ユニクロ Kitte博多店 and ユニクロ 原宿, malls to Meta, first |
| `ラーメン` | ラーメン博物館, then ラーメン魁力屋 (pois-v1 had ラーメン大学城北キャンパス, a restaurant Meta calls a university, first) |
| `lawson` | ローソン (AllThePlaces, `en`: Lawson) |
| `tokyo tower` | two minor records named "Tokyo Tower": the tower has no English name |

The data's own problems are listed in
[sources/overture-places/README.md](sources/overture-places/README.md#caveats).

#### Near a point

`near=lat,lon` completes POIs near a point: typed in Shibuya, `セブン` is the
セブン-イレブン 162 m away, not セブンパークアリオ柏, the best-ranked of 24,580
matches in Japan.

```json
{
  "q": "セブン",
  "results": [
    { "type": "poi", "source": "overture-places:ee9ab1ed-d28f-4a57-91ad-cd2990243c5b",
      "name": "セブン-イレブン", "lat": 35.6577297, "lon": 139.70316, "distance_m": 162,
      "category": "convenience_store", "city": "渋谷区", "match": "prefix", "segment": "2026-11-24/JP.mokuji" }
  ],
  "near": { "lat": 35.658188, "lon": 139.701462 },
  …
}
```

- POIs come from two lookups at once: the nationwide one, as without
  `near=`, and the near index (`JP.near.mokuji`, listed under `pois_near`;
  [docs/datasets.md](docs/datasets.md#the-near-index)), whose terms are names
  keyed by geohash cell, `xn76f:セブン-イレブン 渋谷中央街店`. The Worker
  completes `<cell>:<what was typed>` in the point's cell and the three
  beside the quarter of it the point is in, at 5 characters (cells of 4.9 by
  4.0 km in Tokyo) and at 6 (0.6 by 1.0 km): 8 prefix lookups, each for its
  first 10 POIs, all at once. That reaches at least 2 km in every direction
  at the coarse level and 300 m at the fine one, which has the nearest
  branches of a chain whose coarse cell has hundreds.
- Every candidate scores its rank times `1 / (1 + d / 1 km)`, and never less
  than `0.1 / (1 + d / 1,000 km)` (`nearWeight` in `packages/places/src/complete.ts`): a chain
  store 500 m away (1,240 × 0.67) outranks a station 3 km away (1,700 × 0.25),
  and a famous place far away keeps about a tenth of its rank, so it still
  comes first when nothing near has its name (`東京タワ` from Osaka is
  東京タワー, 401 km; `羽田空港` from Sapporo is 羽田空港), and is passed by
  what is near when something is. Exact matches are promoted as without
  `near=`, compared on these scores.
- Every result, place or POI, has `distance_m`, in whole metres from the
  point, and the response echoes the point as `near`. Place names are not
  reordered: no place-name file is keyed by cell (POIs include the stations,
  `train_station`, which is what "stations near me" needs).
- The point is rounded to the centre of its geohash cell of 7 characters
  (153 by 153 m at the equator, 153 by 124 m in Tokyo) before anything is
  looked up, so the answer cache keys a cell, not a point, and two users a
  street apart share answers. The cells looked up are the point's own;
  distances are off by about 100 m at most. `near` is not written to the query
  demand dataset.
- A point outside Japan is valid and finds nothing near: the nationwide
  candidates answer, with distances. From pois-v5 the manifest lists the
  area each near file covers (`pois_near.JP.cover`: the geohash cells of 3
  characters, 156 km a side at the equator, that its POIs are in), and the
  Worker neither opens nor reads the file when no cell it would look in
  around the point is within one of them, so `near=` in Seoul or Paris reads
  what a query without it does. Every POI is in a listed cell, so this never
  changes an answer, and points by the edge (与那国, 南鳥島, 父島, 稚内) still
  look the file up. `near` must be two decimal numbers,
  latitude −90 to 90 and longitude −180 to 180, or the answer is 400.

**Measured** (`node scripts/measure-near.ts build/pois-v4/manifest.json
--cost`): 10 places (Sapporo, Sendai, Shibuya, Yokohama, Nagoya, Kyoto, Namba,
Hiroshima, Tenjin, Naha) × 14 prefixes (`セブン`, `ローソン`, `スタバ`,
`マクドナルド`, `駅`, `郵便局`, `病院`, `ラーメン`, `イオン`, `公園`,
`ファミリーマート`, `スターバックス`, `すき家`, `starbucks`), 140 pairs, with
the nearest POI the prefix matches found by reading every match. In 114
pairs a match is within 2 km. Three ways: without `near=`; **A**, the
nationwide first 50 (the most `limit` allows) reranked by the same score, as
a reader without the near index could; and **C**, `near=` as served:

| | none | A | C |
|---|---|---|---|
| first result within 2 km (of 114) | 1 | 29 | 113 |
| results of the first ten within 2 km, mean (of 114) | 0.11 | 0.31 | 7.47 |
| the nearest match among the first ten (of 114) | 4 | 7 | 106 |
| the nearest match among the first ten (of 140) | 19 | 29 | 125 |
| distance of the first result, median (of 140) | 453 km | 12 km | 305 m |

A misses the nearest match that C finds in 101 of the 140 pairs; C misses
one A finds in 5, all prefixes few names start with and whose nearest match
is 7 km or more away (`スタバ`, `公園`), where records named exactly so,
farther still, are promoted above it. Of the 15 pairs where C's first ten
miss the nearest, 8 are a chain whose first ten are its own branches a few
hundred metres farther (the nearest is ローソン 渋谷… 77 m away, the first ten
records named exactly ローソン, the first 236 m away), and 7 such rare
prefixes with nothing within 2 km. Ten famous places typed from far away
(東京タワ from Osaka, 羽田空港 from Sapporo, 東京ディズニーランド from Naha,
新大阪駅 from Hiroshima, …): the first result without `near=` is still first
in 8, second in one (大阪城 from Shibuya: 大阪城野球場 below 大阪城公園駅,
both 394 km), and fifth rather than fourth in the last (金閣寺 from Shibuya,
below 金閣·鹿苑寺).

What it costs, per keystroke (every prefix of the 14 queries at the 10
places, 580 keystrokes; reads from disk with a delay each, as
`scripts/measure-cost.ts` measures):

| | range reads, mean / p50 / p99 | round trips, mean / p99 |
|---|---|---|
| without `near=` | 10.2 / 11 / 22 | 2.3 / 4 |
| `near=`, cells of 5 and 6, quarter (served) | 43.0 / 41 / 74 | 3.3 / 6 |
| `near=`, cells of 5 and 6, all eight around | 71.2 / 71 / 133 | 4.0 / 6 |
| `near=`, cells of 5 only, all eight around | 48.0 / 46 / 90 | 3.5 / 5 |
| `near=`, cells of 6 only, quarter | 26.6 / 24 / 48 | 3.2 / 4 |

The lookups run at once, so `near=` adds about one round trip (the near
terms' postings, which the completions table rarely answers for a cell), and
reads: a dictionary block and a postings read per cell, and the payload of
up to 80 POIs, about 27 reads, fewer than the POIs because a cell's POIs are
numbered together. The first `near=` request in an isolate opens `JP.near.mokuji` too
(one head and its resident set, 240 KB). All eight cells around found what
the quarter does (125 of 140 against 125) for 65% more reads; cells of 6
alone miss more of the rural and edge cases (first result within 2 km in
109, nearest in the first ten in 117); cells of 5 alone miss the nearest in
dense places (94); 5 POIs a cell rather than 10 found 120. A smaller
completions threshold for the near file (128 terms, not 1,024) changed
nothing, and payload blocks of 64 POIs rather than 256 cost more reads
(49.6) and 17 MB.

**Foursquare's NOTICE.** Results from Foursquare's data are distributed under
the Apache License 2.0, and Foursquare asks that an API include its NOTICE in
its developer documentation; it is
[sources/overture-places/NOTICE-foursquare.txt](sources/overture-places/NOTICE-foursquare.txt):
"© 2026 Foursquare Labs, Inc. All rights reserved. The Foursquare OS Places
dataset (the “Data”) is licensed under the Apache License, Version 2.0…".

### `GET /v1/jp-postal?q=&limit=`

Japan's postal codes, in both directions: a code, or its first digits, to the
addresses it is for, and an address to its codes. Endpoints whose data and
keys belong to one country are named for it (`jp-`), so that another
country's postal codes or addresses can be an endpoint of their own.

| Parameter | |
|---|---|
| `q` | Required. At most 100 characters. Digits with separators (`100-0001`, `〒１００－０００１`) are a code, at most 7 digits; anything else is an address, written prefecture first as Japan Post writes it, spaces ignored |
| `limit` | Optional. 1 to 50, default 10 |

```json
{
  "q": "100-0001",
  "normalized": "1000001",
  "by": "code",
  "results": [{ "code": "1000001", "address": "東京都千代田区千代田", "match": "exact" }],
  "attribution": ["郵便番号データ（日本郵便株式会社）"],
  "license": ["LicenseRef-JP-JapanPost-ZipCode"],
  "dataset": { "name": "jp-postal/manifest.json", "version": "2" },
  "cost": { "range_reads": 3 }
}
```

`by` is `code` or `address`, the direction `q` was read in. `match` is
`exact`, `prefix` (`100` lists the codes it begins, `東京都千代田区丸の内`
the codes of its buildings too), or `within`: no address begins with `q`,
and the result is the longest one that `q` begins with, so an address typed
with its block number (`北海道札幌市中央区大通西5丁目`) finds its town's codes.
A town with more than one code is a result for each, with Japan Post's note
on which part of the town it is for: `大通西` is `0600042` for
`（１〜１９丁目）` and `0640820` for `（２０〜２８丁目）`. Choosing between them
needs the chome or the floor, which a key lookup does not read. The file is
one dictionary of both keys (mokuji demo/postal): the codes sort among the
digits and the addresses among the CJK, so a prefix of one never reaches the
other. Once it is open, either direction is two range reads.

Japan Post claims no copyright in the table and allows it to be distributed
freely, in no license's words, so `license` names those terms as
`LicenseRef-JP-JapanPost-ZipCode` ([sources/jp-postal](sources/jp-postal/README.md));
the credit is given anyway.

### `GET /v1/jp-address?q=&limit=`

Japan's addresses to the town (町字) or the municipality, with a
representative point, from the Address Base Registry's 725,970 towns and
1,842 municipalities.

| Parameter | |
|---|---|
| `q` | Required. At most 100 characters. An address, best written prefecture first |
| `limit` | Optional. 1 to 50, default 10 |

`q` is sent URL-encoded: Cloudflare answers a URL with raw Japanese in it
with an empty 400 before the Worker sees it, and curl sends it as typed
unless told to encode it.

```sh
curl -G https://places.reearth.land/v1/jp-address \
  --data-urlencode "q=東京都千代田区丸の内1-9-1"
```

```json
{
  "q": "東京都千代田区丸の内1-9-1",
  "normalized": "東京都千代田区丸の内1-9-1",
  "results": [
    { "address": "東京都千代田区丸の内1丁目", "lat": 35.68156, "lon": 139.767201,
      "position_from": "self", "match": "within" }
  ],
  "attribution": ["「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Placesが作成, 公共データ利用規約（第1.0版）"],
  "license": ["LicenseRef-JP-PDL-1.0"],
  "dataset": { "name": "jp-address/manifest.json", "version": "2" },
  "cost": { "range_reads": 7 }
}
```

An address is looked up in three ways, each only when the one before finds
nothing:

1. **`exact` and `prefix`**: the towns and municipalities whose address
   begins with `q`, in dictionary order. 2 range reads.
2. **`within`**: the longest one that `q` begins with, so an address typed
   with its block number finds its town. A hyphenated block address is also
   read with its first number as the chome (`丸の内1-9-1` as
   `丸の内1丁目9-1`), since the registry keys a town with a chome by it, and
   the longer of the two found is the result; a town with no chome
   (`東京都利島村1-2`) is found as typed. 1 or 2 range reads more.
3. **`fuzzy`**: the towns sharing most of the query's character bigrams,
   from a second file (mokuji demo/fuzzy), ranked by BM25 with a prior for
   a municipality. This is what finds an address typed without its
   prefecture (`千代田区丸の内`), a municipality by its name alone (`和光市`,
   `札幌市中央区`), or one with a character wrong. Each fuzzy result has a
   `score`; results are best first. 7 to 22 range reads, most of them
   side by side.

`q` is normalized by the files' tokenizer, `ja-address` (`ja-address-bigram`
for the fuzzy file, which cuts the same normalization into bigrams), so
`一丁目`, `1丁目` and `１丁目` are one key, as are `丸ノ内` and `丸の内` and
`茅ケ崎` and `茅ヶ崎`; `address` is written as the key is, chome in Arabic
numerals.

`position_from` says whose point `lat` and `lon` are: the town's own
(`self`), its 大字・町's (`oaza_cho`), or its municipality's
(`municipality`), for a town the registry has no point for and for a
municipality itself. It is `null`, with `lat` and `lon`, when there is no
point at all.

The fuzzy search is the reader's `MokujiIndex.search`, which ranks as
`mokuji search` does, with `--any --probe 6 --boost municipality`: the
union of the postings of the query's six rarest bigrams, which the
dictionary names before any postings are read, scored by BM25 (k1 1.2,
b 0.75) over the bigrams each town has, plus ln(1 + 10) for a municipality.
b is BM25's usual 0.75 rather than the 0 mokuji demo/fuzzy measures damaged
addresses with. Over the whole file, for 300 addresses each:

| b | One character substituted | One deleted | Prefecture left off | Municipality alone: it, or one of its name, first |
|---|---|---|---|---|
| 0 | 76% / 89% | 80% / 92% | 96% / 99% | 64.1% |
| 0.5 | 77% / 90% | 81% / 93% | 98% / 99% | 95.4% |
| **0.75** | **77% / 91%** | **81% / 94%** | **97% / 99%** | **99.3%** |

(top 1 / top 5; the last column over all 1,912 municipalities, typed without
their prefecture). Without length normalization, a town that repeats its
municipality's name (`広島県府中市府中町`) holds the query's bigrams twice and
outranks the municipality, which the prior is too small to make up for.
Asking for every bigram first and for any of them only when that finds
nothing, as mokuji's demo page does, found the same addresses at b 0.75
(79% / 91% substituted, 98% / 99% without the prefecture, 99.3% of
municipalities) with nearly twice the requests for a damaged address, 33.0
against 18.5, so the union is asked for at once.

A query that begins an address is never guessed at: `東京都千代田区丸の口`
is `within` 東京都千代田区, not `fuzzy` 丸の内. The towns are the registry's,
not the residence-level addresses (`1丁目9番1号`), which mokuji
demo/addresses builds per prefecture.

### `GET /v1/jp-reverse?lat=&lon=&geometry=`

The 町丁目 a point is in, from the census's small-area boundaries
(令和2年国勢調査 小地域境界): 231,668 polygons, all 47 prefectures.

| Parameter | |
|---|---|
| `lat`, `lon` | Required. The point, in decimal degrees |
| `geometry` | Optional. `1` adds each result's polygon as `rings` |

```json
{
  "lat": 35.658581,
  "lon": 139.745433,
  "cell": "xn76ggr",
  "results": [
    { "address": "東京都港区芝公園4丁目", "address_from": "registry", "prefecture": "東京都",
      "municipality": "港区", "area": "芝公園4丁目", "municipality_code": "13103",
      "area_code": "13103009004" }
  ],
  "candidates": 3,
  "attribution": ["「令和2年国勢調査 小地域（町丁・字等）境界データ」（政府統計の総合窓口(e-Stat)、https://www.e-stat.go.jp/）を加工してRe:Earth Placesが作成, 政府標準利用規約（第2.0版）; 「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Placesが作成, 公共データ利用規約（第1.0版）"],
  "license": ["LicenseRef-JP-GSToU-2.0 AND LicenseRef-JP-PDL-1.0"],
  "dataset": { "name": "jp-reverse/manifest.json", "version": "2" },
  "cost": { "range_reads": 4 }
}
```

`address` is written as [`/v1/jp-address`](#get-v1jp-addressqlimit) writes
one, so that the one's answer is the other's key:

- `address_from` is `registry` when the census area's name matched exactly
  one 町字 of the Address Base Registry (`sources/jp-estat-boundaries/link.py`, "the
  name"): `address` is that 町字's address, as the registry writes it. This
  is 171,225 of the census's 220,625 areas, 78%.
- Otherwise it is `census`: the census's 町丁目 name after the registry's
  name for the municipality, 郡 included (`北海道松前郡松前町`, where the
  census writes `松前町`). That is where the two disagree on what an area is
  called (`愛知県豊田市小原大倉町`), or where the census's municipality no
  longer exists: Hamamatsu's seven wards of 2020, which the registry has
  replaced with three, keep their census names (`静岡県浜松市中区元城町`).
- Either way it is normalized by `ja-address`, chome in Arabic numerals
  (`芝公園4丁目`, not the census's `芝公園四丁目`).

Over 2,993 areas sampled, `address` was a key of `/v1/jp-address` for 82.7%
of them, against 71.9% for the census's own names.

`prefecture`, `municipality` and `area` are its parts, the municipality as
the registry writes it. `municipality_code` is the census's 5-digit code
(PREF and CITY), the first five digits of the registry's `lg_code`, and
`area_code` the census's `KEY_CODE` for the small area. `results` is empty
when no 町丁目 holds the point: at sea, in the 351 lakes and bays the census
draws apart, or outside Japan.

The file is built by `pipeline/jp.py reverse` (read by `packages/places/src/jp.ts`): each polygon is
covered by geohash cells, coarse inside it and fine along its boundary, and
those cells are its terms. A cell's prefixes are the cells holding it, so
the point's cells at the precisions the file declares (5, 6 and 7, from 4.9
km down to 153 m) are looked up at once, and a cell on a boundary names
every polygon it touches. `candidates` is how many came back; a
point-in-polygon test over the geometry in the payload (even-odd over every
ring) settles them. Once the file is open, a point is 2 or 3 range reads.
The geometry is the 1 m edition, rounded to 10⁻⁵°, which answers as the
census's own 10⁻⁶° geometry does for 99.98% of points over the land and
differs only within about a metre of a boundary (mokuji demo/reverse, "Two
editions").

`rings` are `[lon, lat]` rings, closed, holes and islands alike, and the
point is in the polygon when it is inside an odd number of them. The census
does not say which ring is a hole, so a GeoJSON polygon made of them, which
reads its first ring as the outline and the rest as holes, is right for a
町丁目 of one ring and may not be for one of several.

### `GET /v1/<dataset>`

Each collection `/v1/datasets` lists answers at `/v1/<id>`, by the kind of
question it answers (`kind` in `src/catalog.ts`; a new collection is a new
entry there):

- `/v1/places` and `/v1/jp-pois`: completion as typed, with the parameters
  of [`/v1/autocomplete`](#get-v1autocompleteqcountriespreferlimitlangtypesnear)
  but `types`, which is the endpoint's (`place` and `poi`);
- `/v1/jp-postal`, `/v1/jp-address` and `/v1/jp-reverse`, below.

### `GET /v1/search?q=&limit=&datasets=`

One `q` asked of several collections at once, for a caller that wants
every kind of answer in one request (a server, a bot) rather than a box
that completes as it is typed. `datasets` is a comma-separated list of ids,
by default `places,jp-pois,jp-address`, and `jp-postal` too when `q` is a
postal code; `jp-reverse` is asked by a point, not a `q`, and is not one.
Each answers as its own endpoint does, under its id in `sections`, with its
`status` and its own credits; nothing ranks one collection's answers
against another's.

```json
{ "q": "東京", "sections": { "places": { "status": 200, "results": [ … ], "attribution": [ … ] },
  "jp-pois": { … }, "jp-address": { … } } }
```

### `GET /v1/datasets`

The collections the API answers from: what each answers, where, from which
of this repository's sources and how it is rebuilt, when the build served
was made, and, for a reader that reads the files itself, its endpoint, its
manifest and every file the manifest lists, as [`/files`](#get-fileskey)
URLs, and the credits the files carry.

```json
{
  "datasets": [
    {
      "id": "jp-address",
      "endpoint": "/v1/jp-address",
      "about": "Japan's addresses down to the town (町字), completed as typed or found when written loosely, with a point each",
      "coverage": "JP",
      "sources": ["jp-abr"],
      "updates": "weekly when the Address Base Registry changes",
      "built": "2026-11-20",
      "count": 727390,
      "manifest": "/files/jp-address/manifest.json",
      "generation": 2,
      "tokenizer": "ja-address",
      "attribution": ["「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Placesが作成, 公共データ利用規約（第1.0版）"],
      "license": ["LicenseRef-JP-PDL-1.0"],
      "files": [
        { "role": "segment", "countries": ["JP"], "url": "/files/jp-address/2026-11-20/town.mokuji",
          "length": 4704083, "content_hash": "sha2-256:24f706d0…" },
        { "role": "fuzzy", "url": "/files/jp-address/2026-11-20/fuzzy.mokuji",
          "length": 17610214, "content_hash": "sha2-256:8bc99a51…" }
      ]
    }
  ]
}
```

`about`, `coverage` (`world` or a country), `sources` (folders under
`sources/`), `updates` and `query` are the Worker's own description
(`src/catalog.ts`). `query` says how a client holding only mokuji asks the
files: `prefix` (mokuji's `prefix`), with `fallback: "longest-prefix"`
(mokuji's `lookupPrefix` with the query as its reading: an address typed
past what the file keys finds its town), then the `fuzzy` file's `search`,
whose options are on that file's entry as mokuji's `search()` takes them;
or `reverse-geohash` (mokuji's `locate`). `payload` is how a result's
payload reads. `about_ja` and `updates_ja` say `about` and `updates` in
Japanese. `licenses` names each license the dataset's files are under, with
its terms (`url`), in English and Japanese. `built` is the date of the folder the manifest points
into, or `null` for a collection not yet laid out that way. `count` is how
many entries the served build has: places, POIs, postal codes' rows, towns
or census areas, from the build's `sources.lock.json` beside its files
(`counts.kept`) or the segments' documents where each is one entry; `null`
when neither says.

`id` is `places`, `jp-pois`, `jp-postal`,
`jp-address` or `jp-reverse`. `role` is what the file is to its manifest: a `segment`, with
the `countries` of its region if it has one, or a file listed beside the
segments, which a collection of the segments does not read: `codes` (with
its `scheme`, `iata`), the `planet`, a `country` file or a POI `near` file
(with its `country`), the address `fuzzy` file. `tokenizer` is the
segments'; a listed file says its own in its metadata. The answer is kept
at the edge under the manifests' ETags and may be kept by a browser for a
minute.

### `GET /files/<key>`

An object in the bucket, by its key (as `/v1/datasets` lists them).

A mokuji file is served in ranges: 206 for a range, 416 for one past the
end, 200 with the whole object when no range is asked. This is what a
browser running mokuji.js reads. A file can be rebuilt under its key
(below, [Data](#data)), so a browser keeps it five minutes and then asks
again; a reader that must not mix two builds' bytes checks the file's
`content_hash` in `/v1/datasets`.

A `.json` object, a manifest above all, is served whole, as
`application/json`, with its ETag, whatever `Range` asks for, and
`If-None-Match` is answered 304. A manifest is the one object that can be
rewritten, so it is cached for a minute, at the edge and in the browser,
not for good.

### `GET /attribution`

Each dataset's credits and licenses, as a page: what to show where a
dataset is used, and what a short credit links to (`Re:Earth Places`, linked
here, where there is no room for the rest). `/ja/attribution` is the same in
Japanese, and `/attribution/<id>.txt` a dataset's credits as text, which
`download.sh` saves with the files. It is made from the catalog (`src/attribution.ts`), so every dataset
served is on it.

### `GET /files/<id>/SHA256SUMS`

The SHA-256 of a collection's manifest (`<id>/manifest.json`) and of every
file it lists, as `sha256sum -c` reads them: `<hex>  <path>`, each path
relative to `<id>/`, `manifest.json` last. The files' hashes are those the
manifest records; the manifest's is of the bytes `/files` serves. Fetched
in order and checked, a copy is never a manifest pointing at files it does
not have; one fetched while a new build goes out fails the check, and is
fetched again. `text/plain`, cached for a minute, as the manifest is.

```sh
mkdir jp-postal && cd jp-postal
curl -fsSO https://places.reearth.land/files/jp-postal/SHA256SUMS
while read -r sum path; do curl -fsS --create-dirs -o "$path" "https://places.reearth.land/files/jp-postal/$path"; done < SHA256SUMS
sha256sum -c SHA256SUMS
```

```js
import { MokujiCollection, MokujiIndex } from "@reearth/mokuji";

const base = "https://places.reearth.land";
const { datasets } = await (await fetch(`${base}/v1/datasets`)).json();
const address = datasets.find((d) => d.id === "jp-address");
const town = await MokujiIndex.open(base + address.files.find((f) => f.role === "segment").url);
await town.lookup("東京都千代田区丸の内", 5);   // two range reads once open
const fuzzy = await MokujiIndex.open(base + address.files.find((f) => f.role === "fuzzy").url);
await fuzzy.search("千代田区丸の内", { any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" });
```

Each read is a request to the Worker, and each 64 KiB chunk it touches is
kept in the edge cache, as the API's own reads are
([How it reads](#how-it-reads)).

### `POST /v1/_warm`

Fills the chunk cache. Off unless `WARM_SECRET` is set; see
[Warming](#warming).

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
a chunk already being fetched share that fetch. What an isolate keeps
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
[docs/query-demand.md](docs/query-demand.md).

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
   Domains, e.g. `data.places.reearth.land`), which makes every object in it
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

To serve a build from `pipeline/build.py` instead, point `BUILD` at it; this
puts its `manifest.json` and every segment in it under `v1/` (the directory's
name):

```sh
BUILD=build/v1 pnpm seed:local
pnpm dev --var PLACES_MANIFEST:v1/manifest.json
```

`pnpm test` runs the tests in the Workers runtime
(`@cloudflare/vitest-pool-workers`) against two small shards in
`test/fixtures`, which `test/fixtures/build.sh` rebuilds with the mokuji CLI.

The Worker, `packages/places` and the scripts are TypeScript, run as they
are: wrangler and vitest bundle them, and Node 24 or later strips the types
of `node scripts/<name>.ts`. Imports name the `.ts` files and only syntax
that erases is used (`tsconfig.base.json`). `pnpm typecheck` checks them
(`tsconfig.json` for the Worker, the package and the tests against the
Workers runtime, `scripts/tsconfig.json` for the scripts); `pnpm types`
rewrites `worker-configuration.d.ts` after a change to `wrangler.jsonc`.

## Data

The bucket holds mokuji files and one manifest per dataset version:

```
places/manifest.json       the collection PLACES_MANIFEST names: segments, places_codes, places_planet and places_countries in one dated folder, with build_inputs (since 2026-11-24)
places/<date>/planet.mokuji          every shard in one file, for queries without countries=, 546 MiB
places/<date>/AF.mokuji … SA.mokuji  seven continent shards, each with a region
places/<date>/iata.mokuji            airport codes, listed under places_codes
places/<date>/JP.mokuji              Japan alone, for measurement with file=
places/<date>/countries/XX.mokuji    one file per country, for prefer=
places/<date>/sources.lock.json, attribution.json  what the build read, and its credits
jp-pois/manifest.json      Japan's POIs, JP_POIS_MANIFEST (/v1/jp-pois, and types=poi): its segment and near index in one dated folder, the stations' source under pois_stations, and what the build was made from under pois_inputs (pois/, deleted, until 2026-11-24)
jp-pois/<date>/JP.mokuji      Overture Places, 国土数値情報's stations, schools and offices, and 厚生労働省's restaurant permits in Japan, 333 MiB, with JP as its region
jp-pois/<date>/JP.near.mokuji the near index for near=, 410 MiB
jp-pois/<date>/manifest.json  the build's own manifest; previous-manifest.json, the one it replaced
jp-pois/<date>/sources.lock.json, attribution.json  what the build read, and its credits
jp-postal/manifest.json    the postal codes JP_POSTAL_MANIFEST names (/v1/jp-postal), into one dated folder, with build_inputs (since 2026-11-20)
jp-postal/<date>/postal.mokuji  Japan Post's table (2026-10-30 in the first), 2.2 MB
jp-address/manifest.json   the addresses JP_ADDRESS_MANIFEST names (/v1/jp-address), with the fuzzy file under jp_address_fuzzy (since 2026-11-20)
jp-address/<date>/town.mokuji   the Address Base Registry's towns and municipalities (2026-11-20 in the first), 4.7 MB
jp-address/<date>/fuzzy.mokuji  the same as bigrams, for the fuzzy search, 17.6 MB
jp-reverse/manifest.json   the 町丁目 boundaries JP_REVERSE_MANIFEST names (/v1/jp-reverse), into one dated folder (since 2026-11-24)
jp-reverse/<date>/chome.mokuji  the census's 2020 small areas with the registry's names, 93.3 MB
```

Builds are no longer numbered: each collection's manifest points into a
dated folder, and the bucket keeps the folder served and the ones before
it (three for the weekly collections; above), so rolling back is
rewriting the manifest. The numbered versions before that (`v0` to `v3`,
`pois-v1` to `-v6`, `jp-postal-v1`, `jp-address-v1` and `-v2`,
`jp-reverse-v1` and `-v2`) were deleted by 2026-11-24.

A build whose files a Worker cannot read waits for that Worker: deploy it
first, then publish. The POI payload's eleventh column (`lines`, since the
stations), the compact ids and `pois_near`, `pois_stations` and `cover`
in the manifest are each read by the Workers since the commit that added
them, and a Worker reads the builds before them as it did.

Every collection is uploaded by `scripts/publish.py <collection>` (above,
"Monthly POIs, postal codes and addresses"): with rclone, through R2's S3
API, which takes files over Wrangler's 300 MiB (the planet is 546 MiB, the
POIs' near file 370), the files first and the manifest last (MANIFEST.md
§6: a manifest that names a missing file fails every query that opens
it). `rclone.conf.example` is the remote, `r2`, without keys; with
1Password, copy `.env.rclone.example` to `.env.rclone`, which git ignores,
point it at the item holding an R2 API token's keys, and run under
`op run`:

```sh
op run --env-file=.env.rclone -- python3 scripts/publish.py places --build build/places --label "$(date -u +%F)"
```

Without it, copy `rclone.conf.example` to `rclone.conf` and fill in the keys.

A version that no one relies on yet can be rebuilt in place: its files
uploaded again under their keys, and its manifest last, which lists their
new hashes. The Worker reads a file by its hash in the manifest (How it
reads), so it moves to the new files when it next reads the manifest,
within two minutes. Until then the old build is answered from the chunks
cached under its hashes, and a read that misses them fails rather than
mixing two builds, the old manifest's sizes being no longer the files'. A version that is relied on goes under new keys, with a new
manifest, so that a reader holding the old one is not broken, and so does a
change of what a version lists (adding the planet, say).

### Monthly POIs, postal codes and addresses

The POIs are no longer versioned by hand. `.github/workflows/update-jp-pois.yml`
runs every Monday (and by hand), and rebuilds them when what they are made
from has changed since the build served (`scripts/publish.py jp-pois
--changed`: Overture's latest release, the month of 厚生労働省's permits, the
国土数値情報 files `source.json` names, the tree of `pipeline/`, `sources/`
and `indexes/jp-pois.json`). It fetches and normalizes every source of
`jp-pois` and GeoNames for the anchors, builds, and then:

1. `scripts/check-pois.ts` asks the build the queries of
   `scripts/pois-expect.json` (東京タワ, 新宿駅, 岡本駅, 開成高等学校,
   たらこスパ...) and stops if a first result is not the one expected;
2. `scripts/publish.py jp-pois` uploads the files to `jp-pois/<date>/`, never to be
   rewritten, stops if a file is more than 15% larger or smaller than the
   one served, then replaces `jp-pois/manifest.json`, the one object the Worker
   re-reads (within two minutes), with the build's manifest pointed at that
   folder, keeping the old one as `jp-pois/<date>/previous-manifest.json`;
3. two and a half minutes later, `scripts/smoke.ts` asks production, and if
   it fails the previous manifest is put back;
4. dated folders beyond the three newest are deleted.

The folder is the UTC date the run published on. A second run that day
writes the same folder again, so a build found broken can be replaced the
same day; the switch is as safe as to a new folder (files are read by their
hashes), and the rollback is to the day before's build.

A failure opens an issue. Rolling back by hand is copying a
`previous-manifest.json`, or another folder's `manifest.json` with its paths
prefixed by the folder, to `jp-pois/manifest.json`; no deploy is needed.

The workflow runs in the `production` environment and needs its secrets
`R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (an R2 token with Object Read &
Write on reearth-places alone, which rclone reads as
`RCLONE_CONFIG_R2_*`). The mokuji CLI is not compiled there: a build of
`pipeline/tools.json`'s commit for x86_64 Linux is kept in the bucket under
`_private/tools/`, which `/files` never serves, and the job checks it
against the hash in `tools.json`. A new pin is built and uploaded by hand:

```sh
C=$(python3 -c 'import json;print(json.load(open("pipeline/tools.json"))["mokuji"]["commit"])')
mkdir -p /tmp/mokuji-src && git -C ../mokuji archive $C | tar -x -C /tmp/mokuji-src
docker run --rm --platform linux/amd64 -v /tmp/mokuji-src:/src -w /src rust:1-bookworm cargo build --release -p mokuji-cli
op run --env-file=.env.rclone -- rclone --config rclone.conf.example copyto /tmp/mokuji-src/target/release/mokuji r2:reearth-places/_private/tools/mokuji-${C:0:12}-linux-x86_64
shasum -a 256 /tmp/mokuji-src/target/release/mokuji   # into tools.json
```

The same publish runs from a working copy:

```sh
op run --env-file=.env.rclone -- python3 scripts/publish.py jp-pois --build build/jp-pois --label "$(date -u +%F)"
```

`.github/workflows/update-jp.yml` does the same for the postal codes and
addresses, each a job of its own on Mondays: `jp-postal` when Japan Post's
table has a new Last-Modified, `jp-address` when the Address Base
Registry's town master does, or when `pipeline/jp.py`, `mokuji.py`,
`tools.json` or the source's folder changed. It fetches the source
(`sources/jp-postal`, `sources/jp-abr`), builds with `pipeline/jp.py`, asks
the build a few known queries (`scripts/check-jp.py`), and publishes with
`scripts/publish.py jp-postal` or `jp-address` under `jp-postal/<date>/` and
`jp-address/<date>/`, switching `jp-postal/manifest.json` and
`jp-address/manifest.json` (JP_POSTAL_MANIFEST, JP_ADDRESS_MANIFEST). The
census boundaries of `/v1/jp-reverse` change every five years and are still
built by hand.

### Japan

The postal code, address and 町丁目 files are built here by
`pipeline/jp.py`, each from its sources' corpus scripts (copied from
mokuji's demos at a0df2ff and 51b710c, whose corpora they reproduce byte
for byte), with JP as the manifest's region; each file records the hashes,
URLs and dates of the tables it was built from (`mokuji info`).

| Collection | Built by | From | Rebuilt |
|---|---|---|---|
| `jp-postal` | `pipeline/jp.py postal` | `sources/jp-postal` (Japan Post's table) | weekly by `update-jp.yml` |
| `jp-address` | `pipeline/jp.py address` | `sources/jp-abr` (the registry's 町字) | weekly by `update-jp.yml` |
| `jp-reverse` | `pipeline/jp.py reverse` | `sources/jp-estat-boundaries` (the 2020 census's small areas) and `sources/jp-abr` | by hand |

`jp-reverse` needs GDAL (`ogr2ogr`) to fetch, and takes about ten minutes
on a laptop (47 prefectures' coverings at once). By hand:

```sh
python3 sources/jp-abr/fetch.py --out work/jp-abr
python3 sources/jp-estat-boundaries/fetch.py --out work/jp-estat-boundaries
python3 pipeline/jp.py reverse --work work --out build/jp-reverse
python3 scripts/check-jp.py reverse build/jp-reverse
op run --env-file=.env.rclone -- python3 scripts/publish.py jp-reverse --build build/jp-reverse --label "$(date -u +%F)"
```

The place names are published the same way (`scripts/publish.py places`)
after `pipeline/build.py indexes/places-world.json`.

## Deploying

A push to `main` deploys (`.github/workflows/deploy.yml`): the tests, then
`wrangler deploy` in the `production` environment with the organization's
`CLOUDFLARE_API_TOKEN`, then `scripts/smoke.ts`, which asks every endpoint
one question with a known answer and reads the first bytes of every file
`/v1/datasets` lists. A red smoke test leaves the new version serving; roll
back with `git revert`, or `pnpm exec wrangler rollback` for the version
before. `workflow_dispatch` deploys `main` again by hand. Pull requests run
the tests and `wrangler deploy --dry-run` (`.github/workflows/ci.yml`).

By hand, from a committed tree:

```sh
pnpm exec wrangler secret put WARM_SECRET   # only to turn warming on
pnpm run deploy
pnpm run smoke
```

For up to five minutes after a deploy, a URL asked before it can still be
answered by the version before: the edge keeps an API answer for as long
as its `Cache-Control` says (`max-age=300`), whatever the request's own
`Cache-Control` asks. The smoke test asks under URLs of its own.

Data is not deployed by either: files go up to the bucket as
[Data](#data) says, and a manifest is switched in `wrangler.jsonc`, which
the push then deploys.

The Worker needs the R2 bucket `reearth-places` (binding `reearth_places`), the
Analytics Engine dataset `places_query_demand_1` (binding `query_demand`,
created on the first write), and the custom domain `places.reearth.land`. The
Cache API does not work on workers.dev, so the custom domain is the only
route.

## Next steps

- API keys, rate limiting and usage accounting.
- `/v1/search`, `/v1/geocode`, `/v1/reverse`, `/v1/place/{id}`, as the
  concept memo lists them.
- `/v1/jp-reverse` naming a Hamamatsu area by its ward since 2024, and an
  area the registry names differently by the 町字 whose point it holds.
- Recipes for the Japan files in `sources/`, as the place names have; they
  are built in the mokuji repository today ([Japan](#japan)).
- A daily demand digest kept beyond Analytics Engine's three months.
- Measuring the API again with mokuji 6dfeed4.
