#!/bin/sh
# Rebuilds the test fixtures: two tiny shards cut from the GeoNames shards the
# mokuji repository builds (demo/web/README.md, "Shards"), 120 places each, and a
# manifest that gives each a region. MOKUJI is the mokuji CLI.
#
# east.tsv has the payload pipeline/build.py writes, with the record id as a
# sixth column; west.tsv has v0's five. The Worker reads both. In east.tsv,
# Tokyo Tower is two documents, as v2 builds write a place: "Tokyo Tower" at
# its rank, and its other names at a quarter of it, last; every line has v2's
# labels column, from the records (docs/datasets.md, "Labels"), and v4's wikidata
# column, Q183536 on Tokyo Tower and empty elsewhere. iata.tsv is a
# code file as pipeline/build.py wrote it for v1 (codes-iata, no labels), listed under the
# manifest's places_codes rather than as a segment. planet.tsv is a planet,
# listed under places_planet, countries/JP.tsv a country file, under
# places_countries, and near.tsv a near file, under places_near.
set -eu
cd "$(dirname "$0")"
# The CLI pipeline/tools.json pins, unless MOKUJI names another, so that
# what this writes is what CI checks it against.
MOKUJI=${MOKUJI:-$(python3 "$(dirname "$0")/../../pipeline/mokuji.py")}
for s in east west; do
  "$MOKUJI" build $s.tsv $s.mokuji --tokenizer name-list --no-doc-lengths \
    --docs-per-payload-block 16 --completions 16,0,20 \
    --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
done
"$MOKUJI" manifest new manifest.json east.mokuji west.mokuji
"$MOKUJI" manifest region manifest.json east.mokuji JP
"$MOKUJI" manifest region manifest.json west.mokuji AD,AL,AT,AX,BA,BE,BG,BY,CH,CY,CZ,DE,DK,EE,ES,FI,FO,FR,GB,GG,GI,GR,HR,HU,IE,IM,IS,IT,JE,XK,LI,LT,LU,LV,MC,MD,ME,MK,MT,NL,NO,PL,PT,RO,RS,RU,SE,SI,SJ,SK,SM,UA,VA,CS
"$MOKUJI" build iata.tsv iata.mokuji --tokenizer name-list --no-doc-lengths \
  --docs-per-payload-block 16 \
  --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
# planet.tsv: both shards' documents in one file, as pipeline/build.py
# writes a planet: highest rank first, then shard order, then each shard's
# own order, with the country as a last column. v0's payload (west) has no id
# and no country, so its documents get an empty id and GB, a country of
# west's region, which is all the Worker uses the country for.
python3 - <<'PY'
docs = []
for order, (shard, country) in enumerate([("east", "JP"), ("west", "GB")]):
    for seq, line in enumerate(open(f"{shard}.tsv", encoding="utf-8")):
        cols = line.rstrip("\n").split("\t")
        if len(cols) == 6:
            cols.append("")
        docs.append(((-int(cols[5]), order, seq), "\t".join(cols + [country]) + "\n"))
open("planet.tsv", "w", encoding="utf-8").writelines(l for _, l in sorted(docs))
PY
"$MOKUJI" build planet.tsv planet.mokuji --tokenizer name-list --no-doc-lengths \
  --docs-per-payload-block 16 --completions 16,0,20 \
  --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
# countries/JP.tsv: Japan's documents alone, as pipeline/build.py writes a
# country file: east's, highest rank first. west has no country column, so
# no other country has a file.
mkdir -p countries
python3 - <<'PY'
lines = open("east.tsv", encoding="utf-8").readlines()
lines.sort(key=lambda l: -int(l.split("\t")[5]))
open("countries/JP.tsv", "w", encoding="utf-8").writelines(lines)
PY
"$MOKUJI" build countries/JP.tsv countries/JP.mokuji --tokenizer name-list --no-doc-lengths \
  --docs-per-payload-block 16 --completions 16,0,20 \
  --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
# pois/JP.tsv: a POI file as pipeline/pois.py writes one in pois-v7, 43
# Overture records of Japan (tokyo tower, starbucks, mcdonald's, shibuya,
# famima, haneda) and GeoNames' 東京国際空港 (geonames:6300412, Wikidata
# Q204853, its city from N03 as found_cities gives it), with the per-dataset
# credits of the sources indexes/jp-pois.json lists in the file's metadata,
# and its own manifest with JP as its region (POIS_MANIFEST). Ids are
# compact, as from pois-v2 ("compact_ids"), with the prefix they leave out in
# the metadata.
# pois/JP.near.mokuji is the near index pois.py writes with "near":
# {"precisions": [5, 6]}: the same records, each name keyed by its cells
# (pois.near_key), numbered by the coarser cell, then rank; listed under the
# POI manifest's pois_near.
python3 - "$MOKUJI" <<'PY'
import json, subprocess, sys
sources = [json.load(open(f"../../sources/{s}/source.json")) for s in json.load(open("../../indexes/jp-pois.json"))["sources"]]
used = {line.rstrip("\n").split("\t")[10] for line in open("pois/JP.tsv", encoding="utf-8")}
codes = {}
for d in (d for source in sources for d in source["datasets"]):
    if any(d["code"] in u for u in used):
        codes.setdefault(d["code"], d)
codes = dict(sorted(codes.items(), key=lambda kv: (kv[0] != "o", kv[0])))
meta = ["--meta", f"id_prefix={sources[0]['id']}:"]
for c, d in codes.items():
    meta += ["--meta", f"attribution.{c}={d['attribution']}", "--meta", f"license.{c}={d['license']}"]
    if d.get("notice"):
        meta += ["--meta", f"notice.{c}={d['notice']}"]
subprocess.run([sys.argv[1], "build", "pois/JP.tsv", "pois/JP.mokuji", "--tokenizer", "name-list", "--no-doc-lengths",
    "--docs-per-payload-block", "16", "--completions", "16,0,20",
    "--license", " AND ".join(sorted({d["license"] for d in codes.values()})),
    "--attribution", "; ".join(dict.fromkeys(d["attribution"] for d in codes.values())), *meta],
    check=True, stdout=subprocess.DEVNULL)
sys.path.insert(0, "../../pipeline")
import geohash, pois
near = []
for seq, line in enumerate(open("pois/JP.tsv", encoding="utf-8")):
    cols = line.rstrip("\n").split("\t")
    cells = [geohash.encode(float(cols[3]), float(cols[2]), p) for p in (5, 6)]
    keys = list(dict.fromkeys(k for c in cells for n in cols[0].split("\x1f") if (k := pois.near_key(c, n))))
    near.append(((cells[0], -int(cols[5]), seq), "\x1f".join(keys) + "\t" + "\t".join(cols[1:]) + "\n"))
open("pois/JP.near.tsv", "w", encoding="utf-8").writelines(l for _, l in sorted(near))
subprocess.run([sys.argv[1], "build", "pois/JP.near.tsv", "pois/JP.near.mokuji", "--tokenizer", "name-list", "--no-doc-lengths",
    "--docs-per-payload-block", "16", "--completions", "16,0,20",
    "--license", " AND ".join(sorted({d["license"] for d in codes.values()})),
    "--attribution", "; ".join(dict.fromkeys(d["attribution"] for d in codes.values())), *meta,
    "--meta", "near_precisions=5,6", "--meta", "near_separator=:"],
    check=True, stdout=subprocess.DEVNULL)
PY
(cd pois && rm -f manifest.json && "$MOKUJI" manifest new manifest.json JP.mokuji && "$MOKUJI" manifest region manifest.json JP.mokuji JP)
python3 - <<'PY'
import hashlib, json, sys
sys.path.insert(0, "../../pipeline")
import geohash
m = json.load(open("pois/manifest.json"))
data = open("pois/JP.near.mokuji", "rb").read()
# The area the near file covers, as pois.py lists it: the cells of 3 its POIs are in.
cells = sorted({geohash.encode(float(c[3]), float(c[2]), 3)
                for c in (line.split("\t") for line in open("pois/JP.tsv", encoding="utf-8"))})
m["pois_near"] = {"JP": {"path": "JP.near.mokuji", "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(),
                         "length": len(data), "precisions": [5, 6], "cover": {"precision": 3, "cells": cells}}}
open("pois/manifest.json", "w").write(json.dumps(m, indent=2) + "\n")
PY
# near.tsv: a near file as pipeline/build.py writes one with "near":
# {"precisions": [5, 4]}, listed under places_near: the planet's places in
# Japan (east's) with a population, standing in for GeoNames' populated
# places, class P, which the fixture has no column for, each once, by its main document; its only term
# the cell of 5 it is in, numbered by its cell of 4, then rank; the planet's
# payload.
python3 - <<'PY'
import sys
sys.path.insert(0, "../../pipeline")
import geohash
docs, seen = [], set()
for seq, line in enumerate(open("planet.tsv", encoding="utf-8")):
    cols = line.rstrip("\n").split("\t")
    if cols[-1] != "JP" or cols[6] in seen or not int(cols[4] or 0):
        continue
    seen.add(cols[6])
    cell = geohash.encode(float(cols[3]), float(cols[2]), 5)
    docs.append(((cell[:4], -int(cols[5]), seq), cell + "\t" + "\t".join(cols[1:]) + "\n"))
open("near.tsv", "w", encoding="utf-8").writelines(l for _, l in sorted(docs))
PY
"$MOKUJI" build near.tsv near.mokuji --tokenizer name-list --no-doc-lengths \
  --docs-per-payload-block 16 --completions 16,0,20 \
  --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0" \
  --meta near_precisions=5,4 --meta near_numbered_by=4
python3 - <<'PY'
import hashlib, json
m = json.load(open("manifest.json"))
def entry(path):
    data = open(path, "rb").read()
    return {"path": path, "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(), "length": len(data)}
m["places_codes"] = {"iata": entry("iata.mokuji")}
m["places_planet"] = entry("planet.mokuji")
m["places_countries"] = {"JP": entry("countries/JP.mokuji")}
m["places_near"] = entry("near.mokuji")
open("manifest.json", "w").write(json.dumps(m, indent=2) + "\n")
PY
# jp/postal.tsv, jp/address.tsv and jp/fuzzy.tsv: lines of the corpora
# pipeline/jp.py builds for Japan (sources/jp-postal/corpus.py, from Japan
# Post's table; sources/jp-abr/corpus.py town --pos-level --municipalities,
# each town given its census areas by sources/jp-estat-boundaries/towns.py;
# the same with --municipality-prior 10 --echo-address), built with the
# options it builds them with, each a manifest of its own
# (JP_POSTAL_MANIFEST, JP_ADDRESS_MANIFEST), the fuzzy file listed in the
# address manifest under jp_address_fuzzy. Two lines of jp/address.tsv have
# the payload's last part, the registry's key (towns.py --ids): 丸の内1丁目,
# whose machiaza_id here is made up, not the registry's, and 利島村, a
# municipality's own record. The rest are as a build before the part wrote
# them, which the reader still reads.
"$MOKUJI" build jp/postal.tsv jp/postal.mokuji --tokenizer space-split --no-doc-lengths \
  --docs-per-payload-block 16 --attribution "郵便番号データ（日本郵便株式会社）"
"$MOKUJI" build jp/address.tsv jp/address.mokuji --tokenizer ja-address \
  --attribute pos_level --docs-per-payload-block 16 \
  --meta "town-payload=point|level|municipality_code|area_codes|bbox|population,households|lg_code,machiaza_id" \
  --license CC-BY-4.0 --attribution "アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0"
"$MOKUJI" build jp/fuzzy.tsv jp/fuzzy.mokuji --tokenizer ja-address-bigram \
  --attribute municipality --docs-per-payload-block 16 \
  --license CC-BY-4.0 --attribution "アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0"
for f in postal address; do
  (cd jp && rm -f $f.manifest.json && "$MOKUJI" manifest new $f.manifest.json $f.mokuji && "$MOKUJI" manifest region $f.manifest.json $f.mokuji JP)
done
python3 - <<'PY'
import hashlib, json
m = json.load(open("jp/address.manifest.json"))
data = open("jp/fuzzy.mokuji", "rb").read()
m["jp_address_fuzzy"] = {"path": "fuzzy.mokuji", "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(), "length": len(data)}
open("jp/address.manifest.json", "w").write(json.dumps(m, indent=2) + "\n")
PY
# jp/reverse.tsv: lines of the national 町丁目 corpus pipeline/jp.py reverse
# builds (covering.py --max-precision 7 --key --terms links.tsv --decimals 5
# --payload-fields KEY_CODE,PREF_NAME,MUNICIPALITY,S_NAME,LINKED_ADDRESS,MUNICIPALITY_CODE,POPULATION,HOUSEHOLDS
# --municipalities --areas --code-term, the 1 m edition): 丸の内, 大手町, 芝公園
# and 父島, 松前町字小島 for a 郡, 小原大倉町 for an area with no registry address,
# 宇田川町, 浜松市中央区元城町 for a ward of 2024, and 福生市大字福生二宮 for an
# area with a hole. jp/municipality.tsv: lines of municipalities.py's corpus,
# 千代田区, 港区, 渋谷区, 和光市, 浜松市中央区 and 東京都. Built as pipeline/jp.py
# builds them, with a manifest of their own (JP_REVERSE_MANIFEST), the
# municipality file listed under jp_reverse_municipalities.
"$MOKUJI" build jp/reverse.tsv jp/reverse.mokuji --tokenizer space-split \
  --no-freqs --no-doc-lengths --docs-per-payload-block 32 \
  --meta geohash-precisions=5,6,7 --meta geometry=delta-int-1e5 \
  --meta payload-fields=KEY_CODE,PREF_NAME,MUNICIPALITY,S_NAME,LINKED_ADDRESS,MUNICIPALITY_CODE,POPULATION,HOUSEHOLDS \
  --attribution "出典：政府統計の総合窓口(e-Stat)（令和2年国勢調査 小地域境界）を加工して作成。アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0"
"$MOKUJI" build jp/municipality.tsv jp/municipality.mokuji --tokenizer space-split \
  --no-freqs --no-doc-lengths --docs-per-payload-block 1 --meta geometry=delta-int-1e5 \
  --meta payload-fields=CODE,LEVEL,PREF_NAME,MUNICIPALITY,POPULATION,HOUSEHOLDS \
  --attribution "出典：政府統計の総合窓口(e-Stat)（令和2年国勢調査 小地域境界）を加工して作成。アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0"
(cd jp && rm -f reverse.manifest.json && "$MOKUJI" manifest new reverse.manifest.json reverse.mokuji && "$MOKUJI" manifest region reverse.manifest.json reverse.mokuji JP)
python3 - <<'PY'
import hashlib, json
m = json.load(open("jp/reverse.manifest.json"))
data = open("jp/municipality.mokuji", "rb").read()
m["jp_reverse_municipalities"] = {"path": "municipality.mokuji", "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(), "length": len(data)}
open("jp/reverse.manifest.json", "w").write(json.dumps(m, indent=2) + "\n")
PY
