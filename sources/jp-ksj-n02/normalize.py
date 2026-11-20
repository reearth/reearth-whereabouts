#!/usr/bin/env python3
"""Turn 国土数値情報 鉄道データ (N02) into intermediate records
(schema/record.schema.json), one per station, with its ridership from
駅別乗降客数データ (S12).

    python3 sources/jp-ksj-n02/normalize.py --dir work/jp-ksj-n02 --out work/jp-ksj-n02/records.ndjson.gz

Reads N02-*_Station.geojson from the zip fetch.py downloaded. N02 has a
feature per station per line, drawn as the platform's line: 新宿 is 11
features, one for each of its operators' lines. N02 itself groups them
(グループコード, N02_005g: stations of the same name within 300 m, under the
code of the station nearest the group's centre), and a record here is one
group, at the mean of its features' midpoints, with the lines of its
features (路線名 N02_003 and 運営会社 N02_004), each once.

S12 is N02's stations with how many people board and alight a day, for
every year from 2011, under the same station codes in the same edition
(S12-25 beside N02-25). A station of several operators has the number on
one feature of each operator (重複コード 1) and none on the rest (2), so a
group's ridership is the sum over its station codes (two of N02's features,
京王線's at 新宿, can share one) of each one's number in the latest year
with data (データ有無コード 1): 新宿 is JR's 1,333,618, 京王's 728,874,
小田急's 450,952 and 丸ノ内線's 199,942, all of 2024. A year without data
falls back to the one before (JR北海道 stopped publishing small stations'),
but a year whose number is on another feature (重複コード 2) does not:
都営新宿線's at 新宿 has been on 新宿三丁目's side since 2021, and its 2011
number would count the line twice. An S12 feature is
taken for an N02 one when their codes and names are the same; the operator
may differ (新京成電鉄 in S12, 京成電鉄 in N02 since the 2025 merger).
Operators that publish no number for a station (JR北海道's small stations)
leave it without one.
"""

import argparse
import gzip
import io
import json
import pathlib
import sys
import zipfile

# N02_001, 鉄道区分コード. Kept as the record's category.
RAILWAY_CLASS = {
    "11": "普通鉄道JR", "12": "普通鉄道", "13": "鋼索鉄道", "14": "懸垂式鉄道", "15": "跨座式鉄道",
    "16": "案内軌条式鉄道", "17": "無軌条鉄道", "21": "軌道", "22": "懸垂式モノレール",
    "23": "跨座式モノレール", "24": "案内軌条式", "25": "その他",
}


def midpoint(coords):
    """The point halfway along a line, by length in degrees (stations are a
    few hundred metres long, where the distortion does not matter)."""
    seg = [((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5 for (x1, y1), (x2, y2) in zip(coords, coords[1:])]
    half = sum(seg) / 2
    for (x1, y1), (x2, y2), s in zip(coords, coords[1:], seg):
        if half <= s and s > 0:
            t = half / s
            return x1 + (x2 - x1) * t, y1 + (y2 - y1) * t
        half -= s
    return coords[0]


def features(directory, stem, suffix):
    zips = sorted(directory.glob(f"{stem}-*_GML.zip"))
    if not zips:
        sys.exit(f"no {stem}-*_GML.zip in {directory}; run fetch.py first")
    z = zipfile.ZipFile(zips[-1])
    member = next(n for n in z.namelist() if n.endswith(suffix) and "/UTF-8/" in n)
    return json.load(io.TextIOWrapper(z.open(member), encoding="utf-8"))["features"]


# S12's columns from S12_006 on are four a year from 2011: 重複コード,
# データ有無コード, 備考, 乗降客数.
S12_FIRST_YEAR = 2011
S12_FIRST_COLUMN = 6


def ridership(directory):
    """{S12 station code: (name, passengers a day, year)}: for each feature,
    the latest year with data (データ有無コード 1), when the number is on
    that feature (重複コード 1) and not 0."""
    out = {}
    for f in features(directory, "S12", "_NumberOfPassengers.geojson"):
        p = f["properties"]
        years = []
        col, year = S12_FIRST_COLUMN, S12_FIRST_YEAR
        while f"S12_{col + 3:03d}" in p:
            years.append((year, *(p[f"S12_{c:03d}"] for c in range(col, col + 4))))
            col, year = col + 4, year + 1
        for year, dup, has, _, count in reversed(years):
            if has != 1:
                continue
            if dup == 1 and count:
                out[p["S12_001c"]] = (p["S12_001"], count, year)
            break
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="work/jp-ksj-n02")
    parser.add_argument("--out", default="work/jp-ksj-n02/records.ndjson.gz")
    args = parser.parse_args()

    directory = pathlib.Path(args.dir)
    riders = ridership(directory)
    groups = {}
    for f in features(directory, "N02", "_Station.geojson"):
        p = f["properties"]
        if p["N02_001"] not in RAILWAY_CLASS:
            sys.exit(f"unknown 鉄道区分コード {p['N02_001']!r} at station {p['N02_005c']}")
        groups.setdefault(p["N02_005g"], []).append(f)

    out = pathlib.Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    n = with_riders = 0
    years = {}
    # mtime=0 and no file name, so that the same input gives the same bytes
    # and the same hash in sources.lock.json.
    with open(out, "wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        for code in sorted(groups):
            members = groups[code]
            names = {m["properties"]["N02_005"] for m in members}
            if len(names) != 1:
                sys.exit(f"group {code} has several names: {sorted(names)}")
            name = names.pop()
            # The group's own station: the one whose code is the group's.
            rep = next((m for m in members if m["properties"]["N02_005c"] == code), members[0])
            points = [midpoint(m["geometry"]["coordinates"]) for m in members]
            lon = sum(x for x, _ in points) / len(points)
            lat = sum(y for _, y in points) / len(points)
            # N02 names a station without 駅 (新宿), except where 駅 is part of
            # the name (富山駅, a tram stop in front of the station).
            if name.endswith("駅"):
                record_names = [{"name": name, "lang": "ja"}]
            else:
                record_names = [{"name": name + "駅", "lang": "ja"}, {"name": name, "lang": "ja", "short": True}]
            # 新宿's 山手線 is four features (one per pair of tracks).
            lines = list(dict.fromkeys((m["properties"]["N02_003"], m["properties"]["N02_004"]) for m in members))
            codes = dict.fromkeys(m["properties"]["N02_005c"] for m in members)
            counted = [riders[c] for c in codes if c in riders and riders[c][0] == name]
            record = {
                "id": f"jp-ksj-n02:{code}",
                "kind": "poi",
                "category": rep["properties"]["N02_001"],
                "name": record_names[0]["name"],
                "names": record_names,
                "lon": round(lon, 6),
                "lat": round(lat, 6),
                "country": "JP",
                "lines": [{"name": line, "operator": operator} for line, operator in lines],
                "sources": [{"dataset": "N02", "license": "CC-BY-4.0"}],
            }
            if counted:
                record["importance"] = {"ridership": sum(c for _, c, _ in counted)}
                record["sources"].append({"dataset": "S12", "license": "CC-BY-4.0"})
                with_riders += 1
                for _, _, y in counted:
                    years[y] = years.get(y, 0) + 1
            gz.write((json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
            n += 1
    stats = {"records": n, "features": sum(len(v) for v in groups.values()), "with_ridership": with_riders,
             "ridership_years": dict(sorted(years.items()))}
    (out.parent / "records.stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print(json.dumps(stats), file=sys.stderr)


if __name__ == "__main__":
    main()
