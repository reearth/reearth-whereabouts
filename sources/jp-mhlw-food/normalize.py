#!/usr/bin/env python3
"""Turn 厚生労働省's open data of food business permits (食品衛生申請等システム)
into intermediate records (schema/record.schema.json), one per restaurant.

    python3 sources/jp-mhlw-food/normalize.py --dir work/jp-mhlw-food --out work/jp-mhlw-food/records.ndjson.gz

Reads every <code>_food_business_all.csv fetch.py downloaded (UTF-8 with a
BOM, 25 columns). A record is a permit of 飲食店営業 with a facility name and
a point, not closed (申請区分 許可(廃業), or a 廃業年月日) and not expired
(許可満了日 before the end of the data's month), and not one that is not a
place to go to:

- a stall, a kitchen car or a temporary permit, by 業態 (露店, キッチンカー,
  自動車, 屋台, 仮設, 臨時): its point is where it is kept, not where it sells;
- a kitchen that serves its own residents or staff, by name (病院, 介護,
  老人ホーム, 保育, 学校, 給食, 社員食堂, 寮...);
- a supermarket's, a convenience store's or an inn's kitchen, by 業態
  (スーパー, コンビニ, 旅館, ホテル): the store or the inn is what is known,
  and Overture has it.

The same name at the same point (to 4 decimals) is one record: a facility
with several permits (飲食店営業 and 喫茶 under one name) is listed once per
permit.

**What is written, and what is not.** A record has the facility's name
(営業施設名称、屋号又は商号), its reading (フリガナ, as a `reading` name), the
kind (業態) in its category, the municipality it is in and its point
(緯度, 経度). Not the operator (法人名, which for a sole proprietor is a
person's name), the operator's address (法人住所, a person's home), 法人番号,
the telephone number, the permit's number and conditions, nor the
facility's street address: a sole proprietor's shop may be their home, and
the point and the municipality are what a search needs. The id is a hash of
the municipality's code, the permit number and the name, stable across
months and not the number itself.

`address` is the municipality, found in the facility's address
(営業施設所在地): `region` the prefecture it starts with, `locality` the
longest name of one of that prefecture's municipalities, or of a designated
city's ward, that the rest starts with once a 郡 is taken off, by 国土数値情報's
code list (AdminiBoundary_CD.xlsx).
"""

import argparse
import collections
import csv
import gzip
import hashlib
import json
import pathlib
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile

MOBILE = re.compile(r"露店|キッチンカー|自動車|屋台|仮設|臨時|移動|行商|イベント")
STORE_OR_INN = re.compile(r"スーパー|コンビニ|旅館|ホテル|民宿")
NOT_A_PLACE = re.compile(
    r"病院|医院|クリニック|介護|福祉|老人|ホーム|障害|支援施設|保育|幼稚園|こども園|学校|大学|給食|社員食堂|"
    r"社会福祉法人|医療法人|寮|号車|キッチンカー|移動販売|屋台")
PREFECTURE = re.compile(r"^(北海道|東京都|京都府|大阪府|.{2,3}?県)")
GUN = re.compile(r"^.{1,6}?郡")

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def municipalities(path):
    """{prefecture: [municipality names, longest first]} from the code list,
    a designated city's wards among them (札幌市中央区 before 札幌市)."""
    z = zipfile.ZipFile(path)
    strings = ["".join(t.text or "" for t in si.iter(f"{{{NS['m']}}}t"))
               for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS)]
    out = collections.defaultdict(set)
    for row in ET.fromstring(z.read("xl/worksheets/sheet1.xml")).iter(f"{{{NS['m']}}}row"):
        cells = {}
        for c in row.findall("m:c", NS):
            v = c.find("m:v", NS)
            if v is not None:
                col = "".join(ch for ch in c.get("r") if ch.isalpha())
                cells[col] = strings[int(v.text)] if c.get("t") == "s" else v.text
        code, pref, muni = cells.get("A", ""), cells.get("B", ""), cells.get("C", "")
        if len(code) == 5 and code.isdigit() and pref and muni:
            out[pref].add(muni)
    return {p: sorted(ms, key=len, reverse=True) for p, ms in out.items()}


def locate(munis, address):
    a = unicodedata.normalize("NFKC", address).replace(" ", "").replace("　", "")
    m = PREFECTURE.match(a)
    if not m or m.group(1) not in munis:
        return None
    pref, rest = m.group(1), a[m.end():]
    rest = GUN.sub("", rest, count=1) if GUN.match(rest) and not any(rest.startswith(x) for x in munis[pref]) else rest
    for name in munis[pref]:
        if rest.startswith(name):
            return {"region": pref, "locality": name}
    return {"region": pref}


def fold(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="work/jp-mhlw-food")
    parser.add_argument("--out", default="work/jp-mhlw-food/records.ndjson.gz")
    args = parser.parse_args()
    directory = pathlib.Path(args.dir)
    lock = json.loads((directory / "fetch.lock.json").read_text())
    version = lock[0]["upstream_version"]  # 2026-10: the data is as of the end of that month
    as_of = f"{version.replace('-', '/')}/31"
    munis = municipalities(directory / "AdminiBoundary_CD.xlsx")

    stats = collections.Counter()
    seen = {}
    files = sorted(directory.glob("*_food_business_all.csv"))
    if not files:
        sys.exit(f"no CSVs in {directory}")
    for path in files:
        with open(path, encoding="utf-8-sig", newline="") as fh:
            for row in csv.DictReader(fh):
                if "飲食店営業" not in row["営業の種類"]:
                    continue
                stats["restaurant permits"] += 1
                name = row["営業施設名称、屋号又は商号"].strip()
                if not name:
                    stats["left out: no name (not published)"] += 1
                    continue
                if "廃業" in row["申請区分"] or row["廃業年月日"].strip():
                    stats["left out: closed"] += 1
                    continue
                end = row["許可満了日"].strip()
                if end and end < as_of:
                    stats["left out: expired"] += 1
                    continue
                kind = row["業態"].strip()
                if MOBILE.search(kind):
                    stats["left out: a stall, a vehicle or temporary"] += 1
                    continue
                if STORE_OR_INN.search(kind):
                    stats["left out: a store's or an inn's kitchen"] += 1
                    continue
                if NOT_A_PLACE.search(name):
                    stats["left out: named as a kitchen for residents or staff, or a vehicle"] += 1
                    continue
                try:
                    lat, lon = float(row["緯度"]), float(row["経度"])
                except ValueError:
                    stats["left out: no point"] += 1
                    continue
                if not (20 <= lat <= 46 and 122 <= lon <= 154):
                    stats["left out: no point"] += 1
                    continue
                key = (fold(name), round(lat, 4), round(lon, 4))
                if key in seen:
                    stats["same name at the same point"] += 1
                    continue
                # A permit number can cover several facilities (21,350 rows of
                # October 2026 share one), so the name is in the id too.
                permit = f"{row['自治体コード']}:{row['許可番号'].strip() or row['行番号']}:{key[0]}"
                names = [{"name": name, "lang": "ja"}]
                reading = unicodedata.normalize("NFKC", row["営業施設名称、屋号又は商号（フリガナ）"]).strip()
                if reading and fold(reading) != fold(name):
                    names.append({"name": reading, "lang": "ja", "reading": True})
                record = {
                    "id": "jp-mhlw-food:" + hashlib.sha256(permit.encode()).hexdigest()[:16],
                    "kind": "poi",
                    "category": f"飲食店営業:{kind}" if kind else "飲食店営業",
                    "name": name,
                    "names": names,
                    "lon": round(lon, 6),
                    "lat": round(lat, 6),
                    "country": "JP",
                    "sources": [{"dataset": "MHLW", "license": "LicenseRef-JP-PDL-1.0"}],
                }
                if place := locate(munis, row["営業施設所在地"]):
                    record["address"] = place
                seen[key] = record
    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    ids = set()
    with open(out, "wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        for record in sorted(seen.values(), key=lambda r: r["id"]):
            if record["id"] in ids:
                stats["same permit twice"] += 1
                continue
            ids.add(record["id"])
            stats["with city"] += "locality" in record.get("address", {})
            gz.write((json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    stats["records"] = len(ids)
    stats = {"as_of": version, **dict(sorted(stats.items()))}
    (out.parent / "records.stats.json").write_text(json.dumps(stats, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(stats, ensure_ascii=False), file=sys.stderr)


if __name__ == "__main__":
    main()
