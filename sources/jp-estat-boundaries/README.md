# 令和2年国勢調査 小地域（町丁・字等）境界データ（e-Stat）

The 2020 census's small areas, one polygon per 町丁目 or 字, from 総務省統計局
through e-Stat's boundary download, for `/v1/jp-reverse`: which 町丁目 a
point is in. Each area is named as the Address Base Registry names it
where the two can be linked (`sources/jp-abr`), so that a point answers
with an address `/v1/jp-address` knows.

## License

e-Stat's terms of use (`https://www.e-stat.go.jp/terms-of-use`,
`LICENSE.pdf`, printed 2026-11-24): content may be copied, transmitted,
adapted and used commercially, with a credit and, if edited, a statement
that it was; 「本利用ルールは、政府標準利用規約（第2.0版）に準拠しています。」
and 「クリエイティブ・コモンズ・ライセンスの表示 4.0 国際…と互換性があり」. Its
annex sends some content to other rules, among them
「統計地理情報システムの利用について」, the GIS functions the boundary download
is one of; those terms (`https://www.e-stat.go.jp/gis-terms`,
`GIS-TERMS.pdf`) say in 第6条 that the content's terms
「「政府統計の総合窓口（e-Stat）利用規約」に準じるものとします」. So the boundaries
are under 政府標準利用規約 2.0, `LicenseRef-JP-GSToU-2.0`, credited after the
terms' example for edited content.

The file also carries the registry's names, so it is credited for both and
its license is `LicenseRef-JP-GSToU-2.0 AND LicenseRef-JP-PDL-1.0`
(`pipeline/jp.py`). `jp-reverse-v1` and `-v2`, built in mokuji's demo, had
no license recorded and credited the registry as CC BY 4.0, after its
earlier terms.

## Obtaining and building

```sh
python3 sources/jp-abr/fetch.py --out work/jp-abr
python3 sources/jp-estat-boundaries/fetch.py --out work/jp-estat-boundaries
python3 pipeline/jp.py reverse --work work --out build/jp-reverse
```

`fetch.py` downloads each prefecture's shapefile archive (survey
A002005212020, 世界測地系緯度経度) and reprojects it with ogr2ogr (GDAL) from
JGD2000 to WGS84 GeoJSON, six decimals, as mokuji's
demo/reverse/fetch-boundaries.sh does. e-Stat sends no Last-Modified, so the
date recorded is that of the newest file in the archive, 2022-06-23 for
every prefecture.

`pipeline/jp.py reverse` runs:

1. `link.py`, which gives each census area the registry 町字 it is: by
   name (numerals, ヶ/ケ, の/ノ, 大字 and 字 folded), as a part of one, by the
   registry's point falling inside, or by its 大字・町;
2. `covering.py` for each prefecture (`--max-precision 7 --key --skip
   HCODE=8154 --terms links.tsv --decimals 5 --payload-fields
   KEY_CODE,PREF_NAME,MUNICIPALITY,S_NAME,LINKED_ADDRESS --municipalities
   mt_town_fullset_all.csv`), each area covered by geohash cells, coarse
   inside and fine at its edges, with its geometry in the payload;
3. `mokuji build --tokenizer space-split --no-freqs --no-doc-lengths
   --docs-per-payload-block 32`, with `geohash-precisions=5,6,7`,
   `geometry=delta-int-1e5` and the payload's fields in the metadata.

Both scripts are mokuji's demo/reverse at 51b710c, `link.py` normalizing
the registry's addresses with this repository's mokuji.js
(`src/vendor/mokuji`); from the inputs `jp-reverse-v2` was built from (the
same boundaries, the registry of 2026-11-15) their `links.tsv` and national
corpus are byte for byte the same.

The census is every five years, so this is built by hand; the registry's
names change more often, and a rebuild with a new registry renames areas
it links differently.
