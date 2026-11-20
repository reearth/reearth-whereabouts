# 郵便番号データ（日本郵便株式会社）

Every postal code in Japan, from Japan Post's own table (`utf_ken_all.zip`,
the UTF-8 edition of KEN_ALL), for `/v1/jp-postal`: 124,526 code and address
pairs, 120,721 codes, in the table of 2026-10-30. One file answers both
directions, code to address and address to code (mokuji's demo/postal, from
which `corpus.py` is copied).

## License

Japan Post's description of the data (`https://www.post.japanpost.jp/zipcode/dl/readme.html`,
`LICENSE.pdf`, printed 2026-11-21), under 使用・再配布・移植・改良について:
「郵便番号データに限っては日本郵便株式会社は著作権を主張しません。自由に配布していただいて結構です。」
No license names it, so `source.json` calls it `LicenseRef-JP-JapanPost-ZipCode`,
in the `permissive` family: no condition at all, and a credit is given
anyway (「郵便番号データ（日本郵便株式会社）」).

## Obtaining and building

```sh
python3 sources/jp-postal/fetch.py --out work/jp-postal
python3 pipeline/jp.py postal --work work --out build/jp-postal
```

`fetch.py` downloads the table (2 MB) and the page above, unpacks
`utf_ken_all.csv`, and records the table's Last-Modified as its date.
`pipeline/jp.py` runs `corpus.py` and `mokuji build --tokenizer space-split
--no-doc-lengths` with the table as the file's source (under a second).
Japan Post updates the table at the end of each month.

## What corpus.py does

- One record per code and address shown, both keys in one line:
  `1000005 東京都千代田区丸の内` → `1000005|東京都千代田区丸の内（次のビルを除く）`.
- Three town values that are not towns are indexed as the municipality
  alone: 以下に掲載がない場合 (1,870 rows), …の次に番地がくる場合 (17), …一円 (23).
- A parenthesized note (（１〜１９丁目）, （次のビルを除く）) stays in what is
  shown and is left out of the key, so that 大通西 finds both its codes.

`corpus.py` is mokuji's demo/postal/corpus.py at a0df2ff with only Japan
Post's table kept; from the table of 2026-10-30 its corpus is byte for byte
the one `jp-postal-v1` was built from.
