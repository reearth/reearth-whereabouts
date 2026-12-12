# API

Every endpoint of Re:Earth Whereabouts, what it takes and how it answers, and how
results are ranked. The overview and the three ways to use the data are in
the [README](../README.md); how the Worker reads the files is in
[internals.md](internals.md).

The OpenAPI definition is at <https://whereabouts.reearth.land/openapi.json>
([`docs/openapi.json`](openapi.json), copied there by
`scripts/build-site.py`): every endpoint below, its parameters and the
shape of its answers. `test/api.test.ts` checks that it lists every public
route and parameter of `test/operations.snapshot.tsv` and that the Worker's
answers are as it describes them, so a change to either is a change to it.

Operated by [Eukarya Inc.](https://eukarya.io/) as part of the
[Re:Earth](https://reearth.io/) ecosystem. This is a best-effort community
service: no SLA, no uptime guarantee, no support commitment. The endpoints
and the data may change or stop without notice; use it at your own risk,
and for production, keep a copy of your own ([Keeping a copy](#keeping-a-copy)).

## `GET /`

The landing page, in English; `/ja/` is the same page in Japanese, and `/`
sends a browser that prefers Japanese there. It is static (`site/`, built
into `dist-site/` by `scripts/build-site.py` and served as the Worker's
assets), and searches with this API. Its rules are in `site/DESIGN.md`.

## `GET /v1/autocomplete?q=&countries=&prefer=&limit=&lang=&types=&near=`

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
| `file` | Optional, for measurement. Reads one mokuji file by its R2 key instead of the manifest; a key `/files` does not serve answers 404 |

```json
{
  "q": "東京タ",
  "normalized": "東京タ",
  "results": [
    { "source": "geonames:8030107", "name": "東京タワー", "name_default": "Tokyo Tower",
      "name_lang": "ja", "lat": 35.65861, "lon": 139.74541, "wikidata": "Q183536",
      "population": 0, "match": "prefix", "segment": "2026-10-01/AS.mokuji" }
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
([docs/datasets.md](datasets.md#labels)); with v0 and v1 files, `name`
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
  under `places_codes` ([docs/datasets.md](datasets.md#code-files)),
  within `countries` if given. It goes directly below the first result, or
  first when it ranks above that result or there is none: `hnd` is Tokyo
  International Airport first; `mos` is Moses Point Airport second, below
  Moscow (in v1, below Sultan Ahmed Mosque). Three letters are an airport's code more often than not, and
  putting every such airport first changed the top result of 467 of the 500
  three-letter queries in the latency set.

A place is listed once.

## Ranking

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

From v2 ([docs/datasets.md](datasets.md#ranking)) the rank is the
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

## Preferring countries

`prefer=JP` ranks places in Japan higher without leaving anything out: a
place there counts as three times its rank (`PREFER_BOOST` in
`packages/whereabouts/src/complete.ts`), and the place that would come first without the
preference stays among the first three (`PREFER_KEEP`). Exact matches and
the airport a code names keep their rules, compared on the boosted rank.
`パリ` preferring Japan is still Paris; `to` is Tokyo, its airport, then
Tashkent; `par` preferring the US is Paris, France, then Paradise and Park
Ridge.

A preferred country's places may be none of the first the planet or the
shards give, so each preferred country is also looked up in its country file
(`countries/JP.mokuji`, listed under `places_countries`;
[docs/datasets.md](datasets.md#country-files)), at once with the main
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

## Queries about no place

Without `countries=`, every shard used to be asked, and each costs its own
dictionary block for the exact lookup and the prefix, and postings and
payload wherever the prefix matches. From v2 the build also publishes a
planet (`planet.mokuji`, listed in the manifest under `places_planet`;
[docs/datasets.md](datasets.md#the-planet)): every shard's documents in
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

`wikidata` is the place's Wikidata item id (`Q183536`), from GeoNames' own
link to Wikidata, for a client that fetches a photo or a description from
Wikidata or Wikipedia. A place GeoNames does not link has no `wikidata` key,
and neither does any place in files from before v4.

`Server-Timing` reports whether the answer came from the answer cache
(`answer`, `hit` or `miss`), chunk cache hits and misses, reads, R2 GETs of chunks (`r2`, a run of
missing chunks being one) and their time, R2 metadata calls (heads and manifest reads) and their time, the time
spent opening the dataset in this request (`open`, 0 when the isolate had it
open), and total time.

Answers are kept whole in the edge cache ([How it reads](internals.md#how-it-reads)), and
sent with `Cache-Control: public, max-age=300`, with `Vary: Accept-Language`
when `lang=` is absent, so a browser asks again for a prefix it typed five
minutes ago at the earliest. Five minutes is also how long a browser can keep
an answer from the previous dataset after a new one is served. A request with
`Cache-Control: no-cache` (a hard reload, or DevTools with the cache off)
passes the answer cache and reads; `file=` answers are never kept.

## POIs

`types=poi` completes points of interest (shops, restaurants, stations,
landmarks) instead of place names: for now the 2.6 million places of
[Overture Maps Places](../sources/overture-places/README.md) in Japan, and
from pois-v6 Japan's 9,043 railway stations from
[国土数値情報](../sources/jp-ksj-n02/README.md) (鉄道データ, ranked by its
駅別乗降客数データ) in place of Overture's records of them, and its 56,807
schools and 79,532 municipal offices and halls
([学校データ, 市町村役場等及び公的集会施設データ](../sources/jp-ksj-facilities/README.md))
in place of Overture's records of the same name nearby, and 130,295
restaurants from 厚生労働省's food business permits
([食品衛生申請等システム](../sources/jp-mhlw-food/README.md)) that no other source
has, from a collection of their own (`JP_POIS_MANIFEST`; built by `pipeline/pois.py`,
[docs/datasets.md](datasets.md#poi-indexes)). They are kept out of
place-name completion, which stays the default, so that `セブン` or `渋` do not
fill with convenience stores unless POIs are asked for. A POI is found from
the start of its name, and from where a word of it may start, after a space
or where the script changes (`たらこスパ` finds 東京たらこスパゲティ 渋谷店),
below the names that start with what was typed
([Names from the middle](datasets.md#names-from-the-middle)).

POIs are rebuilt weekly from their sources, and their ranking changes with
them. The data has known faults: Overture's records include places that
have closed and copies filed far from the place (the table below, and the
[caveats](../sources/overture-places/README.md#caveats)).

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
- From pois-v7 a POI built from a GeoNames record has `wikidata`, as a
  place does, when GeoNames links it. Other POIs have no `wikidata`.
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
([Stations](datasets.md#stations)).

The landmark and facility bonus goes only where the category can be
believed (from pois-v2): Meta's and Foursquare's categories earn it, but a
record from Microsoft, AllThePlaces or another dataset earns it only when its
name agrees (`金沢21世紀美術館` is a museum, `タカラスタンダード 福井ショールーム`
is not an exhibition venue), and no record named as a shop does (a branch,
`…店`, outside stores and malls, or a name with a word for food and drink
outside museums: `ラーメン大学城北キャンパス`). What was measured to choose this
is in [docs/datasets.md](datasets.md#category-trust).

From pois-v3, a chain's branch filed as a mall or department store earns no
landmark bonus (`ユニクロ 原宿`, `イオン江別店`; `イオンモール常滑` keeps it),
chains being told by the records' brand field
([Chains](datasets.md#chains)), and a landmark's misplaced copy, a
record named after it far from where GeoNames has a feature of that name,
is ranked as low as a parking lot (`仙台駅` in さいたま市, `羽田空港` in 川越市;
[Misplaced copies](datasets.md#misplaced-copies)).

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
[sources/overture-places/README.md](../sources/overture-places/README.md#caveats).

### Near a point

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
  [docs/datasets.md](datasets.md#the-near-index)), whose terms are names
  keyed by geohash cell, `xn76f:セブン-イレブン 渋谷中央街店`. The Worker
  completes `<cell>:<what was typed>` in the point's cell and the three
  beside the quarter of it the point is in, at 5 characters (cells of 4.9 by
  4.0 km in Tokyo) and at 6 (0.6 by 1.0 km): 8 prefix lookups, each for its
  first 10 POIs, all at once. That reaches at least 2 km in every direction
  at the coarse level and 300 m at the fine one, which has the nearest
  branches of a chain whose coarse cell has hundreds.
- Every candidate scores its rank times `1 / (1 + d / 1 km)`, and never less
  than `0.1 / (1 + d / 1,000 km)` (`nearWeight` in `packages/whereabouts/src/complete.ts`): a chain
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
[sources/overture-places/NOTICE-foursquare.txt](../sources/overture-places/NOTICE-foursquare.txt):
"© 2026 Foursquare Labs, Inc. All rights reserved. The Foursquare OS Places
dataset (the “Data”) is licensed under the Apache License, Version 2.0…".

## `GET /v1/places/near?lat=&lon=&limit=&lang=`

The populated places nearest a point, anywhere: GeoNames' cities, towns,
villages and neighbourhoods (feature class P, less the abandoned,
historical and destroyed), 5,170,267 of them. What a map names as the place
at its centre, or at a point a user picked, without sending the point to
another geocoder. In Japan, [`/v1/jp-reverse`](#get-v1jp-reverselatlongeometry)
names the 町丁目 the point is in.

| Parameter | |
|---|---|
| `lat`, `lon` | Required. The point, in decimal degrees |
| `limit` | Optional. 1 to 50, default 10 |
| `lang` | Optional. The language to show names in, as for `/v1/places` |

```json
{
  "lat": 25.7907,
  "lon": -80.13,
  "results": [
    { "source": "geonames:4164143", "name": "Miami Beach", "name_default": "Miami Beach", "name_lang": null,
      "lat": 25.79065, "lon": -80.13005, "distance_m": 7, "population": 92312, "country": "US" },
    { "source": "geonames:4164138", "wikidata": "Q8652", "name": "Miami", "name_default": "Miami", "name_lang": null,
      "lat": 25.77427, "lon": -80.19366, "distance_m": 6631, "population": 487014, "country": "US" }
  ],
  "lang": null,
  "attribution": ["GeoNames (geonames.org), CC BY 4.0"],
  "license": ["CC-BY-4.0"],
  "dataset": { "name": "places/manifest.json", "version": "8" },
  "cost": { "range_reads": 13 }
}
```

A place's score is its [rank](#ranking) times 1 / (1 + d / 100 m), d its
distance from the point: at 100 m it keeps half its rank, at 1 km an
eleventh. So a town a little farther outranks a hamlet a little nearer, and
the city a point is in comes before a larger one a few kilometres off.

Where it looks: the point's geohash cell of 5 characters (4.9 by 4.9 km at
the equator) and of 4 (39 by 20 km), and the three cells beside each on the
point's side, each for its ten best-ranked places, from the places near file
([datasets.md](datasets.md#the-places-near-file)). The cells reach at least
9.7 km in every direction between 60° S and 60° N; a place in them below its
cell's first ten is not looked at, so what is ranked is what was found, not
every place around. Nothing farther than 20 km is answered: a point at sea
or in a desert answers `"results": []`.

Chosen over two test sets (`scripts/nearby-points.py`), a point in each
city with the city expected first: 500 m from every city of 100,000 people
or more (5,793), and 3 km from every one of 500,000 or more (1,163). From
the file on disk (`scripts/measure-nearby.ts`):

| Half its rank at | 500 m from a city, first | 3 km from a city, first |
|---|---|---|
| 50 m | 99.1% | 93.3% |
| 100 m (served) | 99.0% | 93.5% |
| 250 m | 98.7% | 93.5% |
| 500 m | 98.3% | 93.0% |
| 1 km | 96.9% | 92.7% |
| 2 km | 93.2% | 92.2% |

Below 100 m, fewer cities came first 3 km from their centre (92.9% at
25 m). Every city was among the first three in 98.8% or more of the points. Most of
the rest are a district of a larger city, with the city first (Xuhui,
Shanghai); a few are another city across a border (Brazzaville, with
Kinshasa 5.8 km away). A point takes 12.5 range reads at the mean, eight
cells and their places' payloads; looking in all nine cells around the
point at 4 characters reached twice as far and put the same places first,
for 60% more.

## `GET /v1/jp-postal?q=&limit=`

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
`LicenseRef-JP-JapanPost-ZipCode` ([sources/jp-postal](../sources/jp-postal/README.md));
the credit is given anyway.

## `GET /v1/jp-address?q=&limit=&order=`

Japan's addresses to the town (町字) or the municipality, with a
representative point, from the Address Base Registry's 725,970 towns and
1,842 municipalities, and the census small areas each is drawn as.

| Parameter | |
|---|---|
| `q` | Required. At most 100 characters. An address, best written prefecture first |
| `limit` | Optional. 1 to 50, default 10 |
| `order` | Optional. `address`, the default: what `q` begins in dictionary order. `households`: most households first ([The census areas](#the-census-areas)) |

`q` is sent URL-encoded: Cloudflare answers a URL with raw Japanese in it
with an empty 400 before the Worker sees it, and curl sends it as typed
unless told to encode it.

```sh
curl -G https://whereabouts.reearth.land/v1/jp-address \
  --data-urlencode "q=東京都千代田区丸の内1-9-1"
```

```json
{
  "q": "東京都千代田区丸の内1-9-1",
  "normalized": "東京都千代田区丸の内1-9-1",
  "results": [
    { "address": "東京都千代田区丸の内1丁目", "lat": 35.68156, "lon": 139.767201,
      "position_from": "self", "level": "town", "municipality_code": "13101",
      "area_codes": ["13101001001"], "bbox": [139.76025, 35.67722, 139.77065, 35.68572],
      "population": 10, "households": 10, "match": "within" }
  ],
  "attribution": ["「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Whereaboutsが作成, 公共データ利用規約（第1.0版）; 「令和2年国勢調査 小地域（町丁・字等）境界データ」（政府統計の総合窓口(e-Stat)、https://www.e-stat.go.jp/）を加工してRe:Earth Whereaboutsが作成, 政府標準利用規約（第2.0版）"],
  "license": ["LicenseRef-JP-PDL-1.0 AND LicenseRef-JP-GSToU-2.0"],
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

### The census areas

Each result also says what it is on the census's map
([`sources/jp-estat-boundaries`](../sources/jp-estat-boundaries/README.md)),
so a list of results can show which have a polygon before any is asked
for:

- `level` is `town`, or `municipality` for a municipality's own record.
- `municipality_code` is the municipality the address is in, or is, as
  the registry numbers it today: five digits, the census's PREF and CITY
  (Hamamatsu's wards are 22138 to 22140, as since 2024).
- `area_codes` are the census small areas (`KEY_CODE`) the town is drawn
  as, which [`/v1/jp-reverse?area_code=`](#by-address-or-code) and
  `?address=` answer with their polygons. A town is one area or a few (8
  or fewer for 99% of them); a town `link.py` linked by its 大字 has the
  大字's areas, which are larger than it is. It is empty for a municipality,
  whose polygon is asked for by its code, and for the 74,976 towns of
  725,902 no area was linked to, 59,649 of them 小字, which the census does
  not draw as areas of their own.
- `bbox` is the extent of those areas, `[west, south, east, north]`, or the
  municipality's: enough to move a map to an address without its polygon.
  `null` with no area.
- `population` and `households` are the 2020 census's over those areas,
  each counted whole: a 大字 linked to its 小字's areas counts all of them,
  and so does each 小字 linked to one it shares. They rank towns against
  each other, and are not a town's own count. `null` with no area.

With `order=households`, every address `q` begins is read, up to 20,000,
and the `limit` with the most households are given, ties in dictionary
order: the towns of a municipality, largest first. The municipality's own
record has the most and comes first (`level` tells it apart). `東京都渋谷区`
is 2 range reads, as in dictionary order; `福井県福井市`, whose 15,400
towns are most of them 小字, 17 range reads and 63 KB. A fuzzy result's
areas are read from the exact file, one range read more.

The payload is `lon,lat|level|municipality_code|area_codes|bbox|population,households`
(`town-payload` in the file's metadata), written by
`sources/jp-estat-boundaries/towns.py` from the links `link.py` makes,
which `pipeline/jp.py address` makes again from every registry it builds
from. A build before it has the point alone (`lon,lat`, as `ints:6`), and
its results have none of these fields; `@reearth/whereabouts` reads both.

## `GET /v1/jp-reverse?lat=&lon=&geometry=`

The 町丁目 a point is in, from the census's small-area boundaries
(令和2年国勢調査 小地域境界): 231,668 polygons, all 47 prefectures. Asked
by an address or a code instead, the polygons of a town, a census area, a
municipality or a prefecture ([By address or code](#by-address-or-code)).

| Parameter | |
|---|---|
| `lat`, `lon` | Required. The point, in decimal degrees |
| `geometry` | Optional. `1` (or `rings`) adds each result's polygon as `rings`; `geojson` adds it as `geometry`, a GeoJSON Polygon or MultiPolygon |

```json
{
  "lat": 35.658581,
  "lon": 139.745433,
  "cell": "xn76ggr",
  "results": [
    { "address": "東京都港区芝公園4丁目", "address_from": "registry", "prefecture": "東京都",
      "municipality": "港区", "area": "芝公園4丁目", "municipality_code": "13103",
      "area_code": "13103009004", "population": 98, "households": 81,
      "bbox": [139.74332, 35.65301, 139.75036, 35.65982] }
  ],
  "candidates": 3,
  "attribution": ["「令和2年国勢調査 小地域（町丁・字等）境界データ」（政府統計の総合窓口(e-Stat)、https://www.e-stat.go.jp/）を加工してRe:Earth Whereaboutsが作成, 政府標準利用規約（第2.0版）; 「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Whereaboutsが作成, 公共データ利用規約（第1.0版）"],
  "license": ["LicenseRef-JP-GSToU-2.0 AND LicenseRef-JP-PDL-1.0"],
  "dataset": { "name": "jp-reverse/manifest.json", "version": "2" },
  "cost": { "range_reads": 4 }
}
```

`address` is written as [`/v1/jp-address`](#get-v1jp-addressqlimitorder) writes
one, so that the one's answer is the other's key:

- `address_from` is `registry` when the census area's name matched exactly
  one 町字 of the Address Base Registry (`sources/jp-estat-boundaries/link.py`, "the
  name"): `address` is that 町字's address, as the registry writes it. This
  is 171,740 of the census's 220,625 areas, 78%.
- Otherwise it is `census`: the census's 町丁目 name after the registry's
  name for the municipality, 郡 included (`北海道松前郡松前町`, where the
  census writes `松前町`). That is where the two disagree on what an area is
  called (`愛知県豊田市小原大倉町`).
- Hamamatsu's seven wards of 2020, which the registry replaced with three on
  2024-01-01, are named as they are now: an area is matched to the 町字 of
  the ward that took it (`静岡県浜松市中央区元城町`, which the census
  calls 中区元城町), and its municipality is that ward (`link.py`, from
  `sources/jp-estat-boundaries/successors.json`). 515 of their 722 areas are matched by name, the others
  named by the census after their ward of today.
- Either way it is normalized by `ja-address`, chome in Arabic numerals
  (`芝公園4丁目`, not the census's `芝公園四丁目`).

Over 2,993 areas sampled, `address` was a key of `/v1/jp-address` for 82.7%
of them, against 71.9% for the census's own names.

`prefecture`, `municipality` and `area` are its parts, the municipality as
the registry writes it. `municipality_code` is the municipality as the
registry numbers it today, the first five digits of its `lg_code`: the
census's PREF and CITY but for Hamamatsu, whose areas are in 22138
(中央区), 22139 (浜名区) or 22140 (天竜区), not the census's 22131 to 22137.
`area_code` is the census's `KEY_CODE` for the small area, whose first five
digits are always the census's. `population` and `households` are the
census's for the area, over all its parts. `bbox` is the extent of its
polygon, `[west, south, east, north]`. `results` is empty when no 町丁目
holds the point: at sea, in the 351 lakes and bays the census draws apart,
or outside Japan.

The file is built by `pipeline/jp.py reverse` (read by `packages/whereabouts/src/jp.ts`): each polygon is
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
町丁目 of one ring and may not be for one of several. `geometry=geojson`
gives the polygon told apart instead (`reverse` and `reverseArea` in `@reearth/whereabouts`, with `geometry: "geojson"`): a
ring inside an even number of others is an outline, one inside an odd
number a hole of the smallest that holds it, as even-odd means for rings
that do not cross; each outline with its holes is a polygon, outlines
counterclockwise and holes clockwise (RFC 7946), and a Polygon when there
is one outline, a MultiPolygon when there are more.

### By address or code

`?address=` or `?area_code=`, in place of `lat` and `lon`, answers with the
polygons they name, for a town found by `/v1/jp-address` to be shown, or a
municipality or prefecture:

| Parameter | |
|---|---|
| `address` | An address, as `/v1/jp-address` writes one (`東京都渋谷区宇田川町`) or with more after it. At most 100 characters |
| `area_code` | A census `KEY_CODE` (9 digits, or 11 with a chome; an 11-digit code ending `00` is read as the 9 before it too), a municipality's code (5 digits) or a prefecture's (2); or up to 200 of them, comma-separated, as a town's `area_codes` list them |
| `geometry` | Optional, as above |
| `limit` | Optional. 1 to 200, default 50: the most results given |

```sh
curl -G https://whereabouts.reearth.land/v1/jp-reverse --data-urlencode "address=東京都渋谷区宇田川町" -d geometry=geojson
```

```json
{
  "address": "東京都渋谷区宇田川町",
  "normalized": "東京都渋谷区宇田川町",
  "by": "address",
  "match": "exact",
  "matched": 1,
  "results": [
    { "address": "東京都渋谷区宇田川町", "address_from": "registry", "prefecture": "東京都",
      "municipality": "渋谷区", "area": "宇田川町", "municipality_code": "13113",
      "area_code": "131130180", "population": 813, "households": 590, "level": "area",
      "bbox": [139.69462, 35.65958, 139.70079, 35.66473],
      "geometry": { "type": "Polygon", "coordinates": [[[139.70068, 35.65987], …]] } }
  ],
  …
}
```

An address is normalized by `ja-address`, as `/v1/jp-address` normalizes
`q`, and looked up exactly, first as a municipality or prefecture
(`東京都渋谷区`, `東京都`), then as a town: the census areas `link.py` linked
it to. An address with more after its key (`東京都渋谷区宇田川町21-1`) is
the longest one it begins with, `match: "within"`, read as `/v1/jp-address`
reads `q`, with the first number of a hyphenated block address as its chome
too (`丸の内1-9-1` finds 丸の内1丁目, not 千代田区); one that begins none
answers no results, with `match: null`.

The addresses `chome.mokuji` is keyed by are the registry's as it was when
`jp-reverse` was built, by hand, while `/v1/jp-address` links its towns
again with every registry it is rebuilt from. A town added or renamed since is in
`/v1/jp-address` with its `area_codes` and not here by its address, which
then falls back to a shorter one. The `KEY_CODE` is the census's and does
not change between builds: to show a town found by `/v1/jp-address`, ask
for its `area_codes`, all of them in one request. `matched` is how many areas there were, of which `limit` are
given.

A result is a census area (`level: "area"`, the fields of a point's
results), all its parts as one polygon, or a municipality or prefecture
(`level: "municipality"` or `"prefecture"`) with `address`, `prefecture`,
`municipality` (empty for a prefecture), `municipality_code` (two digits for
a prefecture), `population` and `households`. Each has its `bbox`, and its
polygon as `geometry` asks.

The municipalities and prefectures are a second file, `municipality.mokuji`
(the manifest's `jp_reverse_municipalities`, `role: "municipalities"` in
[`/v1/datasets`](#get-v1datasets)): each the union of its census areas,
Hamamatsu's by the wards they are in today, a designated city (札幌市) the
union of its wards, a prefecture of its municipalities, simplified to 2 m
(20 m for a prefecture) by `sources/jp-estat-boundaries/municipalities.py`.
1,959 documents, 10.2 MB; a municipality's polygon is 9 KB at the median
and the largest, 長崎県's, 316 KB of payload. The census's lakes and bays are
not in any area, so they are holes. The areas are keyed in `chome.mokuji`
by their `KEY_CODE` and by the registry's addresses linked to them, beside
their cells. Once the files are open, a town is 3 range reads, a
municipality 3, an area by its code 3, and an address typed past its key
more (6 for `静岡県浜松市中央区元城町100-1`).

## `GET /v1/jp-route?mode=&points=&avoid=&detail=`

A drive or a walk in Japan through two points or more: the quickest drive
by the roads' speeds, or the shortest walk, up to 100 km in a straight line
between two points. It reads the routing files
(docs/operations.md, "Routing files"): drives from Overture's roads, with
OSM's junction names; walks from OSM's footways, paths and streets. The
search is `@reearth/whereabouts/route`'s, which a page or an app can run
itself over the same files ([its README](../packages/whereabouts/README.md#routes)).
It runs in a Worker of its own (operations.md, "Deploying"), which lets an
isolate search one drive, one walk with a leg over 20 km, or up to three
other walks at a time: a request that finds no room within 5 seconds is
answered 503 with `Retry-After: 1`.
The routing files are not a collection; `/v1/datasets` lists them after the
collections, as `jp-drive` and `jp-walk` (`endpoint: "/v1/jp-route"`).

| Parameter | |
|---|---|
| `mode` | Required. `drive` or `walk` |
| `points` | Required. 2 to 5 points, `lon,lat` in decimal degrees (GeoJSON's order, not `near=`'s), separated by `;`: the start, the points on the way, the end |
| `avoid` | Optional, drives only: `motorways,motorroads,tolls` (in any order), the page's 高速・有料道路をなるべく使わない. It keeps off motorways and their links, and off 自動車専用道路 and toll roads of other classes (OSM's `motorroad=yes`, `toll=yes`) where it can, as a car navigation's 一般道優先 does: the search weighs them at 5 times their time, so a drive takes one only where the ordinary roads would take far longer, or where it is the only way, as 関門トンネル is between 本州 and 九州. `seconds` stays the time driven. The three are named apart so that each may be a switch of its own later; for now only the three together are taken, and any other list (`motorways` alone too) is refused with 400 |
| `detail` | Optional. `1` (the default) gives the line along the roads, their names and numbers, the named junctions, and instructions that name them; `0` reads none of that: the line is the graph's vertices joined straight, nameless |

```sh
curl "https://whereabouts.reearth.land/v1/jp-route?mode=drive&points=139.7671,35.6812;139.6223,35.4658"
```

```json
{
  "found": true,
  "mode": "drive",
  "seconds": 2046,
  "metres": 33944,
  "geometry": [[139.765516, 35.680907], [139.765481, 35.680826], …],
  "legs": [{ "from": [139.7671, 35.6812], "to": [139.6223, 35.4658], "seconds": 2046, "metres": 33944,
             "line": [0, 825], "snapped": [146.7, 106.0] }],
  "steps": [{ "line": [0, 9], "metres": 51.4, "name": null, "routes": [] }, …],
  "roads": [{ "name": "鍛冶橋通り", "routes": [], "metres": 456.1, "line": [30, 48] },
            { "name": "中央通り", "routes": [{ "name": "国道15号", "network": "JP:national", "ref": "15" }, …],
              "metres": 187.1, "line": [48, 57] }, …],
  "junctions": [{ "name": "東京駅南口", "kind": "junction", "at": 15 }, …],
  "instructions": [
    { "type": "depart", "at": 0, "point": [139.765516, 35.680907], "name": null, "routes": [], "junction": null, "metres": 51 },
    { "type": "turn", "direction": "left", "angle": -72, "at": 15, "point": [139.765075, 35.680356],
      "name": "丸の内室町線", "routes": [], "junction": "東京駅南口", "metres": 330 }, …],
  "detail": true,
  "attribution": "© OpenStreetMap contributors. Available under the Open Database License. Data from TomTom. Overture Maps Foundation, overturemaps.org. Junction names © OpenStreetMap contributors, ODbL.",
  "license": "ODbL-1.0",
  "dataset": { "name": "routing/jp-drive-latest.json", "version": "2026-12-07" },
  "cost": { "range_reads": 99, "bytes": 3210000, "rounds": 6 }
}
```

The answer is the package's `Route` ([What a route gives](../packages/whereabouts/README.md#what-a-route-gives)),
with `dataset` and `cost` as every answer here has them in place of its
`stats`:

- `geometry` is the line, `[lon, lat]` a point: a GeoJSON LineString's
  `coordinates` as it is. `line` (of a leg, a step or a road) and `at` (of
  a junction or an instruction) are indices into it.
- `seconds` is a drive's time by the file's speeds, with no traffic,
  lights, tolls or time of day (off motorways too: a toll road is weighed
  in the search, not in the time), and a walk's at 80 m a minute (4.8
  km/h), the pace of 徒歩○分 in Japan's property listings, with no stops.
- `legs` has one for each two points in a row, `snapped` the metres from
  each to the vertex it was snapped to. A car may turn round at a point on
  the way.
- `steps` is each edge taken, `roads` the steps run together while the name
  and route numbers stay the same; a road's `routes` are its numbers (国道
  is network `JP:national`, a 都道府県道 `JP:prefectural:<code>`).
- `instructions` are `depart`, `turn`, `keep`, `continue`, `waypoint` and
  `arrive`, with a `direction` and `angle` for a turn, the road taken from
  there and the junction there (the package's README, "Turn-by-turn
  instructions"). Walks get directions and distances, since most paths have
  no name.
- `dataset` is the manifest the files were found by and the date of their
  upload; `cost.range_reads` the reads the Worker made through its chunk
  cache, `cost.bytes` their bytes, `cost.rounds` the rounds of reads one
  after another. Neither counts what opening the files read, which an
  isolate does once. An answer from the answer cache (below) read nothing:
  its `cost` is all 0, and `searched_cost` is the `cost` of the search
  that made it.

No route is still an answer, 200, with `found: false`, `reason`, the
package's `message`, and `leg`, the leg (from `points[leg]` to
`points[leg + 1]`) without one:

| `reason` | |
|---|---|
| `too-far` | A walk's two points are over 100 km apart in a straight line: walks that long are not offered, and the search read nothing |
| `no-road-near` | No road a car may start at (or path, for a walk) near a point, as at sea or on an island the network does not reach |
| `not-connected` | The roads do not join the points, as 広島駅 to 高知駅 off motorways, where every road bridge to 四国 is one |
| `gave-up` | The search read as many cells as it may (3,000 for a drive; 400 for a walk, 1,200 for one with a leg over 20 km), or found no walk near a drive between the points (a leg over 20 km, below) |

```json
{ "found": false, "mode": "walk", "reason": "too-far", "message": "too far: over 100 km in a straight line", "leg": 0,
  "attribution": "© OpenStreetMap contributors", "license": "ODbL-1.0",
  "dataset": { "name": "routing/jp-walk-latest.json", "version": "2026-12-07" }, "cost": { "range_reads": 0, "bytes": 0, "rounds": 0 } }
```

A request that is not a route (no `mode`, fewer than 2 points or more than
5, a point that is not `lon,lat`, `avoid` on a walk or other than the three
together) is refused with 400 and `{ "error": "…" }`; a mode whose files are not uploaded answers 503.
Answers may be kept for 5 minutes (`Cache-Control: public, max-age=300`).

A route found or not is kept whole in the edge cache for a day, under the
manifest of the mode's files by key and ETag (a walk with a leg over 20 km
also the drive files' ETag) and the route asked for (the
mode, the points as numbers, `avoid` and `detail`), and the same GET asked
again is answered from there without a search: new files are a new
manifest ETag, and so a new key (an answer is kept only if it was searched
over the files that ETag names). A request with `Cache-Control: no-cache`
or `no-store` is searched, and its answer kept; a HEAD is searched.
`Server-Timing` on an answer from there is `answer;desc="hit"` and the
Worker's own timings; on a search, the route Worker's timings (as
`/v1/autocomplete`'s), then `answer;desc="miss"`, then `forward`, the time
the Worker waited for the route Worker's answer. Before its `total`, the
route Worker gives each phase of a search: its own (`request`, `manifest`,
`admit`, `prepare` for the files opened and a hierarchy's core read,
`route` for the search, `body`, `stringify`), and the search's within
`route` (`route_ends`, the cells around the points; `route_corridor`, a
long walk's drive and its corridor's cells looked up (below);
`route_search`, a hierarchy's shortcuts unpacked too; `route_detail`, the line file;
`route_join` with `route_instructions`; and within those `route_io` and
`route_parse`, the waits for the cells' reads and the reading of their
JSON, of a drive's file; a walk's cells are read by mokuji/routing, which
these do not time), each summed over the legs searched at once, so that `route_io` may
be more than the phase it is in. In a Worker the clock moves only with
I/O: a phase is the time to the last I/O within it, a phase of CPU alone
reads 0, and CPU after the last I/O of the request is in no phase and not
in `total`, but is in `forward` less `total`, with the hop between the two
Workers.

### Credit

A route is a Produced Work of the routing files, which are under the
[Open Database License](https://opendatacommons.org/licenses/odbl/1-0/)
(ODbL 4.3). Wherever a route is shown or passed on, show its `attribution`
as it is, near the map or the directions, where its users see it without a
click, with a link to <https://www.openstreetmap.org/copyright> where it
can be a link. Every answer has it, a route found or not:

- drives: "© OpenStreetMap contributors. Available under the Open Database
  License. Data from TomTom. Overture Maps Foundation, overturemaps.org.
  Junction names © OpenStreetMap contributors, ODbL.";
- walks: "© OpenStreetMap contributors".

The files themselves are published under the same license, with the
scripts that build them, which is what ODbL asks of a database a Produced
Work is made from in public.

### What a route costs

Each request searches with readers of its own over files the route
Worker's isolate keeps open, and everything a search reads is freed when it
ends. Measured over a
build of 関東 (drive.mokuji 81 MB, its hierarchies over levels 0 and 1)
and of the 23 wards (walk.mokuji 14 MB), in Node, which runs the same V8
(the memory is its heap and the typed arrays' buffers, which the cells
are kept in):

| Route | Rounds | Read | 64 KiB chunks | CPU | Memory while searching |
|---|---|---|---|---|---|
| 渋谷駅 → 六本木駅, drive, 3 km | 4 | 4.5 MB | 101 | 0.3 to 0.6 s | 15 to 22 MB |
| 東京駅 → 横浜駅, drive, 34 km | 6 | 5.8 to 7.0 MB | 129 | 0.5 to 1.1 s | 26 to 27 MB |
| 東京駅 → 宇都宮駅, drive, 132 km | 7 | 5.5 to 5.9 MB | 146 | 0.6 to 1.3 s | 25 to 27 MB |
| 日光駅 → 館山駅, drive, 260 km | 7 | 2.7 to 3.7 MB | 100 | 0.4 to 0.6 s | 14 to 17 MB |
| 日光 → 宇都宮 → 東京 → 館山, 3 legs | 20 | 9 to 15 MB | 148 to 176 | 1.1 to 1.4 s | 29 to 34 MB |
| 高崎 → 宇都宮 → 水戸 → 東京 → 小田原, 4 legs | 28 | 20.6 MB | not measured | 1.9 s | 39 MB |
| 新宿駅 → 渋谷駅, walk, 4 km | 5 | 0.7 MB | 15 | 30 to 40 ms | about 1.5 MB |
| 池袋駅 → 品川駅, walk, 13 km | 29 | 1.6 MB | 37 | 0.17 to 0.18 s | 5 to 6 MB |

A walk's rounds grow with the area its search explores: over Japan's walk
file, 東京駅 → 橋本駅 (40 km in a straight line, 45 km on foot) takes 340.
So a leg over 20 km is searched along a drive: a drive off motorways
between its points is found first (the drive file and its off-motorway
hierarchy, without the line file), the walk file's cells within 2 km of the
drive's line are read in one round, and the walk is searched within them.
It is the shortest walk near that drive, which may be longer than the
shortest of all; the drive may follow a toll road or 自動車専用道路 where
it saves much (as `avoid` drives do), which a walk does not take, and the
walk keeps to the streets beside it. Not found there, the walk is searched within 4 km, then,
for a leg up to 40 km, as other walks are; a walk reads at most 1,200
cells in all, and its legs along a drive are searched one at a time. Over
Japan's files, in Node, from 東京駅:

| To | In a straight line | On foot | Rounds | Cells | CPU | Memory, most |
|---|---|---|---|---|---|---|
| 横浜駅 | 27 km | 29.3 km (the same) | 11 (93 before) | 284 | 0.46 s | 93 MB |
| 八王子駅 | 39 km | 42.3 km (+0.7%) | 11 (206) | 394 | 0.61 s | 84 MB |
| 橋本駅 | 40 km | 47.4 km (+6%) | 11 (340) | 445 | 0.61 s | 102 MB |
| 木更津駅 | 36 km | 72.3 km (+0.6%) | 11 (gave up) | 596 | 0.65 s | 110 MB |
| 小田原駅 | 73 km | 80.6 km (+0.3%) | 12 | 676 | 0.69 s | 112 MB |
| 宇都宮駅 | 98 km | 104.8 km (+0.5%) | 10 | 707 | 0.72 s | 107 MB |

The percentages are against the search without a corridor, with no limit
of cells. Memory is heap and buffers before the collector runs: with the
heap held to 48 MB, 小田原駅 and 宇都宮駅 peaked at 74 MB. The drive's
hierarchy core (12 MB) is kept as a drive's is. 40 random walks of 20 to
100 km over 関東 and around were all found within 2 km. In `wrangler dev`
over the same files the walks above took 0.27 to 0.56 s. An isolate runs
one walk with a leg over 20 km at a time.

Each chunk is a lookup in the data center's cache; the ones not there are
read from R2 in runs, a GET each, and cached for every later request
(internals.md). The same drive again, or a nearby one, makes no R2 read; a
new isolate opens the drive files from the cache, 20 chunks.

Over Japan's files (drive.mokuji 301 MB, drive-ch2.mokuji 187 MB),
東京駅 → 横浜駅 with nothing cached, in a new isolate, misses 223 chunks:
70 opening the files (drive.mokuji's resident set, 3.3 MB, is 50), 47 the
hierarchy's core, 87 the cells the search reaches, 11 unpacking the path
and 8 its line. They were 223 R2 GETs, six at a time, and the drive took
9.6 s in production on 2026-12-03; they are 27. In Node, over the same
files, with each R2 GET made to take 200 ms and six at once, which gives
the 9.3 s it took before, it takes 2.6 s; 東京駅 → 大阪駅 13.4 s before and
4.3 s now. The route Worker keeps the core of the hierarchy it last
searched, read and parsed (15 MB for drive-ch2, 13 MB for drive-ch2-local,
in Node), so that a later drive in the isolate neither reads it nor parses
its 9.5 MB of JSON: the same drive again there took 0.58 s before and
0.45 s now, most of it the search's CPU. Answers are the same, rounds
included. Every number is within the Workers Paid limits (30 s of CPU, 1,000
Cache API calls and 10,000 subrequests a request). A drive across Tokyo
holds a quarter of an isolate's 128 MB while it searches, and more for a
moment as it parses what it read: routes run in a Worker of their own, one
drive at a time in an isolate, beside one hierarchy's core at most.

Long drives over Japan's files, with every chunk cached, took seconds in
production on 2026-12-03 where the same drive took about a second in
Node: 房総半島 (139.8811,35.1709) → 岐阜 (136.7567,35.4097), 439 km, 4.8 to 9.4
s. Its search finds its ends not connected within 3 km and runs again
with the streets at 9 km and the main roads at 30 km, reading 1,425 of the drive
file's cells (10.5 MB) and expanding 150,000 states, and it held 145 MB
in Node (heap and buffers, without the pointer compression the runtime
has) at its end, near enough an isolate's 128 MB that the runtime most
likely spent the difference collecting garbage (the 東京駅 → 大阪駅 below,
which holds half as much, took the same 0.55 s there as in workerd here).
The search now keeps its states as numbers in typed arrays rather than as
strings in Maps (`states.ts` in the package), and the route Worker no
longer keeps the bytes a request has read to the end of it (18 MB for
that drive). In Node, over the same files, with the hierarchy's core
read already:

| Route | Before | Now | Memory at the search's end, before → now |
|---|---|---|---|
| 房総 → 岐阜, 439 km | 1.6 s | 1.1 to 1.3 s | 145 → 121 MB |
| 東京駅 → 大阪駅, 494 km | 0.54 to 0.59 s | 0.36 to 0.40 s | 73 → 67 MB |
| 青森駅 → 鹿児島中央駅, 1,908 km | 0.59 to 0.79 s | 0.52 to 0.76 s | 60 → 47 MB |
| 大阪駅 → 神戸駅, 33 km | 0.26 to 0.27 s | 0.18 to 0.27 s | 58 → 54 MB |
| 東京駅 → 横浜駅, 34 km | 0.31 to 0.47 s | 0.22 s | |

and in workerd (`wrangler dev`), the route Worker over the same files,
asked the same drive again: 1.8 → 1.2 s, 0.60 → 0.47 s, 0.83 → 0.72 s,
0.30 → 0.27 s, 0.39 → 0.32 s. The answers are the same, byte for byte.

## `GET /v1/<dataset>`

Each collection `/v1/datasets` lists answers at `/v1/<id>` (the routing
files it lists after them, at `/v1/jp-route`), by the kind of
question it answers (`kind` in `src/catalog.ts`; a new collection is a new
entry there):

- `/v1/places` and `/v1/jp-pois`: completion as typed, with the parameters
  of [`/v1/autocomplete`](#get-v1autocompleteqcountriespreferlimitlangtypesnear)
  but `types`, which is the endpoint's (`place` and `poi`);
- `/v1/jp-postal`, `/v1/jp-address` and `/v1/jp-reverse`, below.

## `GET /v1/search?q=&limit=&datasets=`

One `q` asked of several collections at once, for a caller that wants
every kind of answer in one request (a server, a bot) rather than a box
that completes as it is typed. `datasets` is a comma-separated list of ids,
by default `places,jp-pois,jp-address`, and `jp-postal` too when `q` is a
postal code; `jp-reverse` is asked by a point, not a `q`, and is not one.
Each answers as its own endpoint does, under its id in `sections`, with its
`status` and its own credits; nothing ranks one collection's answers
against another's. An id listed twice is asked once, and a list longer than
there are collections is refused with 400.

```json
{ "q": "東京", "sections": { "places": { "status": 200, "results": [ … ], "attribution": [ … ] },
  "jp-pois": { … }, "jp-address": { … } } }
```

## `GET /v1/datasets`

The collections the API answers from, and the routing files (below): what each answers, where, from which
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
      "attribution": ["「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Whereaboutsが作成, 公共データ利用規約（第1.0版）"],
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
`jp-address` or `jp-reverse`, or `jp-drive` or `jp-walk` (below). `role` is what the file is to its manifest: a `segment`, with
the `countries` of its region if it has one, or a file listed beside the
segments, which a collection of the segments does not read: `codes` (with
its `scheme`, `iata`), the `planet`, a `country` file, the `places-near`
file, a POI `near` file (with its `country`), the address `fuzzy` file, `jp-reverse`'s
`municipalities` file. `tokenizer` is the
segments'; a listed file says its own in its metadata.

The routing files [`/v1/jp-route`](#get-v1jp-routemodepointsavoiddetail)
reads follow the collections, as `jp-drive` and `jp-walk`, with `endpoint:
"/v1/jp-route"` and `query.method: "route"` (searched by
`@reearth/whereabouts/route`). Their `manifest` is the routing manifest the
route Worker reads (`/files/routing/jp-drive-latest.json`), not mokuji's, so
they have no `generation`, and `count` and `tokenizer` are `null`. `built`
is the upload's label. A file's `role` is the `graph` (`drive.mokuji`,
`walk.mokuji`), its `lines` file, or a drive `hierarchy`. `attribution` and
`license` are the graph file's own, as every route answer carries them.
`scripts/download.sh` fetches them by id, as it does the collections, with
their own [`SHA256SUMS`](#get-filesidsha256sums). A routing upload that cannot be read is left out of the answer, not
the cause of a 503.

The answer is kept at the edge under the manifests' ETags and may be kept
by a browser for a minute.

## `GET /files/<key>`

An object in the bucket, by its key (as `/v1/datasets` lists them).

A mokuji file is served in ranges: 206 for a range, 416 for one past the
end, 200 with the whole object when no range is asked. This is what a
browser running mokuji.js reads. A file can be rebuilt under its key
(below, [Data](operations.md#data)), so a browser keeps it five minutes and then asks
again; a reader that must not mix two builds' bytes checks the file's
`content_hash` in `/v1/datasets`.

A `.json` object, a manifest above all, is served whole, as
`application/json`, with its ETag, whatever `Range` asks for, and
`If-None-Match` is answered 304. A manifest is the one object that can be
rewritten, so it is cached for a minute, at the edge and in the browser,
not for good.

## `GET /attribution`

Each dataset's credits and licenses, as a page: what to show where a
dataset is used, and what a short credit links to (`Re:Earth Whereabouts`, linked
here, where there is no room for the rest). `/ja/attribution` is the same in
Japanese, and `/attribution/<id>.txt` a dataset's credits as text, which
`download.sh` saves with the files. It is made from the catalog (`src/attribution.ts`), so every dataset
served is on it.

## `GET /files/<id>/SHA256SUMS`

The SHA-256 of a collection's manifest (`<id>/manifest.json`) and of every
file it lists, as `sha256sum -c` reads them: `<hex>  <path>`, each path
relative to `<id>/`, `manifest.json` last. The files' hashes are those the
manifest records; the manifest's is of the bytes `/files` serves. Fetched
in order and checked, a copy is never a manifest pointing at files it does
not have; one fetched while a new build goes out fails the check, and is
fetched again. `text/plain`, cached for a minute, as the manifest is.

The routing files' are at `/files/routing/jp-drive/SHA256SUMS` and
`/files/routing/jp-walk/SHA256SUMS`: both kinds' manifests are in one
folder, `routing/`, so the kind's id follows it. Each lists the files the
kind's manifest names (their `sha256`) and the manifest last, each path
relative to `routing/`, the manifest's folder, as a collection's are to
its own: `2026-12-10/jp-walk/walk.mokuji`, then `jp-walk-latest.json`. A
path is fetched from `/files/routing/<path>`. A copy saved by them is laid
out as `routing/` is, so the manifest's paths name its files there too.

```sh
mkdir jp-postal && cd jp-postal
curl -fsSO https://whereabouts.reearth.land/files/jp-postal/SHA256SUMS
while read -r sum path; do curl -fsS --create-dirs -o "$path" "https://whereabouts.reearth.land/files/jp-postal/$path"; done < SHA256SUMS
sha256sum -c SHA256SUMS
```

```js
import { MokujiCollection, MokujiIndex } from "mokuji";

const base = "https://whereabouts.reearth.land";
const { datasets } = await (await fetch(`${base}/v1/datasets`)).json();
const address = datasets.find((d) => d.id === "jp-address");
const town = await MokujiIndex.open(base + address.files.find((f) => f.role === "segment").url);
await town.lookup("東京都千代田区丸の内", 5);   // two range reads once open
const fuzzy = await MokujiIndex.open(base + address.files.find((f) => f.role === "fuzzy").url);
await fuzzy.search("千代田区丸の内", { any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" });
```

Each read is a request to the Worker, and each 64 KiB chunk it touches is
kept in the edge cache, as the API's own reads are
([How it reads](internals.md#how-it-reads)).

## Keeping a copy

A copy in a bucket of one's own, `download.sh`'s folder uploaded as it is,
is read as the files here are: with mokuji over range requests, from the
copy's manifest, and with no request to this service. A routing kind's
copy is `routing/` with that kind's files only: `jp-walk/jp-walk-latest.json`
there is `routing/jp-walk-latest.json` here. What it needs to stay
current:

- **What is kept here.** Each collection's manifest points into one dated
  folder (`<id>/<YYYY-MM-DD>/`), and the bucket keeps each collection's three
  newest folders (`scripts/publish.py`, `KEEP`): publishing a fourth deletes
  the oldest. Nothing is deleted for its age, so a collection that has not
  changed keeps its folders. A page that reads files here by URL, rather
  than from a copy, can count on a folder until three newer ones have been
  published. The routing files are kept the same way, the three newest
  uploads of each kind (`routing/<YYYY-MM-DD>/jp-walk/`), and a new upload
  is a new `routing/jp-walk-latest.json` (`/files/routing/jp-walk/SHA256SUMS`).
- **When a build changes.** `jp-pois`, `jp-postal` and `jp-address` are
  rebuilt on Mondays (from 03:00 and 04:00 UTC) when what they are made from
  has changed, and published by the same jobs once their checks pass;
  `places` and `jp-reverse` are built by hand. A new build is a new
  `<id>/manifest.json`. Ask for it with `If-None-Match` and its ETag, which
  is answered 304 while it is the same (it is cached for a minute), or ask
  for `/files/<id>/SHA256SUMS`, or compare `built` and each file's
  `content_hash` in `/v1/datasets`. There is no feed; asking once a day
  keeps a copy a day behind at most, and running `download.sh` again does
  all of it, fetching only what changed.
- **A folder can be written twice.** A second publish on the same UTC day
  writes that day's folder again, to replace a build found broken, so a copy
  compares hashes, not folder names, as `download.sh` does.
- **Files first.** Upload a build's files before its manifest, as publishing
  here does: a manifest naming a file the copy does not have yet fails every
  query that opens it.
- **A file that holds more.** When a build's payload changes (jp-address's
  census areas, below), its section here says so before the build is
  published, and the file's metadata says how it is laid out;
  `@reearth/whereabouts` reads the builds before it as it did.
- **Credits.** `download.sh` writes each dataset's `ATTRIBUTION.txt`;
  they are shown where the copy is used, as they are for the API.

## `POST /v1/_warm`

Fills the chunk cache. Off unless `WARM_SECRET` is set; see
[Warming](internals.md#warming).
