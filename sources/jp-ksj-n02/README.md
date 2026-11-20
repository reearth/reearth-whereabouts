# 国土数値情報 鉄道データ (N02)、駅別乗降客数データ (S12)、行政区域データ (N03)

Japan's passenger railway stations, from 国土交通省's 国土数値情報: every
station of every operator's line, as of the data's 年度, with how many
people use it a day and the municipality it is in. N02-25 (2025年度, the
zip dated 2026-04-07) has 10,234 station features, which `normalize` turns
into 9,046 stations; S12-25 (the zip dated 2026-04-09, ridership from 2011
to 2024) gives 8,339 of them a ridership, and N03-2026 (municipalities as
of 2026-01-01) 9,045 a municipality.

## License

Each dataset page states the terms under このデータの使用許諾条件. N02's:
「2020年（令和2年）以降：オープンデータ（CC_BY_4.0）」, and earlier editions
商用可 under the old terms, so N02-25 is CC BY 4.0. S12's and N03-2026's:
「オープンデータ（CC_BY_4.0）」, without the 一部制限 that would point to
other terms. `DATASET-N02.pdf`, `DATASET-S12.pdf` and `DATASET-N03.pdf` are
those pages as printed on 2026-11-20, kept up to the page with the terms
(the rest lists every past edition's downloads) and recompressed.

The site's 利用規約 (`LICENSE.pdf`, the same day; in force from 2026-03-23)
puts its content under 公共データ利用規約（第1.0版）, which is written to be
compatible with CC BY 4.0, and asks a user who edits the data to say which
content was used and that it was edited, in addition to the source. The
credits in `source.json` follow its example for 国土数値情報:
「国土数値情報（鉄道データ）」（国土交通省）（the page's URL）を加工して作成,
and the same for 駅別乗降客数データ and 行政区域データ. None may be presented
as made by the government; the credits say they were edited. N03's page
also gives the approval under which it copies 国土地理院's maps
(国土地理院長承認（複製）R 7JHf 351), which is 国土交通省's, for making the
data, and not a term on using it.

The three are datasets of this source (`source.json` `datasets`), `N02`,
`S12` and `N03`, so that a POI index credits S12 only for the stations it
ranked by S12's number and N03 for those it gave a city (docs/datasets.md,
"Stations").

## Obtaining

```sh
python3 sources/jp-ksj-n02/fetch.py --out work/jp-ksj-n02
python3 sources/jp-ksj-n02/normalize.py --dir work/jp-ksj-n02 --out work/jp-ksj-n02/records.ndjson.gz
```

`fetch.py` downloads `N02-25_GML.zip` (14.9 MB), `S12-25_GML.zip` (6.9 MB),
N03-2026's 47 prefecture files (`N03-20260101_01_GML.zip` to `_47`, 467 MB
in all; the national file is one 766 MB zip of a single GeoJSON, which
would not fit in memory as Python reads it), and the four pages above, and
writes `fetch.lock.json` (about a minute). The zips' URLs name
the editions; a new 年度 is a new URL in `source.json`, along with the
pages'. Take the editions of one year together: S12 numbers its stations as
N02 of the same edition does. `normalize.py` reads the UTF-8 GeoJSON in the
zips (standard library only, 17 seconds and 870 MB, one prefecture's
areas in memory at a time) and writes `records.stats.json` beside the
records.

## What normalize does with the data

- **One record per station, not per line.** N02 has a feature per station
  per line, drawn as the platform's line: 新宿 is 11 features (JR's lines,
  京王, 小田急, 丸ノ内線, 新宿線, 大江戸線). N02 groups them itself under
  グループコード (`N02_005g`): stations of the same name within 300 m, under
  the code of the station nearest the group's centre. A record is a group,
  9,046 of them (8,205 of one feature, 633 of two, 149 of three, the rest up
  to 11), at the mean of its features' midpoints.
- `id` is `jp-ksj-n02:<グループコード>`. Station codes are numbered by
  latitude, north first, in each edition, so **an id is not stable across
  editions**: a station opened in the north renumbers every station south of
  it.
- `name` is the station's name with 駅 after it (新宿駅), and the bare name
  (新宿) is a second name flagged `short`. Seven names already end in 駅,
  mostly tram stops in front of a station (富山駅, 高岡駅, 福井駅, 広島駅,
  横川駅), and are kept as they are.
- `category` is the group's own station's 鉄道区分コード (`N02_001`): 11
  普通鉄道JR (4,229), 12 普通鉄道 (3,882), 21 軌道 (621), 24 案内軌条式 (79),
  16 案内軌条式鉄道 (75), 23 跨座式モノレール (63), 13 鋼索鉄道 (51), 22
  懸垂式モノレール (17), 15 跨座式鉄道 (14), 25 その他 (8), 14 懸垂式鉄道
  (7). A group of several operators has its own station's: 新宿, JR's and
  others', is 12.
- `lines` are the group's lines, each once, with the company that runs it
  (路線名 `N02_003`, 運営会社 `N02_004`): 新宿 is 7, its 山手線 four features
  (one per pair of tracks). 8,220 stations have one line, 641 two, 132
  three, and 新宿, 渋谷, 横浜, 大宮 and 名古屋 seven.
- `importance.ridership` is S12's people boarding and alighting a day, every
  operator's together. S12 is N02's features again, under the same codes,
  with a number for each year from 2011; a station of several operators has
  it on one feature of each operator (重複コード 1) and none on the rest (2).
  A group's ridership is the sum, over its station codes (N02's two 京王線
  features at 新宿 share one, counted once), of each one's number in the
  latest year with data (データ有無コード 1): 新宿 is 2,713,386, JR's
  1,333,618, 京王's 728,874, 小田急's 450,952 and 丸ノ内線's 199,942. A year
  without data falls back to the one before; a year whose number is on
  another feature (重複コード 2) does not, or 都営新宿線's 2011 number at 新宿,
  on 新宿三丁目's side since 2021, would count the line twice. An S12 feature
  counts for an N02 one when their codes and names are the same; 30 have
  another operator, renamed in 2025 (新京成電鉄 in S12, 京成電鉄 in N02;
  泉北高速鉄道, 南海電気鉄道), and count. The latest year is 2024 for 7,738
  stations, 2023 for 355, 2018 for 288, older for the rest. A record with a
  ridership lists `S12` among its `sources`.
- `address` is the municipality the station's point is in, by N03's areas:
  `region` the prefecture, `locality` the 郡, municipality and ward of a
  designated city together, as Overture writes a locality (上北郡六戸町,
  大阪市北区, 港区). A point in no area (over water, or in land N03 leaves
  unassigned, 所属未定地) takes the area of the first of its platforms'
  ends that is in one; none needed it in N03-2026. 9,045 stations have one;
  大井競馬場前駅, a monorail station over a canal, has none. Where
  Overture's record of the station has a Japanese locality (6,806 within
  500 m), 238 differ, at municipal boundaries: N03 places the point, an
  address may be the station's office across the line (井の頭公園駅 is in
  三鷹市, 桜上水駅 in 世田谷区), and Overture still has 浜松市's wards before
  2024's. A record with an address lists `N03` among its `sources`.

## Caveats

- **No number for 707 stations**: stations S12 has no data for, or whose
  number is on a feature of another name. Operators that stopped publishing
  small stations' (JR北海道: 上野幌 and 永山 have none for 2024) give an
  older year's (4,516 and 720). 3,796 of those with one have fewer than
  1,000 a day.
- **The same station in two groups.** A station longer than 300 m, or whose
  platforms are apart, is two groups of one name: 東京 (the 京葉線 platforms
  0.4 km from the rest), 池袋 (副都心線, 0.36 km). 46 pairs of same-named
  groups are within 1.5 km of each other: some one station, some different
  operators' stations of one name, which N02 does not say. A tram stop named
  after the station in front of it is a third (富山駅, 0.03 km).
- **Namesakes are common**: 429 names are on more than one group (市役所前
  on 8, 岡本 on 3, in 宇都宮市, 神戸市東灘区 and 高松市). The city, the
  lines and the point tell them apart.
- No readings (kana) and no English names.
- `sample.ndjson` is five records from a normalize run, which CI checks
  against `schema/record.schema.json`.
