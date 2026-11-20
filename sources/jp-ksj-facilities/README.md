# 国土数値情報 学校データ (P29)、市町村役場等及び公的集会施設データ (P05)

Japan's schools and public offices, from 国土交通省's 国土数値情報: P29-23
(2023年度, the national zip dated 2026-09-02) has 56,807 schools, from
kindergartens to universities, and P05-22 (2022年, the zip dated
2025-01-21) 79,532 municipal offices, branch offices, 公民館 and other
public halls. `normalize` turns them into 136,339 records, every one with
its municipality.

## License

Each dataset page states the terms under このデータの使用許諾条件. P29's:
「2023年度（令和5年度）、2021年度（令和3年度）：オープンデータ（CC_BY_4.0）」,
and 2013年度 非商用, so P29-23 is CC BY 4.0. P05's:
「オープンデータ（CC_BY_4.0）」, for both its editions (2010 and 2022).
`DATASET-P29.pdf` and `DATASET-P05.pdf` are those pages as printed on
2026-11-21, kept up to the page with the terms (the rest lists every
edition's downloads) and recompressed.

The site's 利用規約 (`LICENSE.pdf`, printed on 2026-11-20, a copy of
`sources/jp-ksj-n02/LICENSE.pdf`; in force from 2026-03-23) puts its content
under 公共データ利用規約（第1.0版）, which is written to be compatible with CC
BY 4.0, and asks a user who edits the data to say which content was used and
that it was edited. The credits in `source.json` follow its example:
「国土数値情報（学校データ）」（国土交通省）（the page's URL）を加工して作成,
and the same for 市町村役場等及び公的集会施設データ. P05's page also gives the
approval under which 国土交通省 used 国土地理院's maps to make the data
(数値地図25000), not a term on using it.

The two are datasets of this source (`source.json` `datasets`), `P29` and
`P05`, so that a POI index credits each only for the records it returns.

## Obtaining

```sh
python3 sources/jp-ksj-facilities/fetch.py --out work/jp-ksj-facilities
python3 sources/jp-ksj-facilities/normalize.py --dir work/jp-ksj-facilities --out work/jp-ksj-facilities/records.ndjson.gz
```

`fetch.py` downloads `P29-23_GML.zip` (5.4 MB), `P05-22_GML.zip` (8.4 MB,
a zip of the prefectures' zips), 国土数値情報's code list of 行政区域コード
(`AdminiBoundary_CD.xlsx`, as of 2024-01-01) and the three pages above, and
writes `fetch.lock.json`. `normalize.py` reads the UTF-8 GeoJSON in the zips
and the code list's first sheet (standard library only, 2 seconds) and
writes `records.stats.json` beside the records.

## What normalize does with the data

- **A school is a record, or a campus is.** A school of several campuses
  (キャンパスコード other than 00, 786 records) is a record per campus,
  named with the campus after the school: 東北大学 片平キャンパス, 東北大学
  星陵キャンパス・歯学部・歯学研究科. A school closed for the time being
  (休校コード 2) would be left out; P29-23 has none.
- `id` is `jp-ksj-facilities:school-<学校コード>`, with the campus code
  after it, and `jp-ksj-facilities:office-<行政区域コード>-<n>` for P05,
  which has no ids: the office's place among its municipality's by name
  and position, which **another edition renumbers** when it adds one.
- `category` is the dataset's own code after its name: `P29-16001` 小学校
  (18,980), `P29-16002` 中学校 (9,946), `P29-16011` 幼稚園 (8,837),
  `P29-16013` 幼保連携型認定こども園 (6,985), `P29-16004` 高等学校 (4,943),
  `P29-16016` 専修学校 (3,020), `P29-16007` 大学 (1,214), `P29-16012` 特別支援学校
  (1,229), `P29-16015` 各種学校 (1,015), `P29-16006` 短期大学 (311),
  `P29-16014` 義務教育学校 (209), `P29-16005` 高等専門学校 (61), `P29-16003`
  中等教育学校 (57); `P05-5` 集会施設 (49,488), `P05-4` 公立公民館 (21,302),
  `P05-2` 支所・出張所・連絡所 (4,272), `P05-3` other offices with a service
  counter (2,562), `P05-1` 本庁 (1,908, the wards' offices among them). The
  code list on the site names the first eight of P29's; the rest are named
  here after their schools. The POI pipeline maps them to Overture's
  categories (`pipeline/pois.py`, `FACILITY_KINDS`).
- `address` is the municipality the record's 行政区域コード names, by the code
  list: `region` the prefecture, `locality` the municipality or a designated
  city's ward (札幌市中央区), without the 郡 that 行政区域データ, and so the
  stations' city, has (士幌町, not 河東郡士幌町). `freeform` is the rest: P29
  writes its address without the municipality, P05 with it, taken off.

## Caveats

- **Not every hall**: P05's page says its sources are the municipalities'
  websites and 全国公民館名鑑, and that some facilities may be missing.
- **Editions apart**: P29 is of 2023年度 and P05 of 2022; schools opened
  or merged since, and offices moved, are as they were.
- **Namesakes**: 907 school names are on more than one record (日本大学 18,
  ひかり幼稚園 16); the city and the point tell them apart.
- No readings (kana) and no English names.
- `sample.ndjson` is five records from a normalize run, which CI checks
  against `schema/record.schema.json`.
