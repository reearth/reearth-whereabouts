#!/usr/bin/env python3
"""Fetch the roads of 関東, or of Japan, from Overture's transportation theme.

    work/venv/bin/python -I pipeline/drive-route/fetch.py work/drive-route [--release 2026-11-18.0] [--region kanto|japan]

Writes segments.parquet (the roads a car may use, by class, with each
one's line as WKB, its `names.primary`, its `routes`, and the OSM ways it
came from as `osm_ways`, each a way id read from `sources[].record_id`
"w31888638@18" and the `between` it covers, none for all of the segment,
for motorroads.py's tags), connectors.parquet
(every connector in the region, with its point and the OSM node it came
from, `sources[].record_id` "n622324957@5" read as 622324957, for
junctions.py's names) and release.txt into the directory, read from Overture's public bucket with DuckDB, only the row
groups whose bbox meets the region's boxes. Japan is seven boxes that leave
out Korea's 鬱陵島 and Russia's 国後島 (but not all of the 歯舞 islets), and
the Ogasawara islands; a segment crossing a box's edge is kept if it meets
any box. The build measured in README.md was fetched with four boxes, which
cut off 福江島 west of 128.9° and took in 鬱陵島 and 国後島.
"""

import argparse
import os

MEMORY_LIMIT = os.environ.get("FETCH_MEMORY_LIMIT", "4GB")

import duckdb

REGIONS = {  # boxes as lon, lat, lon, lat
    "kanto": [(138.35, 34.85, 140.95, 37.20)],  # 東京, 神奈川, 埼玉, 千葉, 茨城, 栃木, 群馬
    "japan": [
        (128.9, 30.9, 130.8, 34.75),  # 九州 west, 対馬
        (128.0, 31.8, 128.9, 33.5),  # 五島 west of 128.9 (福江島), 男女群島
        (131.3, 30.9, 142.1, 41.35),  # 本州, 四国, 九州 east
        (130.8, 30.9, 131.3, 35.0),  # 関門 and 見島, south of 鬱陵島
        (139.3, 41.35, 145.35, 45.6),  # 北海道 west of 国後島
        (145.35, 41.35, 146.0, 43.6),  # 根室, south of 国後島
        (122.9, 24.0, 131.4, 30.9),  # 沖縄, 奄美
    ],
}
CLASSES = ("motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "service")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--release", default="2026-11-18.0")
    ap.add_argument("--region", default="kanto", choices=sorted(REGIONS))
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; SET s3_region='us-west-2'; SET geometry_always_xy = true;")
    # DuckDB takes 80% of the memory by default: 14.8 GB of a 16 GB runner
    # for all of Japan, where the copies only filter and write rows (関東
    # peaks at 2.5 GB with 4 GB). The rows come out in another order each
    # run, cap or not; prepare.py numbers segments and connectors by id, so
    # its tsv files are the same whatever the order (the parquet's sha256 in
    # source.sha256, and so drive.mokuji's bytes, are not). Not keeping the
    # order lets DuckDB write with less memory.
    con.execute(f"SET memory_limit = '{MEMORY_LIMIT}'; SET preserve_insertion_order = false;")
    box = "(" + " OR ".join(f"(bbox.xmin < {b[2]} AND bbox.xmax > {b[0]} AND bbox.ymin < {b[3]} AND bbox.ymax > {b[1]})" for b in REGIONS[a.region]) + ")"
    base = f"s3://overturemaps-us-west-2/release/{a.release}/theme=transportation"
    classes = ", ".join(f"'{c}'" for c in CLASSES)
    con.execute(f"""COPY (
        SELECT id, class, subclass, connectors, access_restrictions, speed_limits, prohibited_transitions,
               ST_Length_Spheroid(geometry) AS length, ST_AsWKB(geometry) AS geometry, names.primary AS name,
               list_transform(routes, lambda r: struct_pack(name := r.name, network := r.network, ref := r.ref, "between" := r."between")) AS routes,
               list_transform(list_filter(sources, lambda s: s.dataset = 'OpenStreetMap' AND s.record_id LIKE 'w%'),
                              lambda s: struct_pack(way := TRY_CAST(regexp_extract(s.record_id, '^w([0-9]+)', 1) AS BIGINT), "between" := s."between")) AS osm_ways
        FROM read_parquet('{base}/type=segment/*', hive_partitioning=1)
        WHERE {box} AND subtype = 'road' AND class IN ({classes})
    ) TO '{a.out}/segments.parquet' (FORMAT parquet)""")
    con.execute(f"""COPY (
        SELECT id, ST_X(geometry) AS lon, ST_Y(geometry) AS lat,
               TRY_CAST(regexp_extract(list_filter(sources, lambda s: s.dataset = 'OpenStreetMap' AND s.record_id LIKE 'n%')[1].record_id, '^n([0-9]+)', 1) AS BIGINT) AS osm_node
        FROM read_parquet('{base}/type=connector/*', hive_partitioning=1)
        WHERE {box}
    ) TO '{a.out}/connectors.parquet' (FORMAT parquet)""")
    with open(f"{a.out}/release.txt", "w") as f:
        f.write(a.release + "\n")
    for row in con.execute(f"SELECT class, count(*), round(sum(length) / 1000) FROM '{a.out}/segments.parquet' GROUP BY 1 ORDER BY 2 DESC").fetchall():
        print(*row)


if __name__ == "__main__":
    main()
