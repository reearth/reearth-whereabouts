# アドレス・ベース・レジストリ（町字）

Japan's addresses down to the 町字 (towns, 大字 and 丁目), from デジタル庁's
Address Base Registry, for `/v1/jp-address`: 727,388 addresses with a
point each in the registry of 2026-11-15, as two files, `town.mokuji` for
completing an address as typed and `fuzzy.mokuji` for finding one written
loosely (mokuji's demo/addresses and demo/fuzzy, from which `corpus.py` is
copied).

## License

The registry's terms (`https://www.digital.go.jp/policies/base_registry_address_tos`,
`LICENSE.pdf`, printed 2026-11-21; last updated 2026-05-29) put its content
under 公共データ利用規約（第1.0版） 「権利表記の記載がない限り」, ask for a source and,
for edited content, that it was edited and by whom, and not to present it
as the government's unedited. The only content with other terms is the
地番マスター (lot numbers), from 法務省's 登記所備付地図データ, which this source
does not read. So it is `LicenseRef-JP-PDL-1.0`, with nothing restricting it
(docs/datasets.md, "License policy"), and credited after the terms' example:
「アドレス・ベース・レジストリ」（デジタル庁）（https://www.digital.go.jp/policies/base_registry_address）を加工してRe:Earth Whereaboutsが作成.

The files built in mokuji before this source (`jp-address-v1`, `-v2`)
credited 「アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0」, after the
registry's earlier terms; the files built here carry the credit above.

## Obtaining and building

```sh
python3 sources/jp-abr/fetch.py --out work/jp-abr
python3 pipeline/jp.py address --work work --out build/jp-address
```

`fetch.py` downloads three tables as mokuji's demo/addresses/fetch-abr.sh
does: `mt_town_fullset_all.csv.zip` (the addresses, 12 MB),
`mt_town_pos_pref01..47.csv.zip` (the towns' points, per prefecture) and
`mt_city_pos_all.csv.zip` (the municipalities' points), unpacks them, and
records the town master's Last-Modified as the data's date (199 MB in all).
The registry refuses requests from outside Japan; from elsewhere (the
weekly update on GitHub's runners), `JP_RELAY` and `JP_RELAY_TOKEN` send
them through the relay in Tokyo (`pipeline/relay.py`, docs/operations.md).
`pipeline/jp.py` runs `corpus.py` twice and builds:

- `town.mokuji`: `corpus.py town --municipalities --pos-level --ids`,
  `--tokenizer ja-address --attribute pos_level`, each town's payload its
  point, its census areas (`sources/jp-estat-boundaries/towns.py`) and its
  key in the registry, `lg_code,machiaza_id`;
- `fuzzy.mokuji`: `corpus.py town --municipalities --municipality-prior 10
  --echo-address`, `--tokenizer ja-address-bigram --attribute municipality`,
  listed in the manifest under `jp_address_fuzzy`.

About half a minute in all. The registry is updated monthly or so.

## What corpus.py does

An address is placed at its own point where the registry has one (196,011
in the registry of 2026-11-15), at its 大字・町's otherwise (473,161), and at
its municipality's failing both (58,640); `pos_level` says which. Each
municipality is an address of its own too, so that 和光市 answers
埼玉県和光市. `corpus.py` is mokuji's demo/addresses/abr.py at a0df2ff
unchanged in what it does; from the registry of 2026-11-15 both corpora are
byte for byte the ones `jp-address-v2` was built from.

`--ids` writes each address's key in the registry beside the corpus,
`address<TAB>lg_code<TAB>machiaza_id`, and leaves the corpus as it is. The
registry spells some rows alike (alias rows); such an address has the key
of the row its point is from. A municipality's own record has its
`lg_code` alone.
