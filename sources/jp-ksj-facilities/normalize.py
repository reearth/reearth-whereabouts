#!/usr/bin/env python3
"""Turn 国土数値情報 学校データ (P29) and 市町村役場等及び公的集会施設データ
(P05) into intermediate records (schema/record.schema.json), one per school
or campus and one per office or hall.

    python3 sources/jp-ksj-facilities/normalize.py --dir work/jp-ksj-facilities --out work/jp-ksj-facilities/records.ndjson.gz

Reads the national zips fetch.py downloaded: P29-23_GML.zip holds one
GeoJSON of every school, P05-22_GML.zip a zip per prefecture, each with a
GeoJSON. A record's `category` is the dataset's own code, after the
dataset's name (`P29-16001`, 小学校; `P05-1`, 本庁), which the POI pipeline
maps to the categories Overture uses (pipeline/pois.py, FACILITY_KINDS).

A school with campuses (キャンパスコード P29_008 other than 00) is a record
per campus, named with the campus's name from 学校名備考 (P29_009) after the
school's: 東北大学 片平キャンパス. P05 names no ids, so an office's id is its
municipality's code and its place among that municipality's offices by
name and position, which an edition that adds one changes.

`address` is the municipality the dataset's 行政区域コード names, by the code
list of 国土数値情報 (AdminiBoundary_CD.xlsx): `region` the prefecture,
`locality` the municipality, or the designated city's ward (札幌市中央区),
without the 郡 that 行政区域データ adds (士幌町, not 河東郡士幌町). `freeform`
is the rest of the address: P29's leaves the municipality out, P05's has it
in front, and it is taken off.
"""

import argparse
import gzip
import io
import json
import pathlib
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

# P29_003, 学校分類コード (codelist/SchoolClassCd.html, which lists the first
# eight; the rest are named after what their schools are: 幼稚園 16011,
# 認定こども園 16013, 義務教育学校 16014, 各種学校 16015, 専修学校 16016).
SCHOOL_CLASS = {
    "16001": "小学校", "16002": "中学校", "16003": "中等教育学校", "16004": "高等学校",
    "16005": "高等専門学校", "16006": "短期大学", "16007": "大学", "16011": "幼稚園",
    "16012": "特別支援学校", "16013": "幼保連携型認定こども園", "16014": "義務教育学校",
    "16015": "各種学校", "16016": "専修学校",
}
# The establisher in front of a public school's official name (港区立麻布小学校,
# 福島県立小高産業技術高等学校, 東京都立南多摩中等教育学校), which nobody types:
# the school is also named without it. Not a name that starts with 市立 or
# 県立, the establisher alone, as 市立船橋高等学校 is known.
ESTABLISHER = re.compile(r"^.{1,12}?[都道府県市区町村]立(?=.{2})")

# P05_002, 施設分類コード (codelist/PubOfficeCd.html).
OFFICE_CLASS = {"1": "本庁", "2": "支所・出張所・連絡所", "3": "その他の行政サービス施設", "4": "公立公民館", "5": "集会施設"}
# P29_007, 休校コード: 0 調査なし, 1 開校中, 2 休校中; 9 is in the data and
# not the list, and is kept.
CLOSED = "2"

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def admin_codes(path):
    """{行政区域コード: (prefecture, municipality)} from the code list's first
    sheet: a code, then the prefecture's and the municipality's names in
    kanji. A prefecture's own row (01000) has no municipality."""
    z = zipfile.ZipFile(path)
    strings = ["".join(t.text or "" for t in si.iter(f"{{{NS['m']}}}t"))
               for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS)]
    out = {}
    for row in ET.fromstring(z.read("xl/worksheets/sheet1.xml")).iter(f"{{{NS['m']}}}row"):
        cells = {}
        for c in row.findall("m:c", NS):
            v = c.find("m:v", NS)
            if v is None:
                continue
            col = "".join(ch for ch in c.get("r") if ch.isalpha())
            cells[col] = strings[int(v.text)] if c.get("t") == "s" else v.text
        code, pref, muni = cells.get("A", ""), cells.get("B", ""), cells.get("C", "")
        if len(code) == 5 and code.isdigit() and pref and muni:
            out[code] = (pref, muni)
    return out


def geojson_in(zf):
    for name in sorted(zf.namelist()):
        if name.endswith(".geojson"):
            yield json.loads(zf.read(name))["features"]


def address(codes, code, rest, stats):
    place = codes.get(code)
    if not place:
        stats["no municipality for the code"] += 1
        return None
    pref, muni = place
    out = {"region": pref, "locality": muni}
    rest = (rest or "").strip()
    for lead in (pref + muni, muni):
        if rest.startswith(lead):
            rest = rest[len(lead):]
            break
    if rest:
        out["freeform"] = rest
    return out


def schools(directory, codes, stats):
    with zipfile.ZipFile(directory / "P29-23_GML.zip") as zf:
        for features in geojson_in(zf):
            for f in features:
                p = f["properties"]
                cls = p["P29_003"]
                if cls not in SCHOOL_CLASS:
                    sys.exit(f"unknown 学校分類コード {cls!r} at {p['P29_002']}")
                if p["P29_007"] == CLOSED:
                    stats["schools closed (休校中)"] += 1
                    continue
                name = p["P29_004"].strip()
                campus = p["P29_008"] or "00"
                note = (p["P29_009"] or "").strip()
                if campus != "00" and note:
                    name = f"{name} {note}"
                lon, lat = f["geometry"]["coordinates"]
                record = {
                    "id": f"jp-ksj-facilities:school-{p['P29_002']}" + (f"-{campus}" if campus != "00" else ""),
                    "kind": "poi",
                    "category": f"P29-{cls}",
                    "name": name,
                    "names": [{"name": name, "lang": "ja"}],
                    "lon": round(lon, 6),
                    "lat": round(lat, 6),
                    "country": "JP",
                    "sources": [{"dataset": "P29", "license": "CC-BY-4.0"}],
                }
                if m := ESTABLISHER.match(name):
                    record["names"].append({"name": name[m.end():], "lang": "ja"})
                    stats["schools also named without their establisher"] += 1
                if a := address(codes, p["P29_001"], p["P29_005"], stats):
                    record["address"] = a
                stats[f"school: {SCHOOL_CLASS[cls]}"] += 1
                yield record


def offices(directory, codes, stats):
    rows = []
    with zipfile.ZipFile(directory / "P05-22_GML.zip") as outer:
        for name in sorted(outer.namelist()):
            if not name.endswith(".zip"):
                continue
            with zipfile.ZipFile(io.BytesIO(outer.read(name))) as inner:
                for features in geojson_in(inner):
                    rows.extend(features)
    by_muni = {}
    for f in rows:
        p = f["properties"]
        if p["P05_002"] not in OFFICE_CLASS:
            sys.exit(f"unknown 施設分類コード {p['P05_002']!r} at {p['P05_003']}")
        lon, lat = f["geometry"]["coordinates"]
        by_muni.setdefault(p["P05_001"], []).append((p["P05_003"].strip(), round(lat, 6), round(lon, 6), p))
    for code in sorted(by_muni):
        for i, (name, lat, lon, p) in enumerate(sorted(by_muni[code], key=lambda x: x[:3]), 1):
            cls = p["P05_002"]
            record = {
                "id": f"jp-ksj-facilities:office-{code}-{i}",
                "kind": "poi",
                "category": f"P05-{cls}",
                "name": name,
                "names": [{"name": name, "lang": "ja"}],
                "lon": lon,
                "lat": lat,
                "country": "JP",
                "sources": [{"dataset": "P05", "license": "CC-BY-4.0"}],
            }
            if a := address(codes, code, p["P05_004"], stats):
                record["address"] = a
            stats[f"office: {OFFICE_CLASS[cls]}"] += 1
            yield record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="work/jp-ksj-facilities")
    parser.add_argument("--out", default="work/jp-ksj-facilities/records.ndjson.gz")
    args = parser.parse_args()

    directory = pathlib.Path(args.dir)
    codes = admin_codes(directory / "AdminiBoundary_CD.xlsx")
    from collections import Counter  # noqa: PLC0415
    stats = Counter()
    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    seen = set()
    # mtime=0 and no file name, so that the same input gives the same bytes.
    with open(out, "wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        for record in [*schools(directory, codes, stats), *offices(directory, codes, stats)]:
            if record["id"] in seen:
                sys.exit(f"duplicate id {record['id']}")
            seen.add(record["id"])
            stats["records"] += 1
            if "address" in record:
                stats["with_city"] += 1
            gz.write((json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    stats = dict(sorted(stats.items()))
    (out.parent / "records.stats.json").write_text(json.dumps(stats, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(stats, ensure_ascii=False), file=sys.stderr)


if __name__ == "__main__":
    main()
