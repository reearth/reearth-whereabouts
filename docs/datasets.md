# Datasets

Status: proposal (2026-09-30). Nothing below exists in the repository yet.

Re:Earth Places builds its search indexes from open data. This document fixes
how the repository records which data went in, so that anyone can rebuild an
index from the same inputs and send a pull request that adds a source.

The layout follows [Mapterhorn](https://github.com/mapterhorn/mapterhorn),
which does the same for terrain: one folder per source, scripts and metadata in
git, data never in git. Where Places differs from Mapterhorn, the reason is
given in place.

## Principles

- **Git holds recipes, not data.** Scripts, metadata, URLs and a copy of each
  license. Downloaded and normalized data lives in object storage.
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
    fetch.py             download into the working directory
    normalize.py         upstream format → intermediate records
  jp-abr/
    ...
indexes/
  places-world.json      which sources, tokenizer, shard rule, license family
  addresses-jp.json
pipeline/                shared steps: build, rank, shard, manifest, attribution
schema/
  source.schema.json
  index.schema.json
  record.schema.json
EXCLUDED.md              sources considered and rejected, with the reason
CONTRIBUTING.md
.github/pull_request_template.md
```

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
  "kind": ["place"],
  "coverage": "world",
  "fetch": [
    "https://download.geonames.org/export/dump/allCountries.zip",
    "https://download.geonames.org/export/dump/alternateNamesV2.zip"
  ],
  "update": "daily",
  "accessed": "2026-09-30"
}
```

- `license` is an SPDX identifier. `attribution` is the exact string that
  indexes built from this source carry in their mokuji metadata (SPEC §6), and
  therefore what the API returns.
- `kind` is one or more of `place`, `poi`, `address`, `postal`, `boundary`.
- `coverage` is `world` or a list of ISO 3166-1 alpha-2 codes. It feeds the
  published coverage table.

## Intermediate records

`normalize` writes newline-delimited JSON, one record per feature, following
`schema/record.schema.json`:

```json
{
  "id": "geonames:<geonameid>",
  "kind": "poi",
  "names": [
    { "name": "Tokyo Tower", "lang": "en" },
    { "name": "東京タワー", "lang": "ja" }
  ],
  "lon": 139.74541,
  "lat": 35.65861,
  "country": "JP",
  "importance": { "population": 0, "names_count": 60 },
  "links": { "wikidata": "Q<qid>" }
}
```

- `id` is `<source id>:<upstream id>` and is what the API returns as `source`.
- A name may carry flags from its source: `preferred`, `short`, `colloquial`,
  `historic` (with optional `from` / `to`). `normalize` keeps them rather than
  filtering, and the pipeline decides what they mean for each index. GeoNames
  has these flags only in `alternateNamesV2.txt`; the `alternatenames` column
  of `allCountries.txt` drops them. That is why Jakarta, whose alternate names
  include the colloquial "New York Van Java", currently completes "new y".
- `importance` holds raw signals only. A count of names should count only
  names that are neither colloquial nor historic, so that nicknames and old
  names do not raise a place's rank. Turning them into one ranking across
  sources is the pipeline's job (see the concept memo, 未決の論点 > ランキング).
- `links` carries cross-source identifiers such as Wikidata QIDs, which is how
  later sources add names to earlier ones. Merging duplicates (conflation) is
  a pipeline step, not a source's.

## Index definitions

An index definition names the sources it reads and how the output is built:

```json
{
  "id": "places-world",
  "sources": ["geonames"],
  "tokenizer": "name-list",
  "shard": "continent",
  "license_family": "permissive"
}
```

`license_family` is `permissive` (CC0, CC-BY-4.0, Apache-2.0,
CDLA-Permissive-2.0 and similar) or `odbl`. CI rejects an index whose sources
do not all fall in its family. Mapterhorn refuses share-alike data; Places
needs OpenStreetMap and Overture Divisions, so it keeps them in separate files
instead and publishes those files under ODbL.

## What a build publishes

Each build is immutable and lives under its own prefix in the `reearth-places`
bucket:

```
v<N>/
  manifest.json          mokuji collection manifest (MANIFEST.md)
  *.mokuji               index segments
  sources.lock.json      what was read
  attribution.json       credits for the sources this build used
  sources/<id>.tar.zst   normalized records, kept so the build can be reproduced
```

`sources.lock.json` records, for every file fetched:

```json
{
  "source": "geonames",
  "url": "https://download.geonames.org/export/dump/allCountries.zip",
  "retrieved_at": "2026-09-30T04:12:00Z",
  "sha256": "…",
  "bytes": 412345678,
  "upstream_version": null
}
```

`attribution.json` is generated from `source.json` of the sources actually
used, as Mapterhorn's `attribution.py` does, and is what a credits page reads.

## Adding a source

`CONTRIBUTING.md` will spell this out. In short:

1. Check the license against the policy (below). If it fails, add the source to
   `EXCLUDED.md` with the reason instead, so nobody evaluates it twice.
2. Add `sources/<id>/` with `source.json`, `LICENSE.pdf`, `README.md`, `fetch`
   and `normalize`.
3. Run `fetch` and `normalize` locally and attach the record count and a few
   sample records to the pull request.
4. Optionally add the source to an index definition. That can also be a
   separate pull request by a maintainer.

CI checks: `source.json` and a sample of records against their schemas,
`LICENSE.pdf` present, the fetch URLs reachable, and the license family rule
for every index definition.

## License policy

A source is accepted when using its data does not get in the way of the
people who use Places: they should be able to put results in any application,
commercial or not, with a credit line as the only obligation.

| Accepted | Accepted in a separate `odbl` index | Not accepted |
|---|---|---|
| CC0, CC-BY-4.0, Apache-2.0, CDLA-Permissive-2.0, 政府標準利用規約 (Japanese Government Standard Terms of Use) version 2.0 | ODbL | non-commercial, no-derivatives, revocable licenses, no license |

- **政府標準利用規約 2.0** is written to be compatible with CC BY 4.0, which
  covers most Japanese government data (ABR, 国土数値情報, e-Stat boundaries).
  Its `source.json` uses the attribution string that the terms require, and
  sources under version 1.0 or under ministry-specific terms are checked one
  by one before they are accepted.
- **ODbL** (OpenStreetMap, Overture Divisions) is accepted because it is kept
  in separate index files. Our reading of ODbL is that search results shown in
  an application are a Produced Work, which needs a credit line only, while the
  index files themselves are a derivative database and are published under
  ODbL. Keeping ODbL data out of the `permissive` files means that a user who
  wants no share-alike terms at all can read only those files. This reading
  is to be confirmed before the first ODbL index is published.

## First sources

| id | What | Status |
|---|---|---|
| `geonames` | 12.85M places, alternate names | built and measured, using `demo/poi/geonames.py` and `tools/importance-order` in the mokuji repository; to be moved here |
| `jp-abr` | アドレス・ベース・レジストリ | measured for Tokyo in mokuji `demo/addresses` |
| `jp-postal` | 日本郵便 KEN_ALL | measured in mokuji `demo/postal` |
| `jp-chome-boundary` | 町丁目 boundaries | measured in mokuji `demo/reverse` |
| `wikidata` | multilingual names, sitelinks | measured coverage only (concept memo, Wikidata でどこまで埋まるか) |

The license notes for each are in the concept memo's 使えるデータセット
section; entries marked 要確認 there are resolved when the source folder is
added, by the `LICENSE.pdf` copy.
