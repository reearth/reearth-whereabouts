# Wikidata, Japanese names of GeoNames' features in Japan

Japanese names for GeoNames' records, from Wikidata. Many of Japan's
best-known features are in GeoNames with romanized names alone: 琵琶湖 is
Biwa-ko and Lake Biwa, 利根川 Tone-gawa and Tone River, 槍ヶ岳 Yariga-take.
Of the mountains, rivers, lakes, islands, waterfalls, hot springs and beaches
the POI index takes from GeoNames, 2,479 of 14,550 (2026-11-24) had no
Japanese name, and those are left out of it, since Japan's POIs are found by
Japanese names. Wikidata names them and links them to GeoNames by id (P1566),
so the POI pipeline adds Wikidata's names to the GeoNames records of the same
id (`indexes/jp-pois.json` `names`, `pipeline/pois.py`).

`fetch.py` asks the query service once for every item in Japan (P17 Q17)
with a GeoNames ID, with its Japanese label and aliases: about 15,800 rows,
a minute. `normalize.py` writes a record per GeoNames id, `geonames:<id>`,
with names alone. Of the aliases it keeps those that name the feature as its
label does, ending in the label's last character (華厳の滝 for 華厳滝, びわ湖
for 琵琶湖) or in kana alone (びわこ); epithets and old names (近畿の水瓶,
淡海, Mother Lake) are left out.

## License

Wikidata's structured data is under CC0 1.0 (`LICENSE.pdf`, the deed as
`sources/overture-places/LICENSE-CC0-1.0.pdf` has it); no credit is
required. A record whose names it added is credited to Wikidata anyway, by
the dataset code `q`, beside GeoNames'.

The query service asks automated clients for a User-Agent saying what they
are; `fetch.py` sends the repository's.
