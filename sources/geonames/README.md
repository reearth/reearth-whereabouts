# GeoNames

The [GeoNames](https://www.geonames.org/) gazetteer: 13.5 million features
with coordinates, feature class, country and population, and 19.2 million
alternate names with their language and flags.

## License

GeoNames states its license in the dump's `readme.txt` ("This work is licensed
under a Creative Commons Attribution 4.0 License") and on its
[About](https://www.geonames.org/about.html) page. Its
[export page](https://www.geonames.org/export/) asks for "credit to GeoNames
when using data or web services with a link or another reference to
GeoNames", and says commercial use is allowed. `LICENSE.pdf` is the CC BY 4.0
legal code as printed on 2026-09-30; `fetch.py` also keeps `readme.txt`, and
its hash in the lock, as the record of GeoNames' own statement.

## Obtaining

```sh
python3 sources/geonames/fetch.py --out work/geonames
python3 sources/geonames/normalize.py --dir work/geonames --out work/geonames/records.ndjson.gz
```

`fetch.py` downloads `allCountries.zip` (about 420 MB), `alternateNamesV2.zip`
(about 200 MB), `countryInfo.txt` and `readme.txt`. `--from <dir>` links files
already downloaded instead, and accepts an unzipped `.txt` for a `.zip`.
GeoNames rebuilds the files every day under the same names, so every file's
SHA-256, size and retrieval time go into `fetch.lock.json`.

`normalize.py` reads the zips directly and writes one record per feature,
all 13,472,207, every feature class included. On an M-series Mac it takes
about four minutes, holds 160 MB (the `sort` it may start holds up to 1 GB
more), and writes 560 MB of gzipped NDJSON.

## What normalize does with the data

**Names come from `alternateNamesV2.txt`, not from the `alternatenames`
column of `allCountries.txt`.** The column is a flattened copy that drops the
flags, which is how v0 came to complete "new y" to Jakarta, through its
colloquial English name "New York Van Java". Each name keeps its language and
its flags: `preferred`, `short`, `colloquial`, `historic`, `from`, `to`.

GeoNames flags about 1,460 hiragana readings of Japanese names as colloquial
(とうきょうたわー for Tokyo Tower) and leaves some 47,000 others unflagged.
Those are readings, not slang, so a `ja` name entirely in hiragana that is
flagged colloquial becomes `reading: true` instead, and is indexed.

About 39,000 alternate names are several names in one, separated by commas
(Armenian village names especially: "Տլորս, Տլուս, Տղույք"). They are split
into one name per piece, with the same language and flags, which is also how
the `alternatenames` column has them. The rare real name with a comma in it is
split too.

The column also holds ASCII transliterations GeoNames makes itself (`dong jing
guo ji ji chang` for 东京国际机场), which are in no other file. A name found in
the column and not among the feature's alternate names is kept with
`transliterated: true`. So is `asciiname` when it differs from `name`.
GeoNames does not say which name a transliteration was made from, and it
transliterates historic and colloquial names as well: Mumbai's column has
"Bombejus", from the Lithuanian "Bombėjus". A transliteration that is the
accent-free, case-folded form of a colloquial or historic name, and of no
current one, takes that name's flags (5,186 of 4.37 million). One made from a
name in another script cannot be traced this way and stays unflagged, so it is
indexed: "Bombej", from the Serbian "Бомбеј", still completes `bomb` to
Mumbai, and "batavuia" completes `batav` to Jakarta. 6,752 features have such
transliterations beside a colloquial or historic name in another script.

`isolanguage` is not always a language. How each value is handled:

| isolanguage | Rows | Becomes |
|---|---|---|
| ISO 639 code, optionally with a region or script (`zh-Hant`) | 9.6M | a name with `lang` |
| empty | 7.3M | a name without `lang` |
| `wkdt` | 1.1M | `links.wikidata` (the first, for the 16 features that have two) |
| `link` | 720K | dropped: URLs, mostly Wikipedia |
| `post` | 147K | `codes.post` |
| `unlc`, `lauc`, `uicn`, `nuts`, `geoid`, `tcid` | 205K | `codes.*`: UN/LOCODE, EU local administrative unit, UIC station, NUTS, US census and other identifiers |
| `iata`, `icao`, `faac` | 36K | `codes.*`: airport codes |
| `abbr` | 12.5K | a name with `abbreviation: true` ("UAE") |
| `fr_1793` | 3.2K | a name with `lang: fr` and `historic: true` (French Revolution names) |
| `piny` | 147 | a name with `lang: zh-Latn-pinyin` |
| `phon` | 136 | dropped: IPA pronunciations |

`links.wikidata` reaches the index from places v4 and pois-v7: the payload's
wikidata column (`pipeline/policy.py`, `wikidata`), which the API answers as
`wikidata` (docs/api.md).

`importance.names_count` counts the distinct names that are neither
colloquial nor historic (flagged, or with a `to`). Transliterations count, as
they did in v0: without them the prior favours features with many Latin
variant spellings (Lake Winnipesaukee has 165) over ones known in many
scripts, and 8% of the benchmark's first results changed.

Rows with no name or coordinates are skipped; this dump has none. `kind` is
`poi` for feature classes S (spots, buildings) and R (roads, railroads) and
`place` for the rest; `category` is the class and code, e.g. `S.TOWR`.

## How many places have a name in Japanese

The world's place names (`indexes/places-world.json`) are GeoNames' alone, so
a place is found in Japanese only if GeoNames has a Japanese name for it.
Measured on the dump of 2026-09-30, over the 12.85 million features of
classes P, S, T, H, L and V, as the share with at least one name in each
script:

| | Kana | Han | Hangul | Thai | Arabic |
|---|---|---|---|---|---|
| The 1,000 features with the most names | 88.4% | 97.3% | 93.3% | 68.8% | 96.9% |
| The 1,000 most populous cities | 40.4% | 60.2% | 50.5% | 29.2% | 55.0% |
| The 7,284 cities of 100,000 people or more | 37.6% | 51.3% | 36.8% | 16.6% | 47.6% |
| Every feature | 0.6% | 8.3% | 1.4% | 1.9% | 4.9% |

A name counts as Japanese here when it has kana, so a city whose Japanese
name is written in kanji alone (北京) is counted under Han and not under
Kana. The best-known places have a name in kana; six in ten cities of
100,000 people do not, and most of those are found by their names in Latin
script alone.

Wikidata's Japanese labels would fill part of that. The same day, each place
of three samples was joined to its Wikidata item and asked for a Japanese
label:

| | Has a Wikidata item | Kana name in GeoNames | Japanese label in Wikidata | Either |
|---|---|---|---|---|
| Cities of 100,000 people or more (all 7,284) | 82.1% | 37.6% | 61.6% | 66.9% |
| Towns of 1,000 to 99,999 (3,000 sampled) | 77.9% | 9.7% | 22.2% | 25.3% |
| Any feature (3,000 sampled) | 30.2% | 0.6% | 0.9% | 1.3% |

- A third of the cities would still have no Japanese name, and of all
  features, seven in ten have no Wikidata item at all: no source names the
  small places in Japanese.
- Of 5,172 Japanese labels, 5,171 were in kana or kanji, so a label is
  almost never the English name copied.
- GeoNames' own links to Wikidata (`wkdt`, 1.1 million) reach 32.2% of the
  cities. With Wikidata's links to GeoNames (P1566) added, 82.1%: a join
  needs both directions.

The world's index does not take Wikidata's labels yet. Japan's POIs do, for
GeoNames' features in Japan
([wikidata-geonames](../wikidata-geonames/README.md)).

## Differences from v0

v0 was built in the mokuji repository with `demo/poi/geonames.py`, which read
names from the `alternatenames` column. Besides the flags:

- v0 kept 5,003 features that have no feature class at all (2,623 in the US,
  1,734 in Canada, 564 in New Zealand, 73 in Antarctica), because its filter
  was `row[FCLASS] in "PSTHLV"` and the empty string is in every string. The
  index definition here keeps classes P, S, T, H, L and V only.
- v0 indexed airport codes (IATA, ICAO, FAA) as names, so `hnd` completed to
  Haneda. They are now `codes` and not indexed.

## Caveats

- The `alternatenames` column is capped at 10,000 characters. For the seven
  features that reach it, its last name is ignored, since it may be cut short.
- `allCountries.zip` and `alternateNamesV2.zip` are exported separately, and
  a download of one is not always from the same day as the other. A name
  changed in between can appear in the column and not in the alternate names
  file, and is then taken for a transliteration.
- Population is 0 for most features, including every mountain and airport.
- Coordinates are points, never areas.
- `sample.ndjson` is five records from a normalize run, which CI checks
  against `schema/record.schema.json`.
