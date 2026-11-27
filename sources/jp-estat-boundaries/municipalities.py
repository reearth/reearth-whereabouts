#!/usr/bin/env python3
"""Municipalities and prefectures as polygons, from the census's small areas.

The census's small areas tile each municipality's land, so a municipality is
the union of its areas, and a prefecture the union of its municipalities:
the same boundaries, under the same terms, as the 町丁目 of /v1/jp-reverse,
with no other source to agree with them. Each area goes to its municipality
as the registry numbers it today (link.py --areas), so Hamamatsu is its three
wards of 2024; a designated city (札幌市) is the union of its wards, as the
registry gives it a code of its own (sources/jp-abr/corpus.py
municipalities). The census's water areas (HCODE=8154) are not in any area,
so a lake or bay it draws apart is a hole.

    python3 municipalities.py --areas areas.tsv \\
        --boundaries 'geojson/pref??.geojson' \\
        --fullset mt_town_fullset_all.csv --city-pos mt_city_pos_all.csv \\
        --out municipalities-corpus.tsv --table municipalities.tsv

Two outputs:

- `--out`, a corpus for `mokuji build --tokenizer space-split`: a document
  per municipality, designated city and prefecture, keyed by its address as
  the address file normalizes it (`東京都渋谷区`, `東京都`) and its code (five
  digits, PREF and CITY, as the census and the first five of the registry's
  lg_code; two for a prefecture), with the fields of `FIELDS` cut at U+001F
  and its rings, as covering.py encodes them. The union is ogr2ogr's (GDAL's
  SQLite dialect, ST_Union), simplified by ST_SimplifyPreserveTopology to
  `--tolerance` degrees (`--prefecture-tolerance` for a prefecture).
- `--table`, a line per document without the geometry: code, level,
  normalized address, extent (west,south,east,north, the union of its
  areas'), population, households. towns.py reads it. Without `--out` this is
  all that is written, from areas.tsv and the registry, and neither the
  boundaries nor GDAL are needed: what the address file's build runs.
"""

import argparse
import collections
import csv
import glob
import json
import pathlib
import subprocess
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from covering import area_key, encode, rings_of, snap  # noqa: E402
from link import normalize  # noqa: E402

FIELDS = ["CODE", "LEVEL", "PREF_NAME", "MUNICIPALITY", "POPULATION", "HOUSEHOLDS"]


def registry(fullset, city_pos):
    """Code (five digits) to (prefecture, municipality as the registry writes
    it, 郡 included), for every municipality in force and every designated
    city, and each ward's city's code."""
    names = {}
    wards = {}
    in_use = set()
    for row in csv.DictReader(open(fullset, encoding="utf-8")):
        if row["ablt_date"]:
            continue
        in_use.add(row["lg_code"])
        code = row["lg_code"][:5]
        if code not in names:
            names[code] = (row["pref"], row["county"] + row["city"] + row["ward"])
            if row["ward"]:
                wards[code] = (row["pref"], row["county"] + row["city"], row["lg_code"])
    # A designated city has a code and a point in mt_city_pos_all and no town
    # row: the nearest such code at or below its wards' (corpus.py).
    designated = sorted({row["lg_code"] for row in csv.DictReader(open(city_pos, encoding="utf-8"))} - in_use)
    city_of = {}
    for code, (pref, city, lg_code) in wards.items():
        parent = max((c for c in designated if c[:2] == lg_code[:2] and c <= lg_code), default=None)
        if parent is not None:
            city_of[code] = parent[:5]
            names.setdefault(parent[:5], (pref, city))
    return names, city_of


def dissolve(sources, group_of, tolerance=None):
    """{group: GeoJSON geometry}: the features of each source, grouped by
    `group_of(properties)` (None leaves one out), united, and simplified to
    `tolerance` degrees when one is given."""
    out = {}
    with tempfile.TemporaryDirectory() as tmp:
        for i, path in enumerate(sources):
            features = []
            for feature in json.load(open(path, encoding="utf-8"))["features"]:
                group = group_of(feature.get("properties") or {})
                if group is not None and feature.get("geometry"):
                    features.append({"type": "Feature", "properties": {"G": group}, "geometry": feature["geometry"]})
            if not features:
                continue
            grouped = pathlib.Path(tmp) / f"in{i}.geojson"
            grouped.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
            united = pathlib.Path(tmp) / f"out{i}.geojson"
            united_sql = "ST_Union(geometry)"
            if tolerance is not None:
                united_sql = f"ST_SimplifyPreserveTopology({united_sql}, {tolerance})"
            sql = f"SELECT G, {united_sql} AS geometry FROM \"in{i}\" GROUP BY G"
            subprocess.run(["ogr2ogr", "-f", "GeoJSON", str(united), str(grouped), "-nln", f"in{i}",
                            "-dialect", "SQLite", "-sql", sql], check=True)
            for feature in json.load(open(united, encoding="utf-8"))["features"]:
                if feature.get("geometry"):
                    out[feature["properties"]["G"]] = feature["geometry"]
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--areas", required=True, help="link.py --areas")
    parser.add_argument("--boundaries", help="glob of the census GeoJSON, for --out")
    parser.add_argument("--fullset", required=True, help="mt_town_fullset_all.csv")
    parser.add_argument("--city-pos", required=True, help="mt_city_pos_all.csv, for the designated cities' codes")
    parser.add_argument("--skip", default="HCODE=8154", help="as covering.py --skip")
    parser.add_argument("--decimals", type=int, default=5)
    parser.add_argument("--tolerance", type=float, default=0.00002, help="degrees; about 2 m")
    parser.add_argument("--prefecture-tolerance", type=float, default=0.0002, help="degrees; about 20 m")
    parser.add_argument("--out", help="the corpus, with the polygons; without it, only --table is written")
    parser.add_argument("--table", required=True)
    args = parser.parse_args()
    if args.out and not args.boundaries:
        parser.error("--out needs --boundaries")
    skip_name, _, skip_value = args.skip.partition("=")

    names, city_of = registry(args.fullset, args.city_pos)
    today = {}  # KEY_CODE -> municipality code today
    counts = collections.defaultdict(lambda: [0, 0])
    extent = {}
    for line in open(args.areas, encoding="utf-8"):
        code, municipality, box, population, households = line.rstrip("\n").split("\t")
        today[code] = municipality
        west, south, east, north = map(float, box.split(","))
        groups = [municipality, municipality[:2]] + ([city_of[municipality]] if municipality in city_of else [])
        for group in groups:
            counts[group][0] += int(population)
            counts[group][1] += int(households)
            w, s, e, n = extent.get(group, (west, south, east, north))
            extent[group] = (min(w, west), min(s, south), max(e, east), max(n, north))

    # Every municipality an area is in, each designated city and each
    # prefecture. One the registry does not name (13199, Tokyo's 所属未定地) has
    # no address to be found by, and is left out.
    codes = sorted({*today.values(), *city_of.values()} & names.keys())
    documents = [(code, "municipality", *names[code]) for code in codes]
    prefectures = {}
    for code in codes:
        prefectures.setdefault(code[:2], names[code][0])
    documents += [(code, "prefecture", pref, "") for code, pref in sorted(prefectures.items())]

    geometry = {}
    if args.out:
        def municipality_of(props):
            if str(props.get(skip_name)) == skip_value:
                return None
            census = props["PREF"] + props["CITY"]
            return today.get(area_key(props["KEY_CODE"], census), census)

        # Each municipality united as the census draws it, and simplified
        # only once a designated city and a prefecture have been united from
        # it: municipalities simplified each on its own no longer meet, and
        # their union would keep the slivers between them as holes.
        united = dissolve(sorted(glob.glob(args.boundaries)), municipality_of)
        with tempfile.TemporaryDirectory() as tmp:
            parts = pathlib.Path(tmp) / "municipalities.geojson"
            parts.write_text(json.dumps({"type": "FeatureCollection", "features": [
                {"type": "Feature", "properties": {"CODE": code}, "geometry": g} for code, g in united.items()]}),
                encoding="utf-8")
            geometry = dissolve([parts], lambda p: p["CODE"], args.tolerance)
            geometry.update(dissolve([parts], lambda p: city_of.get(p["CODE"]), args.tolerance))
            geometry.update(dissolve([parts], lambda p: p["CODE"][:2], args.prefecture_tolerance))

    keys = normalize([pref + name for _, _, pref, name in documents])
    scale = 10**args.decimals
    lines, table = [], []
    for (code, level, pref, name), key in zip(documents, keys):
        population, households = counts[code]
        box = ",".join(f"{v:.5f}" for v in extent[code])
        table.append(f"{code}\t{level}\t{key}\t{box}\t{population}\t{households}")
        if args.out:
            rings = snap(rings_of(geometry.get(code) or {}), scale)
            if not rings:
                sys.exit(f"{code} {key}: no polygon")
            fields = [code, level, pref, name, str(population), str(households)]
            lines.append(f"{key} {code}\t{chr(0x1F).join(fields)}|{encode(rings, scale)}")
    pathlib.Path(args.table).write_text("\n".join(table) + "\n", encoding="utf-8")
    print(f"{len(table):,} municipalities and prefectures", file=sys.stderr)
    if args.out:
        pathlib.Path(args.out).write_text("\n".join(lines) + "\n", encoding="utf-8")
        vertices = sum(line.count(",") // 2 for line in lines)
        print(f"about {vertices:,} vertices", file=sys.stderr)


if __name__ == "__main__":
    main()
