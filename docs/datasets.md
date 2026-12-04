# Datasets

Status (2026-11-20): the GeoNames source, the pipeline, the schemas and the
`places-world` index definition have built v1 to v3; v3 is served, with its
[planet](#the-planet) and [country files](#country-files), and v2 is kept
for rolling back. Overture Places, for Japan, and the `jp-pois` index have
built pois-v1 to pois-v6 ([POI indexes](#poi-indexes)); pois-v6 adds
国土数値情報's railway stations (N02), ranked by their ridership (S12),
with their municipalities (N03) ([Stations](#stations)). pois-v6 is
served, and pois-v5 kept. Japan's postal codes and addresses are served too, built
from `sources/jp-postal` and `sources/jp-abr` by `pipeline/jp.py` rather than
as indexes of records (operations.md, "Japan"), and the POIs, postal codes and
addresses are rebuilt weekly when their sources change (operations.md, "Monthly
POIs, postal codes and addresses"). The other sources in [First sources](#first-sources)
are still proposals.

Re:Earth Whereabouts builds its search indexes from open data. This document fixes
how the repository records which data went in, so that anyone can rebuild an
index from the same inputs and send a pull request that adds a source.

The layout follows [Mapterhorn](https://github.com/mapterhorn/mapterhorn),
which does the same for terrain: one folder per source, scripts and metadata in
git, data never in git. Where Whereabouts differs from Mapterhorn, the reason is
given in place.

## Principles

- **Git holds recipes, not data.** Scripts, metadata, URLs and a copy of each
  license. Downloaded and normalized data lives in object storage. The one
  exception is a few sample records per source, which CI checks.
- **One folder per source.** Adding a source touches only its own folder, plus
  the index definitions that choose to use it.
- **One intermediate format.** Every source is converted into the same record
  shape. A contributor writes that conversion and nothing else; building,
  ranking and sharding are shared.
- **Every build says exactly what it read.** Upstream files often keep their
  name while their content changes (GeoNames `allCountries.zip` is rebuilt
  daily), so a year of access, as Mapterhorn records, cannot identify an input.
  A build records the retrieval time and a hash of each file.
- **Licenses are data, and CI enforces them.** Sources under different license
  families are never mixed in one index file.

## Layout

```
sources/
  geonames/
    source.json          metadata, validated against schema/source.schema.json
    LICENSE.pdf          copy of the license page at the time of access
    README.md            how the data is obtained, caveats, known gaps
    fetch.py             download into work/<id>/, write fetch.lock.json
    normalize.py         upstream format → work/<id>/records.ndjson.gz
    sample.ndjson        a few records, checked by CI
  overture-places/       the same, plus LICENSE-*.pdf, ATTRIBUTION.pdf and
                         NOTICE-foursquare.txt for the datasets it gathers
  jp-ksj-n02/            国土数値情報's railway stations, their ridership and
                         municipalities, plus DATASET-*.pdf, the pages that
                         state the licenses
  overture-transportation/, osm-japan/
                         road and path networks for the routing files: no
                         normalize.py or sample, since the routing build
                         reads them whole
indexes/
  places-world.json      which sources, tokenizer, shard rule, license family
  pois-jp.json           the POI index of Japan
pipeline/
  build.py               records → corpora → mokuji files, manifest, lock, credits
  pois.py                the same for a POI index, with its own prior
  policy.py              which names are indexed, and the ranking prior
  shard.py               the continent rule
  mokuji.py, tools.json  the mokuji CLI, a pinned release
  routing.py, routing.json  the routing files' license check, gate and
                         metadata, around the build scripts beside it
  drive-route/, walk-route/  the routing files' build scripts, each with a
                         README on how its file is made
schema/
  source.schema.json
  index.schema.json
  record.schema.json
  license-families.json  which licenses make up each family
scripts/validate.py      what CI runs
EXCLUDED.md              sources considered and rejected, with the reason
CONTRIBUTING.md
.github/pull_request_template.md
```

Scripts are Python 3 with the standard library only, and stream their input:
GeoNames alone is 2.6 GB unzipped. `work/` and `build/` are ignored by git.
One exception: `sources/overture-places/fetch.py` reads GeoParquet with
DuckDB, installed into a virtualenv under `work/`, and writes NDJSON that the
rest reads with the standard library.

## `source.json`

```json
{
  "id": "geonames",
  "name": "GeoNames gazetteer",
  "producer": "GeoNames",
  "website": "https://www.geonames.org/",
  "license": "CC-BY-4.0",
  "license_url": "https://creativecommons.org/licenses/by/4.0/",
  "attribution": "GeoNames (geonames.org), CC BY 4.0",
  "kind": ["place", "poi"],
  "coverage": "world",
  "fetch": [
    "https://download.geonames.org/export/dump/allCountries.zip",
    "https://download.geonames.org/export/dump/alternateNamesV2.zip",
    "https://download.geonames.org/export/dump/countryInfo.txt",
    "https://download.geonames.org/export/dump/readme.txt"
  ],
  "update": "daily",
  "accessed": "2026-09-30"
}
```

- `license` is an SPDX identifier, or `LicenseRef-<name>` for a license SPDX
  does not list; 政府標準利用規約 2.0 has no SPDX identifier and is
  `LicenseRef-JP-GSToU-2.0`. `attribution` is the exact string that indexes
  built from this source carry in their mokuji metadata (SPEC §6), and
  therefore what the API returns.
- `kind` is one or more of `place`, `poi`, `address`, `postal`, `boundary`,
  `names`, or `network` for roads and paths that the routing files are made
  of (operations.md, "Routing files").
- `coverage` is `world` or a list of ISO 3166-1 alpha-2 codes. It feeds the
  published coverage table.
- `fetch` lists every file a build reads, including the small ones: GeoNames'
  `countryInfo.txt` is what the continent shard rule reads, and `readme.txt`
  is where GeoNames states its license. A source read from a release whose
  file names change (Overture) lists the catalog it finds them in, and its
  `fetch.lock.json` the files.
- `datasets` is for a source that gathers datasets under licenses of their
  own, and says so per record (Overture Places): each dataset as records name
  it, its license, its credit line as the source words it, a one-letter
  `code`, and `notice`, the NOTICE file its license asks to be passed on.
  Every license there must be in the index's family too. How the codes reach
  the API is under [POI indexes](#poi-indexes).

## Intermediate records

`normalize` writes newline-delimited JSON, gzipped, one record per feature,
following `schema/record.schema.json`:

```json
{
  "id": "geonames:8030107",
  "kind": "poi",
  "category": "S.TOWR",
  "name": "Tokyo Tower",
  "names": [
    { "name": "Tokyo Tower" },
    { "name": "東京タワー", "lang": "ja", "preferred": true },
    { "name": "Tokyo Tower", "lang": "en", "preferred": true },
    { "name": "とうきょうたわー", "lang": "ja", "reading": true },
    { "name": "Thap Tokyo", "transliterated": true }
  ],
  "lon": 139.74541,
  "lat": 35.65861,
  "country": "JP",
  "importance": { "population": 0, "names_count": 60 },
  "links": { "wikidata": "Q183536" }
}
```

- `id` is `<source id>:<upstream id>` and is what the API returns as `source`.
- `name` is the name to show. It is also the first of `names`.
- `category` is the source's own classification, in its own vocabulary
  (GeoNames' feature class and code). Index definitions select by it.
- A name may carry flags from its source: `preferred`, `short`, `colloquial`,
  `historic` (with optional `from` / `to`), `abbreviation`, `reading` (how
  another name is read, as in hiragana) and `transliterated` for a machine
  transliteration of another name. `normalize`
  keeps them rather than filtering, and the pipeline decides what they mean
  for each index. A name with a `to` is treated as historic whether or not it
  is flagged; GeoNames has 843 such names.
- GeoNames has these flags only in `alternateNamesV2.txt`; the `alternatenames`
  column of `allCountries.txt` drops them. That is why Jakarta, whose alternate
  names include the colloquial "New York Van Java", completed "new y" in v0.
  The column also carries ASCII transliterations that are in no other file,
  made from historic names as well as current ones, without saying which;
  `sources/geonames/README.md` says how far `normalize` can tell them apart.
- Flags are the source's, and are not always used as their names suggest.
  GeoNames flags 1,460 hiragana readings of Japanese names colloquial
  (とうきょうたわー for Tokyo Tower); dropping them would lose Tokyo Tower from
  `とう`. `normalize` is where a source's own conventions are turned into the
  shared flags, here `reading`.
- A source's language column is not always a language. GeoNames'
  `isolanguage` also holds postal codes, airport codes, other identifiers,
  Wikidata QIDs and links. Identifiers go in `codes`, keyed by scheme, and are
  not names; QIDs go in `links`.
- `importance` holds raw signals only. `names_count` counts the distinct names
  that are neither colloquial nor historic, so that nicknames and old names do
  not raise a place's rank. Transliterations count: leaving them out made the
  prior favour features with many Latin variant spellings over ones known in
  many scripts, and moved about 8% of the benchmark's first results. Turning signals into one ranking across sources is
  the pipeline's job (see the concept memo, 未決の論点 > ランキング).
- `links` carries cross-source identifiers such as Wikidata QIDs, which is how
  later sources add names to earlier ones. Merging duplicates (conflation) is
  a pipeline step, not a source's.
- A POI source adds what it has instead of `importance`: `confidence` (0 to
  1, the source's), `category_path` (the category and its ancestors in the
  source's taxonomy, root first: `food_and_drink`, `restaurant`,
  `japanese_restaurant`), `brand` (`name`, `wikidata`), `address`
  (`freeform`, `locality`, `region`, `postcode`, as the source gives them)
  and `sources`, the datasets the record came from with their licenses
  (`{ "dataset": "Foursquare", "license": "Apache-2.0", "record_id": "…" }`).
- A station adds `lines`, the lines that stop there with the company that
  runs each, as the source names them (`{ "name": "山手線", "operator":
  "東日本旅客鉄道" }`; 国土数値情報 N02).

## Index definitions

An index definition names the sources it reads and how the output is built:

```json
{
  "id": "places-world",
  "sources": ["geonames"],
  "tokenizer": "name-list",
  "shard": "continent",
  "license_family": "permissive",
  "categories": ["P", "S", "T", "H", "L", "V"],
  "codes": ["iata"],
  "extra_shards": ["JP"],
  "planet": true,
  "country_files": true,
  "build": { "docs_per_payload_block": 256, "completions": "1024,16384,20" }
}
```

`license_family` is `permissive` (CC0, CC-BY-4.0, Apache-2.0,
CDLA-Permissive-2.0 and similar) or `odbl`; `schema/license-families.json`
lists the identifiers in each. CI rejects an index whose sources do not all
fall in its family. Mapterhorn refuses share-alike data; Whereabouts needs
OpenStreetMap and Overture Divisions, so it keeps them in separate files
instead and publishes those files under ODbL.

`categories` keeps records whose `category` starts with one of the prefixes;
`places-world` keeps GeoNames' populated places, spots, hypsographic,
hydrographic, area and vegetation features, and leaves out administrative
areas (an address index covers them better), roads and undersea features.
`codes` lists identifier schemes built as a code file (below); only `iata`
for now. `extra_shards` are countries built as a file of their own, for
measurement, and left out of the manifest. `planet` also builds every
shard's documents as one file, for queries about no place in particular,
and `country_files` each country's documents as a file of its own, for
queries that prefer a country (below). `build` holds the `mokuji build`
parameters. `"payload": "poi"` makes a POI index, with keys of its own
([POI indexes](#poi-indexes)).

### Code files

Codes are not names: they are neither indexed nor counted in `names_count`.
An IATA code is still worth finding when it is typed whole, so the pipeline
builds a small mokuji file of its own from the records' `codes.iata`:

- One term per code, with the same tokenizer as the shards, and the shards'
  payload plus the country as a seventh column, since the file has no region
  to filter `countries=` by.
- Airports only (`S.AIR*`). GeoNames gives a city its airport's code too:
  `LAX` is Los Angeles International Airport and Los Angeles, `PAR` is Paris.
  A code is typed for the airport, and the city is found by its name.
- Documents in code order, so that most codes name their document by its own
  ID and need no postings read; within a code, the most-named first.
- Published beside the shards as `<scheme>.mokuji` (`v1/iata.mokuji`), and
  listed in the manifest under a key of its own, not under `segments`:

  ```json
  "places_codes": {
    "iata": { "path": "iata.mokuji", "content_hash": "sha2-256:…", "length": 409696 }
  }
  ```

  A collection is every segment's documents, so a code file among the
  segments would complete prefixes like any shard. MANIFEST.md §2 has readers
  ignore keys they do not know, so `mokuji.js` and the CLI read the manifest
  as before and never see the file; the Worker reads the key, checks the
  file's length as it does a segment's, and looks codes up only for a query of
  exactly three ASCII letters. One manifest still switches everything at once.

In v1 the file has 9,747 airports under 9,633 codes and is 410 KB. How the
Worker places the one airport it shows is in api.md.

### The planet

A query without `countries=` is about no place in particular. Asking all
seven shards for it costs every shard's reads: a dictionary block each for the
exact lookup and the prefix walk, and postings and payload wherever the
prefix matches. MANIFEST.md §7.1 measured the alternative: a planet file
published beside the shards answers such a query as one shard does. With
`"planet": true` the pipeline builds one, `planet.mokuji`:

- Every shard's documents, numbered as the Worker ranks the shards' answers
  against each other: highest rank first, then shard order (the manifest's),
  then file order, which is each shard's own order among equals. Its first
  documents for a prefix are the merged first documents of the shards.
- The payload is the shards' plus the country, as in a code file, so that a
  result from the planet names the shard it is in.
- Listed in the manifest under a key of its own, for the same reason as a
  code file: its documents are the shards' again, and a collection is every
  segment's documents.

  ```json
  "places_planet": { "path": "planet.mokuji", "content_hash": "sha2-256:…", "length": 550863318 }
  ```

- It is every record, so `build.py` does not write it out: the lines go
  through `sort` into `mokuji build /dev/stdin`, which reads its input whole
  anyway. The build records `/dev/stdin` as the input's name, with its hash.
  `--only planet` builds the planet and the manifest beside shard and code
  files already in `--out`, from the same records.

A smaller file was measured first: a head of the places with at least 4
names in v1 (1,579,087 places, 125 MB), answering alone only when it could
prove the shards' answer was the same (a full page of prefix matches, and no
exact match outside it that could go first), and asking the shards
otherwise. It answered 1,298 of the 2,776 partly typed names and 208 of the
1,000 famous names typed whole: a long or whole name has few matches among
the best-known places. The rest paid the head's reads and then every
shard's, two round trips more, so latency got worse while reads fell less
than the planet's ([Queries about no place](api.md#queries-about-no-place)).

### Country files

`prefer=JP` ranks places in Japan higher ([Preferring
countries](api.md#preferring-countries)). That needs two things the
shards and the planet do not give: Japan's best places for a prefix even
when none is among the world's first, and which places are in Japan at all,
since the shards' payload has no country. With `"country_files": true` the
pipeline builds every country's documents as a file of its own,
`countries/<code>.mokuji`, numbered by rank like a shard, with the shards'
payload. The Worker reads the preferred countries' files beside the planet or
the shards, at once.

- One file per country with places, 251 for GeoNames, from 2 documents
  (`AN`) to 2,471,559 (`US`). v3's total 532 MB, about what the shards
  take: every document is in one country file. Japan's is 8.9 MB, the
  United States' 76 MB.
- Listed in the manifest under `places_countries`, keyed by code, apart from
  the segments for the same reason as the planet:

  ```json
  "places_countries": { "JP": { "path": "countries/JP.mokuji", "content_hash": "sha2-256:…", "length": 8875149 } }
  ```

- A country file is opened when a query first prefers that country, so the
  other 250 cost nothing until then.
- `--only countries` builds them and the manifest beside the files already
  in `--out`: 4 to 6 minutes for v2 and v3, peaking at 2 GB, with every
  country's corpus on disk at once until it is sorted and built (about
  2.5 GB).

`extra_shards` still builds `JP.mokuji` at the top level, for measurement
with `file=`; it is the same documents as `countries/JP.mokuji`.

### The places near file

[`/v1/places/near`](api.md#get-v1placesnearlatlonlimitlang) names the
places nearest a point, which no completion list gives: a prefix is typed,
and a point has none. With `"near": {"precisions": [5, 4]}` the pipeline
builds `near.mokuji`, whose terms are cells, as the [near index](#the-near-index)
of the POIs makes them:

- One document per populated place (category `P.*`, less those `exclude`
  lists: `P.PPLQ` abandoned, `P.PPLH` historical, `P.PPLW` destroyed,
  `P.PPLCH` a historical capital), 5,170,267 from GeoNames as fetched on
  2026-09-28, its main document's payload with the country after it, as in
  the planet. Its only term is the geohash cell of 5 characters it is in.
- Numbered by its cell of 4, then by rank, highest first: a cell of 4 or 5
  completes to its best-ranked places first, so its first ten are the ten a
  ranking by rank would keep. The file's metadata says so
  (`near_precisions=5,4`, `near_numbered_by=4`), and the reader refuses a
  precision coarser than the one it is numbered by
  (`packages/whereabouts/src/nearby.ts`, `nearbyFile`).
- Listed in the manifest under `places_near`, not as a segment: completing
  a name must not meet cells.
- 122 MB. With completion lists for every prefix of 32 terms or more
  (`"completions": "32,1024,10"`; 60 KB, read with the file), a point takes
  12.5 range reads at the mean over the test sets of api.md, 14.5 with the
  shards' lists (1,024 terms). Numbered by the cell of 3 and looked up at 3
  as well, it took 26, and put the same places first.
- `--only near` builds it and the manifest beside the files already in
  `--out`: about 5 minutes.

## The pipeline

```sh
python3 sources/geonames/fetch.py --out work/geonames     # or --from <dir of earlier downloads>
python3 sources/geonames/normalize.py --dir work/geonames --out work/geonames/records.ndjson.gz
python3 pipeline/build.py indexes/places-world.json --out build/v1
```

`pipeline/build.py` does, in order:

1. Checks the license family, and gets the mokuji CLI at the release
   `pipeline/tools.json` pins: the release's binary, checked against its
   hash, or where there is none for the platform, a build of the release's
   commit (a `git archive` of a local clone, or a clone from GitHub).
2. Reads every record, keeps the categories asked for, and writes one corpus
   line per record into its shard: the continent of its country by
   `countryInfo.txt`. A record with no country is in no shard. With
   `planet`, the same lines go to a `sort` that feeds the planet's `mokuji
   build`, which is finished before the shards are built.
3. Sorts each shard by the ranking prior, highest first, keeping file order
   among equals, and builds it with the `name-list` tokenizer. The numbering
   is the ranking: a completion list is the first documents of a prefix.
4. Writes the manifest, with each shard's countries as its region
   (MANIFEST.md §7), and `sources.lock.json` and `attribution.json`.

The index policy is in `pipeline/policy.py`. It indexes the names that are
neither colloquial nor historic, transliterations included, and ranks as
[Ranking](#ranking) describes (v1 ranked by `importance.names_count`). How the
Worker orders exact, prefix and code matches at query time (an exact match
goes first only with half the rank of the best prefix match and, for ASCII,
from four characters; always first changed 848 of 2,776 benchmark top results,
this way 20) is in api.md, under `/v1/autocomplete`. The corpus line is:

```
names (U+001F separated) ⇥ display name ⇥ lon ⇥ lat ⇥ population ⇥ rank ⇥ id ⇥ labels ⇥ wikidata
```

Everything after the first tab is the payload. v0's payload had the first
five columns only, v1's six (no labels), v2's and v3's seven (no wikidata);
the Worker tells them apart by the column count, and a code file, which adds
the country last, by being a code file: 5 columns is v0, 6 v1, 7 v2 and v3,
8 v4, and a code file has 7 in v1, 8 in v2 and v3, and 9 in v4. In v0 and v1
the rank column is the names count. `wikidata` (v4 on) is the record's
Wikidata item id, `Q183536`, from GeoNames' `wkdt` alternate names
(sources/geonames/README.md), or empty (`policy.wikidata`). A Worker from
before v4 reads a v4 file and ignores the column, and this one reads older
files with no `wikidata`. Still, this Worker must be deployed before v4 is
published: the answer cache's key is the manifest's key and ETag and the
question (`answerKey`), not the Worker's version, so an answer the Worker
before computed from v4, with no `wikidata`, would be served by this one
for up to seven days (`ANSWER_TTL_S`). Of the
12.9 million records read, 1,100,337 places have an id. Against a v3 build
of the same downloads (GeoNames, 2026-11-26) the column adds 28.4 MiB,
1.9%: 10.1 MiB (2.0%) to the shards, 10.0 MiB (2.1%) to the country files
and 8.2 MiB (1.6%) to the planet.

Measured on an M-series Mac with 16 GB, from the downloads v0 was built from:
`normalize` takes 4 minutes and 160 MB (plus up to 1 GB for the `sort` it
starts), and writes 562 MB. `build.py` took 2 minutes for v1 and 4 for v2,
most of it reading the records, and peaks at 3 to 4.6 GB (the largest `mokuji
build`, two running at once). v1's seven shards are 453 MB, 7% more than v0's
424 MB, mostly for the id column; v2's are 544 MB, for the documents of other
names (531 MB) and labels (12 MB, 2.3%). v2's planet is 551 MB more, 17.0
million documents; `--only planet` took 6.5 minutes, the planet's `mokuji
build` peaks at 6.5 GB, and no corpus is written to disk, only `sort`'s
compressed temporary files (310 MB for a v1 planet).

### Ranking

A completion list is the first documents of a prefix, so the order documents
are numbered in is the ranking, and the rank is also the payload's sixth
column, which the Worker merges shards by. A rank has to work for every name
a place matches through, so from v2 it has two parts.

**Which name matched.** A place is two documents when it has names besides
its main ones (`policy.split_names`):

- main: the display name and the names equal to it once case and accents are
  folded (its ASCII form), English names, abbreviations, and names in the
  first language of the place's country (`countryInfo.txt` lists a country's
  languages most spoken first: `fr` for FR, `de` for CH, `ja` for JP);
- other: every other current name, at a quarter of the main document's rank.

The payload is the same but for the rank, so a reader that ranks by that
column and lists a place once by its id needs nothing else. In v1 the
five well-known failures with no `countries=` were all a place found through
another language: `par` was Dome of the Rock (the Tamil transliteration
"paraik kuvimatam"), `ber` Mount Everest (Afrikaans "Berg Everest"), `man`
New York City ("manhattan"), `mos` Sultan Ahmed Mosque (French "Mosquée
bleue"), `sha` the Château de Montsoreau museum (a transliteration from
Arabic). Main names in the country's first language are what someone there
types (`münchen`, `praha`, `東京`); counting every language of the country
instead lowered the judged set below by 2 points, the first one only by 0.6,
and raised the city endonyms typed (Wien, Praha, München, Roma, Maynila: 54
cities, 151 prefixes) from 58% right first to 76%. The share for other names
mattered little between 0.1 and 0.25 and is 0.25, so that a famous place is
still found through another name above obscure ones.

**The prior** (`policy.rank`) is

    sqrt(languages × names) + 10 × max(0, log10(1 + population) − 4)

where languages is how many languages the place has a current name in,
transliterations aside, and names is `importance.names_count`; times 1,000,
plus the names count to break ties among the many places with neither.
Names alone favour descriptive names that every language translates (Dome of
the Rock, 112 names, above Paris, 100); languages alone favour villages that
a bot labelled identically in 150 languages (Moshchena, Ukraine, 581 people,
165 languages); a city whose name is the same everywhere has few names
(Berlin: 54 names in 90 languages). Population counts from 10,000 people up,
so that it separates cities without lifting every town above landmarks,
which have none. Wikidata sitelinks would be a better measure of how well
known a place is, and records carry `links.wikidata`, but sitelink counts
need either the Wikidata dump (over 100 GB) or about 22,000 API requests for
GeoNames' 1.1 million linked features; languages are the stand-in.

How this was chosen: a judged set of 5,336 queries, the prefixes of 3, 4 and
6 letters and the whole display name of every capital and every place of a
million people (chosen by population) and of the 1,000 most-named display
names (chosen by name count, so favouring v1), with the place itself as the
answer; and an offline simulation of the ranking over the 60,000 records
with 15 or more names or 20,000 people, checked against full builds.

| | first right | in first ten |
|---|---|---|
| v1: names count, one document | 53.5% | 83.3% |
| names count, two documents (simulated) | 69.2% | |
| languages × names, two documents | 69.0% | 92.8% |
| v2: with population | 70.2% | 95.1% |

Over the cities alone v2 is right first for 73.6% (v1 48.7%), over the
most-named 67.3% (v1 57.8%). Where the names count with population and v2
disagree on those, the names count is usually right only by the set's own
bias: it picks Tokyo International Airport for `toky`, Prague's airport for
`prag`, Caltech for `cali`, where v2 picks Tokyo, Prague and Cali; v2 picks
Geneva over its airport, Milan over its cathedral, Libreville over the
Library of Congress.

### Labels

A place matches through any of its names, but the payload had one name to
show, the display name, mostly English or romanized: `東京タ` listed "Tokyo
Tower". From v2 the payload's last column holds the place's name in each of
`policy.LABEL_LANGS`, as `lang:name` pairs separated by U+001F (`ja:東京タワー`
U+001F `en:`), and the API shows the one asked for
(api.md, `lang=`). `lang:` with nothing after it means the display name is
that name, so it is not written twice. A place with no name in a language
has no pair for it, and the reader shows the display name.

v2 has `ja` and `en`; v3 adds `ko`, `zh-Hans`, `zh-Hant`, `fr`, `de` and
`es`.

Which name (`policy.label`): among current names (never colloquial or
historic) in that language, leaving out readings, transliterations and
abbreviations, the preferred one first, then a short one, then one tagged
with no region (`de` before `de-CH`), then the first. A short name breaks the
tie rather than being left out, since GeoNames' short name is the one in
everyday use ("Tokyo" beside "Tokyo Metropolis"). GeoNames' preferred name is
sometimes the formal one: Tokyo is 東京都, Kyoto 京都市.

A name must be in its language's script. GeoNames tags some romanizations
`ja` ("Tōkyō Kokusai Kūkō" for Haneda), which add nothing to the display
name, so a `ja` name has kana or kanji and a `ko` name Hangul. An `en`, `fr`,
`de` or `es` name has Latin letters only, which drops a name in another
script tagged so by mistake; a romanization in Latin letters cannot be told
from a French or German name this way, and is mostly the display name anyway.

**Chinese.** GeoNames tags 1.07 million names plain `zh`, in either script
(马萨纳 and 萊塞斯卡爾德 in the same country), and a few thousand `zh-Hant`,
`zh-HK`, `zh-Hans`, `zh-CN`, `zh-SG`, `zh-TW`, `zh-MO` and `zh-MY`, not always
rightly (a `zh-TW` 阿拉伯联合酋长国 is Simplified). So the characters decide
(`policy.zh_script`): `pipeline/zh_script.txt` lists the 2,347 characters
that only Simplified Chinese uses and the 5,224 that only Traditional does,
from Unihan's kTraditionalVariant and kSimplifiedVariant (`pipeline/zh_script.py`
writes it; a character that is its own variant, like 后, counts for
neither). A name with only simplified-only characters is `zh-Hans`, with only
traditional-only ones `zh-Hant`, and with neither (北京, 巴黎, 台北) both, since
it is written the same. A name with both kinds goes by its tag's script or
region (CN, SG, MY Simplified; TW, HK, MO Traditional), else by the majority.
`zh-Latn-pinyin`, `yue` and `wuu` are not Chinese labels. Within a rank, a
name in the very script comes before one written the same in both. The API
maps `zh-CN` and `zh-SG` to `zh-Hans`, `zh-TW`, `zh-HK` and `zh-MO` to
`zh-Hant`, and plain `zh` to `zh-Hans`, the script most readers use.

In v2, 112,897 of the 12.85 million places have a `ja` name (0.9%), and 3,169
of the 6,277 populated places of 100,000 people or more (50%); 653,702 have
an `en` name. The column adds 12.2 MB, 2.3%, to the seven shards (AS 218.2
MB, +2.5%; EU 135.4, +2.1%; NA 108.8, +2.3%; AF 45.4, +1.8%; SA 23.3, +2.2%;
OC 11.5, +2.6%; AN 1.1, +5.6%), 19% to JP (8.8 MB) and to the code file (505
KB), where Japanese names are common.

In v3 (built from 05b938a), of the 12.85 million places and of the 6,277
populated places of 100,000 people or more:

| | places | of the cities |
|---|---|---|
| `zh-Hans` | 872,805 | 2,641 (42%) |
| `en` | 653,406 | 3,774 (60%) |
| `es` | 627,705 | 2,373 (38%) |
| `zh-Hant` | 564,647 | 2,548 (41%) |
| `fr` | 145,231 | 2,705 (43%) |
| `de` | 136,771 | 2,918 (46%) |
| `ko` | 132,731 | 2,620 (42%) |
| `ja` | 112,898 | 3,169 (50%) |

The six new languages add 21.0 MB, 3.9%, to the seven shards against v2
(565 MB): AS 236.0 MB, +8.2%, most of it Chinese names of Chinese places,
written once for each script even when they are the same; EU 137.0, +1.2%;
NA 109.9, +1.1%; SA 23.4, +0.7%; AF 45.5, +0.3%; OC 11.5, +0.5%; AN 1.1,
+4.4%. JP is 8.9 MB (+0.4%), the code file 653 KB (+29%), the planet 572 MB
(546 MiB, 4% more than v2's 525 MiB).

## POI indexes

Shops, restaurants, stations and landmarks are POIs. They are built into
files of their own, never into the place-name shards: Japan alone has 2.6
million, eight times its GeoNames places, and `セブン` or `渋` would complete to
convenience stores. `indexes/jp-pois.json`:

```json
{
  "id": "pois-jp",
  "sources": ["overture-places", "jp-ksj-n02"],
  "tokenizer": "name-list",
  "shard": "country",
  "license_family": "permissive",
  "payload": "poi",
  "countries": ["JP"],
  "min_confidence": 0.3,
  "exclude_categories": ["rental_kiosk", "atm", "package_locker"],
  "exclude_names": ["atm", "package_locker"],
  "dedupe": true,
  "compact_ids": true,
  "stations": "jp-ksj-n02",
  "anchors": ["geonames"],
  "chains": true,
  "near": { "precisions": [5, 6] },
  "build": { "docs_per_payload_block": 256, "completions": "1024,16384,20" }
}
```

`"payload": "poi"` hands the build to `pipeline/pois.py`, which writes one
file per country (`"shard": "country"`) with that country as its region, and
a manifest of its own, `build/pois-vN/manifest.json`, which the Worker reads
as `JP_POIS_MANIFEST` ([POIs](api.md#pois)). A manifest of its own
rather than a key in the places manifest, so that POIs are versioned apart:
Overture releases monthly, GeoNames changes daily and is rebuilt when the
ranking changes, and neither should need the other rebuilt. It is a plain
mokuji collection, which mokuji.js can read in a browser too.

- `countries` keeps records in these countries, `min_confidence` drops
  records Overture is unsure of (53,826 below 0.3), and `exclude_categories`
  drops records with one of these in their category path: 163,299 vending
  machines (`rental_kiosk`), 63,214 ATMs and 15,359 parcel lockers, which
  would fill `セブン`, `サントリー` or `ローソン` (241,857 in all).
- `exclude_names` drops records whose name says they are an ATM or a parcel
  locker under some other category (below, "Named exclusions"; from
  pois-v5).
- `dedupe` keeps the best-ranked of the records with the same name, folded
  (NFKC, case, spaces), in the same cell of 0.001° (about 110 m by 90 m):
  2,194 in Japan. Records of one place in two cells are not caught, nor
  copies with different names; Overture has not conflated its datasets in
  Japan, and conflating them is a step of its own.
- Names: the display name, its `ja` and `en` names and abbreviations in one
  document, everything else (the brand's name, `official` and `alternate`
  names, other languages) in a second at a quarter of the rank, as for places
  (`policy.split_names`, with Japanese as the country's language). Labels are
  `policy.labels`, as for places. The second document also has the tails of
  the first one's names, so that a name is found from the middle (below,
  "Names from the middle").
- `compact_ids` writes each GERS id compact in the payload (below, "The
  payload"); pois-v1 was built without it.
- `anchors` names the sources read to find landmarks' misplaced copies, and
  `chains` takes the landmark bonus from chains' branches filed as malls
  (below, "Misplaced copies" and "Chains"); from pois-v3.
- `stations` names a source of every railway station in the country, which
  is indexed beside the others and is where their station records are
  checked against (below, "Stations"; from pois-v6). Every source of a POI
  index lists its datasets with codes, and no code is two sources' (`n` is
  N02's), which `scripts/validate.py` checks.

**The prior** (`pois.rank`) is the confidence, plus 1 for a landmark
(`airport`, `train_station`, `metro_station`, `stadium_arena`, `museum`,
`zoo`, `aquarium`, `amusement_park`, `castle`, `observatory`, `shopping_mall`,
`department_store`, `college_university`, `national_park`,
`exhibition_and_trade_fair_venue`, and their children), 0.5 for a facility
(parks, hotels, resorts, hospitals, places of worship, historic and memorial
sites, bus stations, town halls, libraries, onsen, mountains, beaches, lakes,
waterfalls, islands, gardens, cinemas, theatres, event venues, visitor
centres, lighthouses), each where the category can be believed (below), 0.25
for a brand with a Wikidata id, and −0.25 for a business with nothing to
visit (`services_and_business`: companies, contractors), a parking lot
(三井のリパーク alone is 30,000, named by block) or a record with no category;
and for a station of 国土数値情報, 0.1 for every factor of ten of its
ridership above 1,000 a day (below, "Stations"); times 1,000. A station at 0.7 (1,700) outranks a chain store
at 0.99 (1,240), which outranks an unbranded shop at 0.99 (990). In Japan, in pois-v2: 46,434
landmarks and 218,208 facilities with the bonus, 363 landmarks and 999
facilities whose category alone was not believed, 255 and 2,455 named as
shops, 1,913,106 shops and others, 379,198 low, 55,504 with no category. In
pois-v3, of those 46,434 landmarks, 423 are chains' branches filed as malls
and get no bonus, and 137 are misplaced copies and are lowered as low
records are (below), which leaves 45,874 with the bonus. The
number of sources would be a better signal than any of these where datasets
are conflated; in Japan every record has one.

### Names from the middle

A name is one term (`name-list`), found by typing its start: 東京たらこスパゲティ
渋谷店 was found by `東京たらこ`, and not by `たらこスパ` or `渋谷店`. Japanese
runs words together, so splitting at spaces would not do. Each of a
record's main names also gives, as other names, its tails from where a word
may start (`name_suffixes`): after a space or a punctuation mark, and where
the script changes between kanji, hiragana, katakana and Latin letters,
which is where a Japanese word often starts. 東京たらこスパゲティ 渋谷店 gives
たらこスパゲティ 渋谷店, スパゲティ 渋谷店 and 渋谷店; Hotel Indigo Tokyo
Shibuya gives Indigo Tokyo Shibuya, Tokyo Shibuya and Shibuya. A tail has
at least two characters (`SUFFIX_MIN`) and does not start with a digit
(渋谷1丁目店 gives no 1丁目店); a name gives at most six (`SUFFIX_MAX`), the
longest first.

- **Not inside a run of one script**: 渚西保育所 is not found by `西保育所`,
  nor 新宿御苑 by `御苑`. That would take a bigram index, as the address
  search has (api.md, "/v1/jp-address"), several times the size.
- **Some tails are no words**: okurigana start one (食べ放題 gives べ放題),
  and a parenthesis (（株）はたらこらぼ gives 株)はたらこらぼ). They cost
  space and match little.
- **Ranked as other names**, at a quarter of the record's rank, so a tail
  comes after the names that start with what was typed: `東京`, `上野` and
  `新宿` answer as before, and `スパゲティ` and `タワー` fill with names that
  start so before 東京たらこスパゲティ or 東京タワー. A tail is found when few
  names start with the query (`たらこスパ`, `渋谷店`), or near a point:
  `たらこ` near 渋谷 finds 東京たらこスパゲティ first. An exact match of a tail
  is held to the same 0.8 of the best rank as any (`POI_EXACT_RATIO`), so
  `センター` is not a list of everything ending in センター.
- **What it costs**: 3,108,417 tails, and 1,488,844 records that had no
  other names get a second document, whose payload is the first one's
  again. `JP.mokuji` grows from 198 to 316 MiB and `JP.near.mokuji` from 239
  to 380 MiB, both past Wrangler's 300 MiB per object (operations.md, "Data", for
  the upload). Over api.md's 89 keystrokes (`scripts/measure-cost.ts
  --spread-stations`), 21.7 range reads a keystroke against 15.6, as a
  prefix now matches more documents, in 2.9 round trips against 2.8. Over
  the near test set (`scripts/measure-near.ts`) the first result is within
  2 km for 121 of 140 pairs against 113.

### Named exclusions

`exclude_categories` drops what is filed as an ATM, a vending machine or a
parcel locker, but not what is one and filed as something else. pois-v4
answered `セブン` near Shibuya with セブン銀行ATM セブン-イレブン 渋谷中央街店
共同出張所 first, 153 m away, above the store itself: Microsoft files a
convenience store's ATM booth as the store (`convenience_store`), or as the
supermarket, mall or station it stands in, and Meta files PUDO and Amazon
lockers as the pharmacy or grocery they stand in. From pois-v5,
`"exclude_names": ["atm", "package_locker"]` drops them by name, with the
same intent as the categories (`pois.NAMED_KINDS`, on the name folded by
NFKC and case):

- **ATMs**: a name with 共同出張所 (a bank's ATM booth in a shop: "joint
  branch office"), キャッシュコーナー, or ATM as a word (not inside one:
  treatment, atmosphere, oatmeal) together with a word for a bank,
  a branch or a corner (銀行, バンク, bank, 郵便局, ゆうちょ, イーネット, 出張所,
  支店, コーナー, corner, JA).
- **Parcel locker networks**: PUDOステーション, Amazon ロッカー (Amazon
  Locker), 楽天BOX, 宅配ロッカー, はこぽす.

Measured in release 2026-09-23.1, among the records kept before (confidence
0.3 or more, not excluded by category), before dedupe: 1,855 ATMs, 1,824 of
them Microsoft's (1,665 as `convenience_store`, the rest as shops, malls,
banks, bus stations; every one named セブン銀行ATM … 共同出張所 or 銀行ATM |
イーネット … 共同出張所), 26 Meta's, 4 Foursquare's and one AllThePlaces'
(りそな銀行谷町出張所無人ATM, ゆうちょ銀行ATM 西浅草郵便局 as a post office,
三菱UFJ銀行 ATMコーナー 門戸, 札幌丸井内郵便局 丸井今井札幌本店大通館１階ＡＴＭ);
and 63 parcel lockers, 51 Meta's and 12
Foursquare's. The same rules match 7,790 of the 63,199 records filed as
`atm` and 8,901 of the 15,359 filed as `package_locker` (the rest are named
by the bank or the shop alone, セブン銀行, PUDOステーション's host shops), so
they read the names the way the categories mean them.

Over api.md "Near a point"'s 140 pairs (`scripts/measure-near.ts`), pois-v5
changes the first ten of 5, all `セブン`: in Shibuya, Kyoto, Hiroshima and
Tenjin the ATM booths among them are replaced by stores (Kyoto's first
result was one, セブン銀行ATM エディオン 京都四条河原町店 共同出張所, 157 m,
and is now セブンイレブン 四条寺町通南店, 112 m), and in Sendai, where the
nearest match was an ATM booth (BiVi仙台駅東口, 148 m), the nearest is now
セブンイレブン 仙台駅東口店 (247 m), third. The served column's counts are the
same (113 first results within 2 km, 125 nearest in the first ten), and so
are the ten famous places; the median distance of the first result went
from 305 m to 320 m, the booths having stood beside the stores, and baseline
A has one first result within 2 km fewer (28).
With `ローソン` and `ファミマ` near Shibuya, Namba and Sapporo the first five
did not change (no booth was among them).

Known false positives, read from every match outside Microsoft's: two
banks' back offices (中京銀行中京ATM照会センター, 高知銀行事務センター ATM
監視センター), which are not ATMs but not places to look for either. Left in
on purpose: ATM as a word with no bank word (ATM Kurume Quán, a Vietnamese
restaurant; 日本ATMヒューマン・ソリューション, a company), bank branches named
出張所 without ATM (三菱UFJ銀行 品川駅前支店 高輪出張所; of the 3,628 names
with 出張所, the rest beside the ATM booths are bank branches, town halls,
fire stations and government offices), and coin lockers (12, luggage storage at stations, not a parcel
network).

Vending machines are not dropped by name. The 163,299 dropped by category
are AllThePlaces' drink machines named only by brand (ダイドードリンコ,
サントリー, セブンティーンアイス), which would fill those brands' prefixes;
records named after the brand under another category (91) are the
companies' halls, bars, factories and museums (サントリー美術館, サントリー
ホール). The 156 records named 自動販売機 or 自販機 are mostly machines people
go to (日本最南端のコカコーラ自販機, レトロ自販機, 餃子 and だし道楽 machines,
自販機コーナー rest stops) and vending machine companies, and none of them
crowds a prefix.

### Category trust

pois-v1 gave the bonus on the category alone, and some datasets' categories
are wrong: Microsoft's Starbucks branches were `shopping_mall`, `park` and
`resort` and came before the records named スターバックス, and Meta's
ラーメン大学城北キャンパス, a restaurant, was the first `ラーメン` as a
university. Wikidata ids or OpenStreetMap tags would be better evidence of a
landmark; neither is in Overture's places. So pois-v2 measured how far each
dataset's category can be believed, from the name: Japanese names put the
kind of place last (金沢21世紀美術館, 大阪国際空港, 東京タワー), so a name that
ends in a word of its category (`pois.HEADS`: 駅 for a station, 館 for a
museum, ホテル or 旅館 for a hotel; an English word anywhere, Comfort Inn)
agrees with it. Release 2026-09-23.1, records at confidence 0.3 or more in
the landmark and facility tiers:

| Dataset | Landmarks | name agrees | Facilities | name agrees |
|---|---|---|---|---|
| Meta | 42,879 | 62% | 206,289 | 62% |
| Foursquare | 3,760 | 56% | 13,599 | 62% |
| Microsoft | 428 | 9% | 1,396 | 34% |
| AllThePlaces | 13 | 100% | 446 | 59% |

Reading samples of the rest: Meta's and Foursquare's landmarks whose names
do not agree are mostly real places named otherwise (高野カナート, SoLaDo原宿,
京王リトナード永福町, 札木停留場), and the same holds for their facilities.
Microsoft's are mostly showrooms (タカラスタンダード 福井ショールーム, LIXIL
姫路ショールーム as exhibition venues), photo booths and ATM booths as
`shopping_mall` (証明写真機 Photo ME, セブン銀行ATM), shops in a mall and
cram schools as universities; the few that agree are real (鴨川シーワールド,
新宿高島屋, 金沢21世紀美術館, 大阪国際空港), and its facilities that agree are
mostly real clinics, hotels and temples, those that do not mostly a mix of
hotels filed as `resort` and businesses (貸会議室, 結婚相談所 as event venues).
AllThePlaces' 13 landmarks are イオンモール・専門店街, real malls, but its
facilities that do not agree are
mostly `library` records that are universities and companies (Shizuoka Red
Cross Hospital, Mitsubishi Chemical Corporation); its hotels agree (Comfort
Inn, Super Hotel).

So (`pois.tier_bonus`):

- Meta's and Foursquare's categories earn the bonus (`CATEGORY_TRUSTED`).
- Any other dataset's record (Microsoft, AllThePlaces, PinMeTo, DAC) earns
  it only when its name agrees with the category and is not a shop's (next
  item): 36 of Microsoft's 428 landmarks and 472 of its 1,396 facilities,
  AllThePlaces' 13 malls and 261 of its 446 facilities.
- From every dataset, a name that is a shop's earns none: a branch, ending
  in 店, unless the category is a department store or mall (福岡空港店 as an
  airport, 東山動物園店 as a zoo, Meta's 酒店, liquor shops, as hotels), or a
  name with a word for food and drink unless the category is a museum
  (ラーメン大学城北キャンパス; ラーメン博物館 keeps it). That is 0.5% of
  Meta's landmarks and 1.1% of its facilities, 7% of Microsoft's.

What was left in pois-v2: Meta calls ユニクロ Kitte博多店 and ユニクロ 原宿
malls (a branch in a mall category was allowed), which the next section
deals with, and some hotels are named as branches (亀の井ホテル 福岡篠栗店)
and lose the bonus.

### Chains

A chain's branch is not a landmark, even when a dataset files it as a mall
or a department store. In pois-v2 Meta's ユニクロ Kitte博多店 and ユニクロ 原宿
(`shopping_mall`) came before every other ユニクロ, and a セブンーイレブン
named …博多駅前3丁目站 was sixth for `セブン`, because a mall earns the
landmark bonus. From pois-v3 (`"chains": true`; `pois.Chains`), a mall or
department store that is a chain's branch earns no landmark bonus.

Which brands are chains is read from the records' `brand` field, not from a
list of chain names kept by hand. A list cannot keep up with the chains a
dataset has (782 in Japan by the rule below), and it fails silently: a chain
nobody added keeps the bonus and nothing says so. The brand field is in the
data and moves with it. A brand is a chain when it is on 20 records or more
(`CHAIN_MIN`) and most of them are shops or restaurants (the taxonomy's
`shopping` and `food_and_drink`, `CHAIN_ROOTS`). That leaves out what Meta
also puts in the field, a page's parent organization: 北海道大学 理学部 is
the brand of 56 records, mostly faculties, 兵庫県立姫路東高等学校 of 144
schools, 京セラドーム大阪 of the dome. Taking every brand would have taken
the bonus from 1,388 landmarks, among them 597 universities, 138 museums and
97 stadiums (国立科学博物館, 京セラドーム, 北見工業大学).

Most branches filed as malls have no brand: ユニクロ 原宿 has none, and the
brand on Uniqlo's 703 records is the Latin `Uniqlo`. So a chain also has the
name its branches are written with, the longest prefix (of 3 characters or
more) that half of its records' names start with, folded (NFKC, case, no
spaces, dashes or middle dots, as セブン-イレブン, セブンーイレブン and
セブンイレブン are all written): ユニクロ for Uniqlo, セブンイレブン for
7-Eleven, スターバックス for Starbucks, イオン for イオン. A mall or department
store whose name starts with a chain's prefix is that chain's. One with a
chain in its brand field but not in its name is taken for a branch only when
named as one (below): on a mall the field is often a tenant's (アトレ川崎
under Lush, 飯田橋メトロピア and フレスポ中標津 under Uniqlo, Echika Fit Ginza
under Starbucks). Neither is looked at outside malls and department stores:
a chain's prefix is often the start of other names (コスモ, the fuel brand,
of コスモスクエア駅), and a chain's brand is on real museums it owns
(六花亭's 六花の森坂本直行記念館, ヤオコー川越美術館).

The exception is a mall or department store itself. A chain with at least
10% of its records malls or department stores (`CHAIN_STORES`) runs malls:
イオン (44% of 436), イトーヨーカドー, ダイエー, 平和堂, サンエー, 東急ハンズ,
タウンプラザかねひで, 7 of the 782. Its record keeps the bonus when the name
has no branch marker (`店`, `支店`, `号店`, `売場`, `ショップ`, `store`,
`shop`): イオンモール常滑, イオンタウン刈谷 and サンエー那覇メインプレイス keep it,
イオン江別店 and イトーヨーカドー川崎店 do not. A chain that does not run malls
keeps it only for a record named as a mall after the chain's name (a word of
`HEADS["shopping_mall"]` after the prefix: ニトリモール宮崎, ベルクスモール
足立花畑中央); ユニクロ 原宿 loses it. Department stores such as 高島屋,
三越 and 大丸 have no brand in the data and no chain prefix, and keep it.

In Japan, from release 2026-09-23.1: 423 malls and department stores lose
the bonus (イオン 193 of the 489 named after it, イトーヨーカドー 25, マルエツ
18, ダイエー 16, 平和堂 11, 東急ハンズ 11, ダイソー 8, 無印良品 6, ユニクロ 2…)
and about 400 chain-named ones keep it (イオン 296, サンエー 21). Reading
the 232 losers that are not イオン's, a handful are wrong: malls whose names
start like a chain's (ウエストコート姪浜 like the udon chain ウエスト,
フィール旭川, アップルヒル, サンキタ通り) and two department stores named as
branches with a tenant's brand (そごう徳島店 under Uniqlo, 福屋広島駅前店
under Sanrio).

| Query | pois-v2 | pois-v3 |
|---|---|---|
| `ユニクロ` | ユニクロ Kitte博多店 (1,897), ユニクロ 原宿 (1,792), then the records named ユニクロ (998) | the records named ユニクロ (998); the two branches drop to 897 and 792 |
| `セブン` | 5 malls named セブンパーク or セブンタウン, then セブンーイレブン博多区博多駅前3丁目站 (1,942) | the same malls, then セブンカルチャークラブ 綾瀬; the 7-Eleven is out of the first 8 |
| `スターバックス` | the records named スターバックス (AllThePlaces) | unchanged: no record named スターバックス had the landmark bonus (the name is a shop's, `EATERY`) |
| `イオン` | イオン (由利本荘市), イオンモール・専門店街, then a mix: 31 of the first 40 named …店 (イオン一関店, イオン小千谷店) | the same first, then 13 of 40 named …店: イオンモール四條畷, イオンモール大和, イオンタウン刈谷 |

The brand bonus (+0.25 for a brand Wikidata knows) stays, beside the chain
rule. It orders shops among shops (a ローソン before an unbranded shop of the
same confidence), and a branch that loses the landmark bonus keeps it as any
branch of its chain does (イオン's brand has a Wikidata id; Uniqlo's and
7-Eleven's have none). Taking it away would reorder every chain's shops
against unbranded ones, which nothing measured here asks for.

### Misplaced copies

Meta has records named after a landmark where someone checked in to it:
`仙台駅` is a `train_station` at 13 points, the highest-confidence one
(0.96) in さいたま市大宮区, the one at Sendai Station 0.77; `新大阪駅` at 16,
the highest (0.97) in 長岡京市; `羽田空港` an `airport` in 川越市, 松戸市,
岡山市, 加古川市 and 千代田区. Confidence cannot tell such a copy from the
place, and real namesakes are common (岡本駅 in 神戸市, 高松市 and 栃木県), so
pois-v2 left them. From pois-v3 (`"anchors": ["geonames"]`;
`pois.misplaced_copies`) another source says where the landmark is.

GeoNames is the anchor: its features in Japan other than populated places
and administrative divisions (stations `S.RSTN`, airports `S.AIRP`, museums,
towers, castles, parks, areas: 羽田空港 is `L.AREA`), by their current
names with no language, in English or Japanese, transliterations aside:
126,482 names. It has 9,194 stations in Japan, 9,131 with a Japanese name,
three of them 岡本駅. GeoNames is read, not indexed: the index stays
Overture's records and their credits, and `sources.lock.json` records the
GeoNames file under `anchors`. No GeoNames data reaches a POI answer, so
answers carry no GeoNames credit; this paragraph is where the POI ranking
acknowledges it, as GeoNames (geonames.org), CC BY 4.0.

Names are matched folded (`pois.anchor_key`): NFKC, case, ヶ as ケ, no
spaces, dots or hyphens, no leading JR, and for a station without its 駅,
站, Station or Eki, so that JR 仙台駅, 仙台站 and Sendai Station are one name
(and Ueno Eki and Ueno Station). A trailing part in parentheses is kept:
川崎駅 (秋田県), 大森駅 (北海道), 92 of the 298 records in the first row
below, are Wikipedia's titles for
namesakes (most of them closed stations GeoNames lacks), which a rule
dropping the parentheses took for copies. Universities, malls, department
stores and exhibition venues are left out: one name is many campuses or
branches.

For a landmark name GeoNames has, a record within 3 km of a feature of that
name (`CONFIRM_KM`) is the place; a record more than 5 km from every such
feature and from every record so confirmed (`COPY_KM`) is a copy, when the
name has at least two (`MIN_COPIES`). Records 3 to 5 km away, and within
5 km of a confirmed record, are left alone. Measured in release
2026-09-23.1, landmark records with the bonus:

| Rule | copies |
|---|---|
| more than 20 km, any number of copies | 298 |
| the same, parentheses kept, campuses and malls left out, a record confirmed near a feature | 163 |
| more than 20 km, at least two copies of the name | 99 |
| more than 5 km, at least two copies (pois-v3) | 137 |

Reading them: all 137 are copies, of 31 names, all from Meta (新大阪駅 15,
仙台駅 10, 広島駅 9, 羽田空港 7, 新千歳空港 7, 博多駅 7, 名古屋駅 7, 京都駅 7,
品川駅 5, 東京駅 5, Tokyo Disneyland 5…; 新大阪駅 in 平塚市, 新千歳空港 in
大田区, 両国国技館 in 渋谷区, 京都駅 in 豊中市). The records confirmed at
the same time are the places (名古屋駅 in 名古屋市中村区 0.0 km from the
feature, 東京駅 in 中央区, 新千歳空港 in 千歳市, 富士サファリパーク in 裾野市).
The names copied once (283 records at 5 km, 183 at 20 km) are not acted on:
reading the 85 found at 20 km by an earlier cut, about one in six is a real
place GeoNames knows only a namesake of (永山駅 in 多摩市, GeoNames having
旭川市's; 荒井駅 in 仙台市, 祇園駅 in 福岡市, 御厨駅 in 磐田市, opened in 2020,
三国ヶ丘駅 in 小郡市), or where GeoNames' point is off by 20 km or more
(道後山駅, 直別駅, 熊ヶ根駅); most of the rest are copies (首里城 in
豊島区, 那覇空港 in 大田区). Of the known cases: 10 of the 11 misplaced 仙台駅 (the other 6 km
off, near a confirmed one), 15 of 16 新大阪駅 (the 16th 3.5 km off; none is
at the station, where the records are named 新大阪駅 Shin-Osaka Station and
新大阪駅 20番線ホーム), all 7 misplaced 羽田空港, 5 of the 7 東京駅 more than
3 km away.

Names GeoNames does not have are left alone: 343 records of 228 such names
lie more than 20 km from the highest-confidence record of their name, but
the highest is often the copy (東京ディズニーシー's is in 堺市, 葛西臨海公園
水族館's in 佐倉市), and many are generic (1番線ホーム, メインスタンド).

A copy is kept and lowered, not dropped: it loses the landmark bonus (or a
facility's: the copies of an airport's or a natural feature's name below,
"Airports" and "Natural features") and gets the low tier's −0.25, so at 0.70 to 0.97 it ranks 450 to 720, below
shops of fair confidence, and is out of every list above. A record wrongly
taken for a copy, a namesake GeoNames lacks, still completes when typed in
full. None of the 137 read was one, but the rule's guard against it is only
`MIN_COPIES`.

### Stations

Overture has a station many times, and seldom where it is: Meta's pages
named after it where people checked in (above, "Misplaced copies"), its
exits and platforms (新宿駅 東南口, 新宿駅5・6番線ホーム待合室), and none
named 渋谷駅 at Shibuya Station. 国土数値情報's 鉄道データ (N02,
`sources/jp-ksj-n02`) is the registry: every passenger station of every
operator, at its platforms, with its lines; its 駅別乗降客数データ (S12) says
how many people use each. From pois-v6 (`"stations": "jp-ksj-n02"`;
`pois.Stations`) they are indexed beside Overture, and Overture's stations
are checked against them.

- **Its records** are N02's station groups, 9,046 (one per station name
  within 300 m, as N02 groups them), as train stations of the Overture
  taxonomy (`train_station`, so that the tiers, the payload's category and
  the Worker treat them as any station), at a confidence of 0.9
  (`STATION_CONFIDENCE`), plus 0.1 for every factor of ten of ridership
  above 1,000 a day (`RIDERSHIP`, `RIDERSHIP_FROM`; S12, every operator's
  together, 8,339 stations): 新宿駅 (2,713,386 a day) at 2,243, 上野駅
  (529,457) 2,172, 札幌駅 (172,084) 2,124, 上野幌駅 (4,516) 1,965, and a
  station without a number, or of fewer than 1,000 (3,796 of those with
  one), at 1,900, among Overture's landmarks of good confidence (東京タワー
  1,990, 上野の森美術館 1,994) rather than above them.
- **Lines were tried first**, at confidence 1 and 0.1 a line beyond the
  first, and tell a big station from a small one badly. A station of one
  line came before every landmark (`上野`: 上野駅, then 上野幌駅, 上野目駅 and
  上野尻駅, with 上野の森美術館 and 上野城 out of the first five); at
  confidence 0.9, a big station N02 gives one line fell below its city's
  landmarks: 札幌駅 (JR's 函館線; the subway's station is さっぽろ) was not in
  the first 15 for `札幌`, and 梅田駅 (御堂筋線) fifth for `梅田`. With
  ridership both are first. Lines are kept for the answer (below, "The
  payload").
- **Their names** are N02's with 駅, and without the operator N02 puts in
  front where another operator's station shares the rest
  (`OPERATOR_PREFIXES`: 京王永山駅 is also 永山駅, 小田急相模原駅 相模原駅,
  地下鉄成増駅 成増駅); not old provinces, which are part of the name
  (会津坂本 is not 坂本). Not their names without 駅: a prefix of 新宿駅 finds
  it anyway, and as names they made 公園駅, 800 km away, the exact match
  that came first for `公園` near Shibuya. In `dedupe` a station is kept
  over any other record of its name in its cell (Overture files
  陶磁資料館南駅, a Linimo station, as a museum, ranked above it); three are
  left out beside a station of the same name, the tram stops of 富山駅,
  横川駅 and 松山市駅.
- **Overture's station records** (a `train_station` or `metro_station`
  category, 15,550 in release 2026-09-23.1) are matched to N02's by name as
  anchors are (`anchor_key`: 駅, Station, Eki and a leading JR dropped). One
  within 3 km of a station of its name (`CONFIRM_KM`) is that station again
  and is left out: 7,228, the 新宿駅, 仙台駅 and 東京駅 records at the
  stations. One more than 5 km from every station of its name (`COPY_KM`)
  is a misplaced copy and is lowered, however many copies the name has:
  268 records of 187 names, 266 of them Meta's (新大阪駅 in 墨田区 and
  近江八幡市, 広島駅 in 藤沢市, 京都駅 in 豊中市, 新宿駅 in 練馬区), against
  137 of 31 names that GeoNames found in pois-v3 to pois-v5. GeoNames lacks
  namesakes N02 has, which is why a name copied once was left alone there;
  N02 has them all, so the guard is not needed here. The rest, between 3
  and 5 km, and names N02 does not have (新宿駅 東南口, 新大阪駅 20番線ホーム,
  Tokyo Station), are left as they were, and GeoNames is still the anchor
  for them and for every other landmark.
- **Names dressed up** (`loose_station_names`): 2,077 more of Overture's
  station records are a station's name with notes after it or a line or
  operator before it: 志津駅 (Shizu Sta.) (KS32), 丸ノ内線 新宿駅 (M08),
  南郷7丁目駅 (Nango 7-chome Sta.) T14, 門田屋敷停留場, 県庁前電停, 富山車站,
  阪急桜井駅. Without them, one within 1 km of a station of that name
  (`LOOSE_KM`) is that station again and is left out; none is lowered as
  a copy, the match being looser. The name with its notes is tried before
  the name without its operator, since 名鉄名古屋駅 is a station of its own.
  A note naming a railway is a closed one's station (飾磨駅 (国鉄),
  児島駅 (下津井電鉄), 3 km and 0.7 km from today's) and is kept, and so is
  what follows the name: 溝の口駅 西口, 上野駅11番線ホーム and
  大宮駅埼京線ホーム are an exit and platforms. Before this, 岡本駅 (Okamoto
  sta.) (HK11) came fourth for `岡本駅`, after N02's three.
- Reading the copies: nearly all are pages named after a big station far
  from it. The doubtful ones are named after a station where there is none
  today (Meta's 臼井駅 in 嘉麻市, 柳沢駅 in 六戸町), where lowering does no
  harm. Before `OPERATOR_PREFIXES`, Overture's 永山駅 in 多摩市 was taken
  for a copy of 旭川市's, N02 having it only as 京王永山 and 小田急永山; with
  the prefixes it is the same station as those, and left out, and 永山駅
  finds all three.
- **Cities**: a station's `city` is the municipality its point is in, by
  国土数値情報's 行政区域データ (N03, 1 January 2026), as Overture writes a
  locality (神戸市東灘区, 上北郡六戸町); 9,045 of 9,046 (not 大井競馬場前駅,
  over a canal). The three 岡本駅 are 宇都宮市's, 神戸市東灘区's and
  高松市's. Of 6,806 stations whose Overture record within 500 m had a
  Japanese locality, 238 disagree, at municipal boundaries, and N03 is the
  one that matches where the station is (井の頭公園駅 in 三鷹市, 桜上水駅 in
  世田谷区, 浜松市's wards renamed in 2024).
- **Credits**: a station's codes are `n` (N02), `j` (S12) when its rank
  used S12's number, and `g` (N03) when its city came from it, in that
  order; an answer of stations alone carries 国土数値情報's credits and not
  Overture's.

What changed, first results of `types=poi` without `near=`, from files on
disk, as the Worker answers POIs (`scripts/compare-builds.ts --before
current --exact-ratio 0.8 --spread-stations`; pois-v5 against pois-v6, 31
queries, 26 first results changed):

| Query | pois-v5 | pois-v6 |
|---|---|---|
| `渋谷` | 渋谷区立松濤美術館 | 渋谷駅, then the same museum and malls |
| `新宿` | 新宿御苑前駅 | 新宿駅, 新宿歴史博物館, 新宿三丁目駅, 新宿ミロード, 西武新宿駅 |
| `新宿駅` | 新宿駅 in 練馬区 (a copy), then exits | 新宿駅, 西武新宿駅, then exits |
| `東京` | 東京ミッドタウン日比谷 | 東京駅, 東京ミッドタウン日比谷, 東京テレポート駅, 東京ジョイポリス |
| `東京駅` | five records named 東京駅, in 中央区, 台東区, 千代田区 | 東京駅, one of Overture's 3 to 5 km off, 東京駅 (京葉線) |
| `仙台駅` | three records named 仙台駅, one in 太白区 | 仙台駅 |
| `上野` | 上野マルイ | 上野駅, 上野マルイ, 京成上野駅, 上野城, 上野御徒町駅 |
| `札幌`, `梅田` | 札幌国際大学, 梅田つるんつるん | 札幌駅, 梅田駅 |
| `横浜`, `京都`, `博多`, `名古屋`, `大宮`, `品川`, `池袋` | a mall, a museum, a street or a minor historic site | the station |
| `岡本駅` | 高松市's, 神戸市's | the three: 神戸市's (阪急), 宇都宮市's, 高松市's |
| `永山駅` | 旭川市's, 多摩市's | 旭川市's, 京王永山駅, 小田急永山駅 |
| `東京タ`, `セブン`, `スタバ`, `shinjuku`, `tokyo station` | | unchanged |

**Spread out.** Ranked alone, busy stations come before every landmark of
their prefix: `上野` was 上野駅, 京成上野駅, 上野御徒町駅, 上野広小路駅 and
上野毛駅, and `東京` 東京駅 and four stations of one line. Ranks cannot fix
it: a station's comes from ridership and a landmark's from Overture's
confidence, which is near 0.99 for most of them, and lowering stations to
let landmarks through put 札幌駅 below fifteen (above, "lines"). So the
Worker spreads them out (`packages/whereabouts/src/complete.ts`, `spreadStations`): after the
leading exact matches and the first result, 国土数値情報's stations take
every other place, each kind in its own order, and when one runs out the
other follows. Overture's station records are not spread (渋谷駅地下 and
品川駅東口 would take the stations' turns above shops that outrank them),
and a query ending in 駅, えき or station, which asks for stations, is
answered by rank. The manifest names the stations' source
(`"pois_stations": "jp-ksj-n02"`), whose ids tell a station from the rest;
a collection without it (pois-v5) is answered as before. To have both kinds
to alternate, twice the limit is looked up and the list is cut after: over every prefix of the 31 queries
(89 keystrokes, `scripts/measure-cost.ts --spread-stations`), 15.6 range
reads at the mean (p99 39), against 10.7 (p99 21), in the same round trips
(2.8); 1.5 times the limit read 13.3 but ran out of landmarks (`上野`'s
fourth was the minor historic site 上野, 1,075, rather than 上野城). The
reads are of 64 KiB chunks, which the edge cache keeps.

`near=` is unchanged over api.md "Near a point"'s 140 pairs
(`scripts/measure-near.ts --spread-stations`: 113 first results within
2 km and 68 nearest first, as with pois-v5, and 127 nearest in the first
ten, against 125). Of the ten famous places, 9 are first, against 8.

Left for later: a station longer than 300 m is two groups
(東京駅's 京葉線 platforms, 池袋駅's 副都心線); English names (`tokyo
station`) still find Overture's records only; ridership is each operator's
latest year with data (2024 for 7,738 stations, older for the rest);
and an N02 id is not stable across editions (`sources/jp-ksj-n02/README.md`).

### Schools and public offices

`"facilities": ["jp-ksj-facilities"]` adds 国土数値情報's schools (P29-23,
56,807, kindergartens to universities, a record per campus) and municipal
offices and public halls (P05-22, 79,532), CC BY 4.0, as
[their README](../sources/jp-ksj-facilities/README.md) says.

- **Categories**: their own codes map to Overture's nodes
  (`FACILITY_KINDS`): 小学校 `elementary_school`, 中学校 `middle_school`, 高等学校
  `high_school`, 幼稚園 and 認定こども園 `preschool`, 大学, 短期大学 and 高専
  `college_university` (a landmark, as Overture's universities are), 専修学校
  `vocational_and_technical_school`, 各種学校 `specialty_school`, the rest of
  the schools `school`; 本庁 and 支所 `town_hall` (a facility), other
  offices `government_office`, 公民館 and 集会施設 `community_center`. Their
  codes `e` and `c` are trusted for their category (`CATEGORY_TRUSTED`), and
  their confidence is a station's, 0.9 (`FACILITY_CONFIDENCE`).
- **Names**: a public school's official name has its establisher in front
  (港区立南山小学校), which nobody types, and all in kanji, so no tail of it
  starts at 南山 ("Names from the middle"). `normalize` names 35,534
  schools without it too (南山小学校), as a second main name.
- **Overture's records of them**: one whose name, folded as `dedupe_key`
  folds it, is a name of a facility within 1 km (`FACILITY_KM`) is that
  facility again and is left out, whatever its category: 35,901, mostly
  schools (12,352 `elementary_school`, 6,758 `high_school`, 3,668
  `preschool`), town halls (1,411) and community centres (1,746), and a few
  filed otherwise (的場池体育館 as a `baseball_field`). In `dedupe`, a
  facility is kept over another record of its name in its cell, as a
  station is. Records named otherwise stay (東京大学総合研究博物館,
  札幌市役所 展望回廊).
- What changed: `開成高等学校` finds 開成高等学校 in 荒川区 first, which came
  after five other 開成 schools; `札幌市役所` finds the city hall first;
  `南山小学校` finds the four of that name. `東京`, `上野` and `新宿` are
  unchanged. `公民館` is now a list of halls named just that, a city apart.

### Airports

GeoNames' 133 airports in Japan (S.AIRP) are a facilities source too
(`"source_categories"`, with its natural features below): Overture 2026-11-18.0
lost its own 羽田空港, and copies of 成田空港 filed in 千歳市 outranked the
one at Narita. An airport is shown by its first Japanese name in kanji or
kana (東京国際空港 for Tokyo International Airport), found by all of them and
without 国際 (成田空港), and is a landmark at 0.9. Another source's record of
an airport's name within 1 km is the airport again and left out; one more
than 5 km from every airport of its name is a misplaced copy and lowered
(`FACILITY_COPIES`, airports alone: schools' and halls' names repeat from
town to town). GeoNames gives no municipality, so the build finds the one
the point is in from N03's areas (`"cities"`, through
`sources/jp-ksj-n02/normalize.py`), 132 of 133, and credits N03 for it.

### Natural features

GeoNames' mountains, rivers, lakes, islands, waterfalls, hot springs and
beaches in Japan are landmarks of the facilities source too, as Overture's
nodes for them (`FACILITY_KINDS`, `NATURAL_FEATURES`): T.MT, T.PK, T.VLC,
T.HLL, T.MTS, T.PLAT and T.PASS as mountains, H.STM as rivers, H.LK, H.LKS,
H.PND, H.RSV and H.LGN as lakes, T.ISL and T.ISLS as islands, H.FLLS, H.SPNT
and T.BCH. Capes, bays, shoals and rocks are left out: Overture has no node
for them, and they are many and seldom asked for.

Before them, measured in Overture 2026-11-18.0, Japan's natural features
were Overture's alone, which has them as Meta's pages: 8,194 mountains,
4,632 rivers and 1,938 lakes, scattered where people checked in. 富士山 is a
mountain at about 30 points, in 渋谷区, 大阪市 and 栃木県 among them, and the
summit's at 0.39 confidence. A mountain was a facility at 0.5 below a
landmark, and a river in no tier, so 富士山 typed in full found
富士山レーダードーム館 and 富士山駅 first and no mountain at all, and 利根川 not
the river. From GeoNames' points they are found where they are, and the
pages of their names are no longer what comes first.

A feature with no Japanese name is left out: Japan's POIs are found by
Japanese names. Of 14,550 in GeoNames (2026-11-24), 2,479 had none, the
best known among them, from its older records in Latin script alone:
琵琶湖 is Biwa-ko and Lake Biwa, 利根川 Tone-gawa, 槍ヶ岳 Yariga-take. So
Wikidata's names are added to them (below), and 1,696 are left out.

Namesakes come in order of how well known they are: a natural feature's
confidence is 0.75, and 0.07 more for every factor of ten of the Wikipedia
articles Wikidata counts for it, to 0.95 (`NATURAL_CONFIDENCE`). GeoNames
has 高尾山 at nine places, and 八王子市's (23 articles) came after five
others of one rank; it is first now, at 0.85 against 0.77.

A record of another source of a natural feature's name more than 5 km from
every feature of that name, and that is no natural feature itself, is a
misplaced copy and lowered (`Facilities.natural`): Meta's 華厳の滝, a
historic site in 日光市's town 10 km from the falls, came first, since its
name is the query and the falls are shown as 華厳滝 (packages/whereabouts/src/complete.ts puts the
places shown under the very name typed first). One that is a natural
feature is left alone, since GeoNames lacks namesakes (高尾山 in 徳島県).

What changed, by `scripts/check-pois.ts`: 富士山, 琵琶湖, 利根川, 華厳の滝,
槍ヶ岳, 四万十川 and 高尾山 find the feature first, at its point. 東京,
上野, 新宿駅 and the airports are unchanged. Still missing: GeoNames has no
hot spring 草津温泉 (H.SPNT), so Overture's onsen pages of the name come
first, the first in 山梨県.

### Japanese names from Wikidata

`sources/wikidata-geonames` asks Wikidata's query service once for every
item in Japan with a GeoNames ID (P1566), with its Japanese label, aliases
and Wikipedia articles (sitelinks): 15,795 rows (2026-11-24). Its records are
names alone, under the GeoNames ids, and the index adds them to the GeoNames
records of the same id (`"names": {"wikidata-geonames": "geonames"}`): 1,484
records were given names they lacked. The aliases kept are those that name
the feature as its label does (華厳の滝 for 華厳滝, びわ湖 and びわこ for 琵琶湖),
not epithets (近畿の水瓶). Wikidata is CC0 1.0; a record it named is credited
to it anyway, as `q` beside GeoNames' `x`.

### Restaurants from permits

`"supplements": ["jp-mhlw-food"]` adds restaurants from 厚生労働省's food
business permits (食品衛生申請等システム's open data, 2026-10; 210,249 after
`normalize` leaves out stalls, kitchen cars, residents' and staff kitchens,
closed and expired permits and those without a name or a point; the
license, and why we read it as PDL1.0, in
[its README](../sources/jp-mhlw-food/README.md#license-and-how-we-decided-it)).
A supplements source is listed last, and adds only what the others lack.

- **Where another source has it, it is left out** (`Supplements`): a place
  of any source within 300 m (`SUPPLEMENT_KM`) whose name, folded without
  legal forms, spaces and punctuation, is the permit's, or holds it or is
  held by it from three characters (`SUPPLEMENT_CONTAINS`: 麺場 田所商店
  関内店 and 田所商店 関内店; not 炉ばた and 炉ばた 大将). 79,776 are left out
  this way, and 130,295 added. Overture's record is the one kept, with its
  category and its sources.
- **Categories** by 業態 (`SUPPLEMENT_KINDS`, the first pattern that
  matches): 居酒屋 and 焼鳥 `sake_bar`, スナック and バー `bar`, カフェ and 喫茶
  `cafe`, ラーメン, そば, 寿司, 焼肉, 和食 `japanese_restaurant`, and
  `restaurant` for the rest and for the 72,684 with no 業態. None is in a
  tier.
- **Ranked at 0.85** (`SUPPLEMENT_CONFIDENCE`), below a station's or a
  facility's 0.9 and Overture's shops of good confidence: a permit says a
  restaurant is open, not that anyone knows it. `東京`, `上野`, `スタバ`,
  `コメダ`, and `居酒屋`, `ラーメン` and `カフェ` near 渋谷 answer as before;
  what is added is found by its name (136 of 200 random permits, the rest
  being those Overture has) and near its point.
- **Cost**: `JP.mokuji` grows by 15 MB to 333 MiB and `JP.near.mokuji` by 22
  MB to 410 MiB; 22.1 range reads a keystroke against 21.7, in 3.1 round
  trips against 2.9.
- **Monthly**: the permits are made on the 15th, and a closed or
  now-private one leaves the next month's files, so the index is rebuilt
  with them each month, which is what the source's `update` says.

### The near index

A POI file completes a prefix with the best-ranked POIs in the whole
country: `セブン` has 24,580 matches, and none of the first ten is near
whoever typed it. `"near": {"precisions": [5, 6]}` (from pois-v4) builds a
second file per country, `JP.near.mokuji`, that completes a prefix within a
geohash cell, as mokuji's reverse-geocoding demo (`demo/reverse`) makes
cells terms:

- The same documents as `JP.mokuji` (a POI's main names, and its other names
  at a quarter of its rank), the same payload, but every name is a term
  keyed by the cell the POI is in at each precision:
  `xn76f:セブン-イレブン 渋谷店` and `xn76fg:セブン-イレブン 渋谷店`. A reader
  completes `<cell>:<what was typed>` for the cells around a point
  ([Near a point](api.md#near-a-point)).
- Documents are numbered by the coarsest cell, then by rank, highest first.
  A term is one cell's, so its postings are still in rank order and a
  completion list is still the cell's best; a cell of the finer precision
  lies inside one of the coarsest, so the same holds for its terms (numbering
  by the finer cell would not: a coarse cell's list would be its first fine
  cell's documents). A cell's documents are neighbours, so its payload is
  compressed better (148 MB for the same payloads that take 169 MB in
  `JP.mokuji`).
- The file is listed in the manifest under `pois_near`, by country, with its
  precisions, not as a segment: its documents are the segment's again, and a
  reader completing a prefix must not meet `xn76f:…` terms. For the same
  reason it is not in `JP.mokuji`: there `xn` would complete to cells. The
  file's metadata says how its terms are made (`near_precisions=5,6`,
  `near_separator=:`), as the reverse demo records its precisions, and the
  Worker reads them from there.
- From pois-v5 the manifest entry also says where the file has POIs:
  `"cover": {"precision": 3, "cells": ["wsr", "wu2", …]}`, the geohash cells
  of `near.cover_precision` characters (3 unless set; no finer than the
  coarsest of the precisions) that its documents are in. Before looking a
  point up, the Worker checks whether any cell it would look in, at any
  precision, lies within a listed cell (`nearCovers` in `packages/whereabouts/src/complete.ts`),
  and skips the file, without opening it, when none does. Every document is
  in a listed cell, so a skip never loses a result: it is not a bounding box,
  which for Japan (24.0° to 45.5° N, 122.9° to 154.0° E, 与那国 to 南鳥島)
  would take in Seoul, Busan and Vladivostok, but the cells themselves, and
  a point by the edge whose cells reach into a listed one is looked up. The
  area is in the manifest, not the file's metadata, so that deciding costs
  no read and an isolate never opens the file for a point outside it.

  For Japan, cells of 3 characters (1.4° by 1.4°, 156 km at the equator)
  are 66, 1.2 KB of the manifest's 1.8 KB as it is written (one cell a
  line); of 2 they would be 10, which would not tell Seoul (`wy`) from
  Tsushima; of 4, 979, about 15 KB, which would skip more of the sea around
  Japan but no city. A manifest without
  `cover` (pois-v4) is looked up as before. Measured from files on disk,
  `セブン` near Seoul or Paris read 29 times with pois-v4 and 21 with
  pois-v5, as many as without `near=` (東京タワ 20 and 12, `s` 19 and 11):
  the eight cells' dictionary blocks. In Japan nothing changes: the 140
  pairs read 42.8 times a keystroke at the mean, against 43.0 with pois-v4.

**Keys and the tokenizer.** `name-list` normalizes a whole term (NFKC,
lowercase, white space as one space), and the Worker builds a key from a
query as `<cell>:` + the query normalized by the file's own tokenizer. The two
agree because the cell is lowercase base32 and the separator is ASCII, which
NFKC and lowercasing leave alone, and because `pois.near_key` normalizes the
name before putting the cell in front of it, with the same three steps
(`pois.name_list`, matching mokuji.js's `nameList`): a name starting with a
full-width space would otherwise keep a space after the colon, where the
query has none. The separator is not a space for the same reason. The cell
is computed the same way on both sides, by halving intervals
(`pipeline/geohash.py`, `packages/whereabouts/src/geohash.ts`; checked equal on 100,000 points).
No change to mokuji or its reader is needed: a key is a prefix like any
other, looked up with `MokujiCollection.liveIn`.

**Choosing the cells.** Built from the same records as pois-v3 with each
choice of precisions, and queried as api.md "Near a point" describes, over
its 140 pairs of place and prefix (`scripts/measure-near.ts`); "quarter" is
a cell and the three beside the point's quarter of it, "around" a cell and
the eight around it:

| precisions | `JP.near.mokuji` | terms | looked up | reads / keystroke | first within 2 km (of 114) | nearest in the first ten (of 140) |
|---|---|---|---|---|---|---|
| 5 | 199.9 MB | 2,939,098 | around, 9 | 48.0 | 113 | 94 |
| 5 | | | quarter, 4 | 29.3 | 113 | 94 |
| 6 | 201.0 MB | 2,939,098 | around, 9 | 37.1 | 111 | 117 |
| 6 | | | quarter, 4 | 26.6 | 109 | 117 |
| 5 and 6 (pois-v4) | 250.5 MB | 5,878,196 | around, 18 | 71.2 | 113 | 125 |
| 5 and 6 (pois-v4) | | | quarter, 8 | 43.0 | 113 | 125 |

Cells of 5 characters (4.9 by 4.0 km in Tokyo) hold hundreds of a chain's
branches, and a cell's first ten by rank are anywhere in it; cells of 6
(0.6 by 1.0 km) find nothing for a prefix in much of the country outside
towns. Both levels cost 50 MB more than either alone, a second term per
name (the payload, 148 MB, is the same). Precision 7 was not built: its
cells (150 m) would hold one or two POIs of a prefix, and a reader would
need more of them to reach as far. The file was also built with a lower
completions threshold (128 terms rather than 1,024; 250.6 MB, the same
reads) and with payload blocks of 64 rather than 256 (267.7 MB, 49.6 reads).

### The payload

**The payload** is the place payload with the population empty and no
wikidata column, then three columns, from pois-v6 a fourth, and from pois-v7
a fifth:

```
names ⇥ display ⇥ lon ⇥ lat ⇥ (empty) ⇥ rank ⇥ id ⇥ labels ⇥ category ⇥ city ⇥ codes ⇥ lines ⇥ wikidata
```

`category` is the taxonomy's primary category, `city` the address's
locality (or region), and `codes` the record's attribution codes. `lines`
is a station's lines, U+001F between them, each its name and its operator
with U+001E between (`山手線␞東日本旅客鉄道␟京王線␞京王電鉄`), and empty for
any other POI. `wikidata` is a GeoNames record's Wikidata item id, as in a
place payload, and empty for a record of any other source; a Worker from
before pois-v7 ignores it, so this one must be deployed first, as for v4
(above): its answers from pois-v7 would otherwise be cached without
`wikidata`. Ten columns or more tell a POI payload from a
place payload (at most eight, or nine in a code file or the planet), so the
Worker's completion code reads both. A Worker from before pois-v6 takes an eleven-column
payload for a place's and loses its category, city and codes, so it must
be deployed first.

`id` is the GERS id, `overture-places:<uuid>`, in pois-v1. From pois-v2
(`compact_ids`) it is the UUID's 16 bytes in unpadded base64url (RFC 4648
§5), 22 characters: `Le2VOunNRaO3_vh8pd_iiA` for
`overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288`. A payload is UTF-8
text split on tabs, with names split on U+001F, so the id has to be text
without either; base64url is ASCII letters, digits, `-` and `_`, and has no
colon. The file's metadata names what was left out, `id_prefix` in `attrs`
(`mokuji build --meta id_prefix=overture-places:`), and the Worker writes the
id out again (`packages/whereabouts/src/complete.ts`, `expandId`), so the API's `source` is what
it was. The version is told by the id itself, not by a column count: an id
with a colon is written out (pois-v1, every place file), one of 22 base64url
characters in a file with `id_prefix` is compact. A file without `id_prefix`
is read as it is.

**Per-record attribution.** Overture gathers datasets under three licenses,
and says per record which (`sources`). The credit a response carries should be
that of what it returns, not of every dataset in the file: a result from Meta
needs no Foursquare NOTICE. So:

- `source.json` lists the source's datasets under `datasets`, each with a
  one-letter code: `o` Overture (its own confidence, on every record), `m`
  Meta, `s` Microsoft, `p` PinMeTo, `k` Krick, `r` RenderSEO, `d` DAC, `b`
  BrightQuery (CDLA-Permissive-2.0), `f` Foursquare (Apache-2.0), `a`
  AllThePlaces (CC0-1.0); and from pois-v6 `n`, 国土数値情報 N02, `j`, its
  S12, and `g`, its N03 (CC-BY-4.0).
- A record's `codes` column is its datasets' codes, sorted to pois-v5
  (`mo`, `fo`, `ao`) and from pois-v6 in the order its source lists them
  (`om`, `of`, `oa`, `njg`), the order a reader credits them in: a file's
  metadata keeps its keys sorted, so it cannot carry an order of its own. A record from a dataset not listed, or under another license than
  listed, is left out and counted, so that nothing is published without its
  credit (none in release 2026-09-23.1).
- The file's metadata carries each code's credit and license in `attrs`
  (SPEC.md §6; `mokuji build --meta attribution.f=…`, `license.f=…`,
  `notice.f=…`), so the credits travel with the file and a reader needs
  nothing else. The file's own `attribution` and `license` are all of them,
  for a reader that does not look at the codes (mokuji.js, the CLI).
- The Worker answers with the credit of each code among the results it
  returns, Overture's first, and their licenses (`src/dataset.ts`,
  `poiCredits`). Every Overture record has `o`; from pois-v6 a station of
  N02 has `n` (and `j`), and an answer of stations alone carries
  国土数値情報's credits and not Overture's. Foursquare's credit names its NOTICE, which api.md
  links as Foursquare asks of an API.

SPEC.md §6 suggests keeping sources that are credited differently in separate
files. That would be three files of Japan, and every query would read all
three; a record's credit is one more short column instead. All three licenses
are in the `permissive` family, and CI checks every dataset's license against
the index's family as it does the source's.

pois-v1, from release 2026-09-23.1 on an M-series Mac: `build.py` took
2 to 2.5 minutes (1:45 reading the records twice, for `dedupe`; 20 to 40
seconds for the sort and `mokuji build`), peaking at 625 MB in Python and
2.6 to 3.6 GB in `mokuji build`. `JP.mokuji` is 2,837,470 documents of 2,616,522 POIs, 222.9 MB
(213 MiB), against 8.9 MB for Japan's places. Of that, category, city and
codes take 29.6 MB (15%; city alone 16.0 MB), labels 0.3 MB, and the id
73.9 MB (33%): a GERS id is a random UUID, which does not compress, and the
`overture-places:` prefix only 2.4 MB of it. The id is what the response's
`source` is and what tells a POI's two documents apart; leaving it out of
the payload would need another way to do both. 2,485,323 POIs have a city,
77,168 a `ja` label and 61,680 an `en` one (AllThePlaces' only).

pois-v2, from the same release and records: `build.py` took 1:54, peaking at
624 MB in Python and 2.9 GB in `mokuji build`. `JP.mokuji` is 2,837,471
documents of 2,616,522 POIs, 207.2 MB (198 MiB), 15.7 MB (7.0%) less than
pois-v1, all of it the compact id. Building pois-v2's corpus with the id
written other ways, everything else the same:

| id column | `JP.mokuji` | the id's share |
|---|---|---|
| `overture-places:<uuid>` (pois-v1) | 222.9 MB | 73.9 MB, 26.0 bytes a document |
| the UUID in 32 hex digits | 212.9 MB | 63.9 MB, 22.5 bytes |
| base64url, 22 characters (pois-v2) | 207.2 MB | 58.2 MB, 20.5 bytes |
| none | 149.0 MB | |

The saving is a fifth of the id's cost, not the 58% the text shrinks by:
deflate's Huffman stage had already coded each hex digit in about 4 bits, so
the 36 characters of a UUID cost little more than its 16 bytes, and a random
UUID cannot cost less than 16 bytes in any text form (45.4 MB for 2.84
million documents). What is left above that, 12.8 MB, is base64url's
characters sharing one Huffman table with the names and coordinates. The
other way down is fewer ids: a POI's second document repeats the id
(220,949 of them), and an id kept apart from the payload would need a lookup
of its own. Range reads per keystroke did not change (10.5 at the mean,
against 10.7).

pois-v3, from the same release and records, with GeoNames' records of
2026-09-28 as anchors: `build.py` took about 2:30, of which the first pass
(dedupe, chains, misplaced copies, and reading GeoNames' Japanese features
out of its 562 MB file) 48 seconds. `JP.mokuji` is the same 2,837,471
documents, 207,169,565 bytes, 7.9 KB more than pois-v2: only ranks changed.
Over the same 102 keystrokes, 10.65 range reads at the mean (p50 11, p99 22)
and 2.58 round trips, against 10.49 and 2.55 for pois-v2 measured in the
same run.

pois-v4, from the same records and anchors, with `"near": {"precisions":
[5, 6]}`: `build.py` took 3:44 on a machine shared with other builds, of
which 39 seconds for the near file's sort and `mokuji build`; peaks of 628
MB in Python and 2.7 GB in `mokuji build`. `JP.mokuji` is byte for byte
pois-v3's. `JP.near.mokuji` is 250,474,301 bytes (239 MiB, under Wrangler's
300 MiB): 2,837,471 documents, 5,878,196 terms; term blocks 62.1 MB,
postings 39.9 MB, payload 148.3 MB, resident set about 240 KB.

pois-v5, from the same records and anchors, with `exclude_names` and the
near file's `cover`: `build.py` took 4:38 (3:32 writing the corpora, on a
machine shared with other work), peaks of 695 MB in Python and 3.1 GB in
`mokuji build`. 2,614,604 POIs kept, 1,918 fewer than pois-v4: 1,855 named
as ATMs and 63 as parcel lockers.
`JP.mokuji` is 2,835,540 documents, 207,014,627 bytes; `JP.near.mokuji`
5,874,334 terms, 250,130,431 bytes; `cover` lists 66 cells.

pois-v6, from the same Overture records and anchors, with N02-25's 9,046
stations, S12-25's ridership and N03-2026's municipalities: `build.py` took
3:34 (2:39 writing the corpora), peaks of 787 MB in Python and 3.2 GB in
`mokuji build`. 2,616,216 POIs kept: 9,043 stations, 7,228 of Overture's
station records fewer. `JP.mokuji` is 2,837,148 documents, 207,258,182
bytes; `JP.near.mokuji` 5,877,772 terms, 250,426,170 bytes; `cover` lists
66 cells.

pois-v6 was rebuilt in place a fourth time, adding the restaurants from
permits ("Restaurants from permits"): 6:21, 2,844,825 POIs kept, 130,295
of them permits, 79,776 permits left out as places another source has;
`JP.mokuji` 349,637,456 bytes, `JP.near.mokuji` 429,908,173 bytes.
Before that, it was rebuilt a third time, adding the schools and public
offices ("Schools and public offices"): 5:03, 2,714,584 POIs kept (9,043
stations, 136,305 schools and offices), 35,901 of Overture's records left
out as one of them; `JP.mokuji` 334,671,967 bytes, `JP.near.mokuji`
407,615,362 bytes. Before that it was rebuilt a second time, with the tails of names
("Names from the middle"): 5:17, 3,108,417 tails, 4,323,915 documents in
`JP.mokuji`, 331,078,455 bytes; `JP.near.mokuji` 12,090,344 terms,
398,689,853 bytes. Before that, it was rebuilt in place (operations.md, "Data"),
from the same records,
leaving out Overture's station records named with notes, a line or an
operator (`loose_station_names`), on 2026-11-21: 3:43
(2:44 writing the corpora), peaks of 817 MB in Python. 2,614,140 POIs
kept, 2,076 fewer than the first build, 9,305 of Overture's station records left
out in all. `JP.mokuji` is 2,835,071 documents, 207,096,906 bytes;
`JP.near.mokuji` 5,873,618 terms, 250,246,418 bytes. Of 12 station
queries none changes its first result; those notes no longer follow
the station (岡本駅 (Okamoto sta.) (HK11), 志津駅 (Shizu Sta.) (KS32),
門田屋敷停留場), and exits and platforms stay (溝の口駅 西口).

## What a build publishes

Each build lives under its own prefix in the `reearth-places` bucket, and
one no reader relies on yet may be rebuilt in place (operations.md, "Data"):

```
v<N>/
  manifest.json          mokuji collection manifest (MANIFEST.md)
  *.mokuji               index segments
  iata.mokuji            code file, listed under places_codes
  planet.mokuji          every shard's documents, listed under places_planet
  countries/<code>.mokuji  one country's documents, listed under places_countries
  near.mokuji            the populated places keyed by geohash cell, listed under places_near
  <code>.near.mokuji     a POI file's names keyed by geohash cell, listed under pois_near
  sources.lock.json      what was read
  attribution.json       credits for the sources this build used
  sources/<id>.ndjson.gz normalized records, kept so the build can be reproduced
```

The records are the gzipped NDJSON `normalize` wrote, not a tarball: one file
per source is all there is, and gzip is in every standard library. `normalize`
writes the gzip header without a name or time, so the same records hash the
same.

`sources.lock.json` records every file fetched, the tools, and what the build
counted:

```json
{
  "index": "places-world",
  "built_at": "2026-10-01T00:40:00Z",
  "pipeline": { "commit": "…", "dirty": true },
  "mokuji": { "repo": "https://github.com/reearth/mokuji", "version": "0.4.0", "commit": "b2101be…" },
  "files": [
    {
      "source": "geonames",
      "url": "https://download.geonames.org/export/dump/allCountries.zip",
      "file": "allCountries.zip",
      "retrieved_at": "2026-09-30T04:12:00Z",
      "sha256": "…",
      "bytes": 421999851,
      "upstream_version": null,
      "last_modified": "Wed, 30 Sep 2026 02:05:00 GMT"
    }
  ],
  "records": [{ "source": "geonames", "file": "sources/geonames.ndjson.gz", "sha256": "…", "bytes": 0, "count": 13472207 }],
  "counts": { "records": 13472207, "kept": 12848384 },
  "segments": { "AS": { "documents": 4168376, "bytes": 0 } }
}
```

A file reused from an earlier download (`fetch.py --from`) has the time it was
written as `retrieved_at`, no `last_modified`, and, when only the unzipped
text was kept, that text as `file` with a `note` saying so.

`attribution.json` is generated from `source.json` of the sources actually
used, as Mapterhorn's `attribution.py` does, and is what a credits page reads.

## Adding a source

`CONTRIBUTING.md` spells this out. In short:

1. Check the license against the policy (below). If it fails, add the source to
   `EXCLUDED.md` with the reason instead, so nobody evaluates it twice.
2. Add `sources/<id>/` with `source.json`, `LICENSE.pdf`, `README.md`,
   `fetch.py`, `normalize.py` and `sample.ndjson`.
3. Run `fetch` and `normalize` locally and attach the record count and a few
   sample records to the pull request.
4. Optionally add the source to an index definition. That can also be a
   separate pull request by a maintainer.

CI (`scripts/validate.py`) checks `source.json`, the index definitions and the
sample records against their schemas, that `LICENSE.pdf` is a PDF, and the
license family rule for every index definition. It also checks that the fetch
URLs answer, but reports a failure there without failing the job, since an
upstream outage is not the pull request's fault.

## License policy

A source is accepted when using its data does not get in the way of the
people who use Whereabouts: they should be able to put results in any application,
commercial or not, with a credit line as the only obligation.

| Accepted | Accepted in a separate `odbl` index | Not accepted |
|---|---|---|
| CC0, CC-BY-4.0, Apache-2.0, CDLA-Permissive-2.0, 政府標準利用規約 (Japanese Government Standard Terms of Use) version 2.0, 公共データ利用規約 version 1.0 after a check | ODbL | non-commercial, no-derivatives, revocable licenses, no license |

- **政府標準利用規約 2.0** is written to be compatible with CC BY 4.0, which
  covers most Japanese government data (ABR, 国土数値情報, e-Stat boundaries).
  Its `source.json` uses the attribution string that the terms require, and
  sources under version 1.0 or under ministry-specific terms are checked one
  by one before they are accepted.
- **公共データ利用規約 第1.0版 (PDL1.0)** is accepted as
  `LicenseRef-JP-PDL-1.0` where a source's terms put its data under it and
  nothing else of the terms restricts it, checked for that source: so far
  厚生労働省's food business permits, whose site also has a clause against
  commercial reuse of its articles and images
  ([the reasoning and the pages](../sources/jp-mhlw-food/README.md#license-and-how-we-decided-it)),
  and デジタル庁's Address Base Registry, whose terms have no such clause
  ([jp-abr](../sources/jp-abr/README.md#license)).
- **Japan Post's postal code data** claims no copyright and may be freely
  distributed, in no license's words: `LicenseRef-JP-JapanPost-ZipCode`
  ([jp-postal](../sources/jp-postal/README.md#license)).
- **ODbL** (OpenStreetMap, Overture Divisions and Transportation) is accepted
  because it is kept in separate index files. The routing files are the
  first: `pipeline/routing.json` puts them in the `odbl` family, and
  `scripts/validate.py` checks their sources as it checks an index's. Our reading of ODbL is that search results shown in
  an application are a Produced Work, which needs a credit line only, while the
  index files themselves are a derivative database and are published under
  ODbL. Keeping ODbL data out of the `permissive` files means that a user who
  wants no share-alike terms at all can read only those files. This reading
  is to be confirmed before the first ODbL index is published.

## First sources

| id | What | Status |
|---|---|---|
| `geonames` | 13.47M features, 12.85M of them in `places-world`; alternate names | in `sources/geonames`; v1 to v3 built from it. v0 was built in the mokuji repository with `demo/poi/geonames.py`, `sort` and `mokuji build` (`demo/web/README.md`, "Shards") |
| `overture-places` | Overture Maps Places, Japan only: 2.91M POIs, 2.62M of them in `jp-pois` | in `sources/overture-places`; pois-v1 to pois-v6 built from release 2026-09-23.1 |
| `jp-abr` | アドレス・ベース・レジストリ | served as `jp-address-v2`, built in mokuji `demo/addresses` and `demo/fuzzy` from the town master of 2026-11-15; no source folder yet |
| `jp-postal` | 日本郵便 KEN_ALL | served as `jp-postal-v1`, built in mokuji `demo/postal` from the table of 2026-10-30; no source folder yet |
| `jp-ksj-n02` | 国土数値情報 鉄道データ, 駅別乗降客数データ and 行政区域データ: 9,046 stations, with their lines, ridership and municipality | in `sources/jp-ksj-n02`; pois-v6 built from N02-25 (2025年度), S12-25 and N03-2026 |
| `overture-transportation` | Overture Maps Transportation, Japan's roads (ODbL) | in `sources/overture-transportation`; the drive files, uploaded under `routing/` and read by `/v1/jp-route` (operations.md, "Routing files") |
| `osm-japan` | Geofabrik's OSM extract of Japan (ODbL) | in `sources/osm-japan`; the walk files, and the drive files' junction names and which roads are toll roads or 自動車専用道路, uploaded under `routing/` and read by `/v1/jp-route` |
| `jp-chome-boundary` | 町丁目 boundaries | measured in mokuji `demo/reverse` |
| `wikidata` | multilingual names, sitelinks | measured coverage only (concept memo, Wikidata でどこまで埋まるか) |

The license notes for each are in the concept memo's 使えるデータセット
section; entries marked 要確認 there are resolved when the source folder is
added, by the `LICENSE.pdf` copy.
