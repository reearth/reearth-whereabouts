# Overture Maps Places

[Overture Maps](https://overturemaps.org/) Places: points of interest (shops,
restaurants, stations, landmarks, offices) gathered from several datasets and
released monthly as GeoParquet. Only Japan is extracted for now: 2,914,402
places in release 2026-09-23.1.

## License

Overture publishes Places under the license of each dataset it comes from,
and every record says which in its `sources` column (`dataset`, `license`).
The [attribution page](https://docs.overturemaps.org/attribution/), as
printed on 2026-10-02 in `ATTRIBUTION.pdf` (Places only), lists:

| Dataset | License | Credit as Overture words it |
|---|---|---|
| Meta, Microsoft, PinMeTo, Krick, RenderSEO, DAC, BrightQuery | CDLA-Permissive-2.0 | "Data from Meta. Available under CDLA Permissive 2.0." (one line each) |
| Foursquare | Apache-2.0 | "Data from Foursquare. Copyright 2024 Foursquare Labs, Inc. All rights reserved. Available under Apache 2.0. Foursquare data was transformed to the Overture schema. Changed: 2026-03-18. NOTICE.txt." |
| AllThePlaces | CC0-1.0 | "Data from AllThePlaces. Available under CC0 1.0." |

Overture asks for "Overture Maps Foundation, overturemaps.org" for its own
work; the confidence Overture computes is a source entry of its own
(`dataset: Overture`, CDLA-Permissive-2.0) on every record, and so is
`Overture-signals` on 15 records in Japan.

The copies here: `LICENSE.pdf` is CDLA-Permissive-2.0 (the plain text
version from the Community Data License Agreements repository, printed),
`LICENSE-Apache-2.0.pdf` and `LICENSE-CC0-1.0.pdf` the other two, and
`NOTICE-foursquare.txt` Foursquare's NOTICE as published, which Apache-2.0
§4(d) requires to be passed on and Foursquare asks API providers to put "in
your developer documentation" (the README links it). It says © 2026 where
Overture's credit line says 2024; both are kept as their authors wrote them.

`source.json` lists each dataset under `datasets` with its license, its credit
and a one-letter code. The pipeline writes the codes of a record's datasets
into its payload and the credit of each code into the file, so the API
answers with the credits of the records it returns, not of the whole file
(docs/datasets.md, "POI indexes"). A record from a dataset `source.json` does
not list, or under another license than listed, is left out of the index and
counted, so no record is published without the credit its license asks for.
All three licenses are in the `permissive` family.

## Obtaining

```sh
python3 -m venv work/venv && work/venv/bin/pip install duckdb
work/venv/bin/python sources/overture-places/fetch.py --out work/overture-places   # --release 2026-09-23.1
python3 sources/overture-places/normalize.py --dir work/overture-places --out work/overture-places/records.ndjson.gz
```

`fetch.py` is the one script here that needs more than the standard library:
DuckDB, installed into a virtualenv under `work/`, not system-wide. It asks
the release's STAC catalog (`stac.overturemaps.org`) which of the 16 place
files meet Japan's bounding box (one, `part-00015`, 679 MB, covering 105.8°E
to 179.6°E, 18°N to 77°N), and reads it over HTTPS without credentials,
only the row groups whose bounding boxes meet Japan's. It keeps the rows
whose first address is in `JP` (the box also holds 506,434 places in Korea,
7,913 in Russia, 3,845 in China), ordered by id, and writes them as
`places-JP.ndjson.gz` (450 MB), without the contact columns (websites,
emails, phones, socials). On an M-series Mac that took 3 minutes and 4.7 GB
(DuckDB's sort). `fetch.lock.json` records the release, the parquet file's
URL, size and ETag (it is read by range, so it has no hash of its own), and
the extract's row count and SHA-256.

`normalize.py` reads the extract (standard library only, 90 seconds) and
writes one record per place, 2,914,399 (3 permanently closed are dropped),
368 MB gzipped.

## What normalize does with the data

- `id` is `overture-places:<Overture id>`, the GERS id, stable across
  releases for the same place.
- `name` is `names.primary`. `names.common` is empty for every place in
  Japan. `names.rules` (on the 366,849 AllThePlaces records only) become
  names: `language` rules with their language, `short` ones flagged short,
  `official` and `alternate` ones as they are.
- **AllThePlaces names a branch alone.** 28,004 of its records have a primary
  name such as `松阪店` and its brand's names as their `ja` and `en` names
  (`マクドナルド`, `McDonald's`). When no language name is part of the primary
  name and the record has a brand, the brand goes before the branch, in each
  language: `マクドナルド 松阪店`, `McDonald's 松阪店`. Where the language name
  is the primary name (249,843 records: `ファミリーマート`), it says which
  language that name is in, and where it is another script of it (`ENEOS`,
  `エネオス`), it is the name in that language.
- `category` is `taxonomy.primary` and `category_path` its
  `taxonomy.hierarchy`, root first (`food_and_drink`, `restaurant`,
  `japanese_restaurant`). This release no longer has `categories`; 57,503
  records have no taxonomy.
- `confidence`, `brand` (`names.primary`, `wikidata`), `address` (the first
  address's freeform, locality, region and postcode) and `sources` (dataset,
  license, record id) are kept as they are.

## Caveats

What the index does about these is in `indexes/jp-pois.json` and
`pipeline/pois.py`; the rest is the data's.

- **One dataset per record.** Every place in Japan has exactly one
  contributing dataset besides Overture itself: Meta 2,129,860, AllThePlaces
  366,849, Foursquare 329,954, Microsoft 87,511, PinMeTo 169, DAC 56. Overture
  has not conflated them, so the number of sources says nothing about a
  place, and the same shop can be there once per dataset.
- **Vending machines and ATMs.** 163,299 records are `rental_kiosk`: drink
  vending machines from AllThePlaces (ダイドードリンコ 101,300, サントリー
  49,898, セブンティーンアイス 10,914). `atm` is 63,214 (セブン銀行 19,165,
  ローソン銀行 13,772, イーネット 8,825, イオン銀行 5,850) and
  `package_locker` 15,359 (PUDOステーション 7,154). The index leaves all three
  out: `セブン` would otherwise complete to ATMs.
- **Misplaced copies.** Meta has pages named after a landmark placed where
  someone checked in: `羽田空港` is an `airport` in 川越市, 松戸市, 岡山市,
  加古川市 and 千代田区 as well as 大田区, `東京駅` a `train_station` in a dozen
  places. Of the landmark records sharing a name and category with one of
  higher confidence (by 0.1 or more) over 20 km away, there are 378: Meta
  310, Microsoft 35 (証明写真機 Photo ME, a photo booth chain filed as a mall),
  Foursquare 33. Confidence does not tell the copy from the place: the
  highest of 13 `仙台駅` records is in さいたま市 (0.96), the one at Sendai
  Station 0.77; the highest of 17 `新大阪駅` is in 長岡京市. A rule anchored
  on the highest confidence would demote real stations, and real namesakes
  are common (岡本駅 in 神戸市 and 高松市, 市役所前駅 in 熊本市 and 千葉市).
  From pois-v3 the index finds the place by a GeoNames feature of the same
  name and ranks down the copies far from it, 137 records of 31 names, when
  a name has two or more (docs/datasets.md, "Misplaced copies"); names
  GeoNames lacks, and names copied once, are left.
  There is no record named `渋谷駅` at Shibuya Station (one in Osaka, a
  `lodging`); the English ones, `Shibuya Station, Tokyo`, are in 新宿区.
- **Categories.** Microsoft's Starbucks are `pharmacy` and
  `beverage_supplier`, a セブン銀行 ATM booth is a `shopping_mall`, a
  セブンイレブン in a zoo is a `zoo`. Microsoft's landmark categories are
  mostly wrong (9% of names agree, against 62% of Meta's), so from pois-v2
  the prior believes only Meta's and Foursquare's categories, others' when
  the name agrees, and no name that is a shop's (docs/datasets.md,
  "Category trust").
- **Romanized and empty localities.** 35,053 localities are in Latin letters
  (`Sapporo`, `Sendai`, `Nagoya-shi`, `Shibuya`), most from Foursquare; 262,612
  records have none (AllThePlaces gives none). Freeform addresses mix
  romanized and Japanese forms (`Mita, 1 Chome−2−20 エルヴェ 1階`).
- **Names in English** are few: 316,544 primary names are ASCII, mostly shop
  names that are English anyway, and only AllThePlaces records have an `en`
  name beside a Japanese one. `tokyo tower` finds two minor records, not the
  tower, whose name is only `東京タワー`.
- **Colloquial names** are not there: `スタバ` finds the few records actually
  named so, not Starbucks.
- Coordinates are points; a mall and the shops in it are separate records.
- `sample.ndjson` is five records from a normalize run, which CI checks
  against `schema/record.schema.json`.
