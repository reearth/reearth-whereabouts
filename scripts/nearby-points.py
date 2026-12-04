#!/usr/bin/env python3
"""The test sets of docs/api.md, `GET /v1/places/near`: a point in each city,
and the city expected first there, for scripts/measure-nearby.ts.

    python3 scripts/nearby-points.py work/geonames/records.ndjson.gz \\
        --population 100000 --metres 500 > points-500m.json
    python3 scripts/nearby-points.py work/geonames/records.ndjson.gz \\
        --population 500000 --metres 3000 > points-3km.json

Every city (GeoNames' PPL, PPLA to PPLA3, PPLC and PPLG) of at least
--population people, and a point --metres from its own, in a direction
taken from a hash of its id, so that the set is the same on every run.
"""

import argparse
import gzip
import hashlib
import json
import math
import sys

CITY = {"P.PPL", "P.PPLA", "P.PPLA2", "P.PPLA3", "P.PPLC", "P.PPLG"}
METRES_PER_DEGREE = 111195


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("records", help="work/geonames/records.ndjson.gz")
    parser.add_argument("--population", type=int, default=100000)
    parser.add_argument("--metres", type=float, default=500)
    args = parser.parse_args()
    out = []
    with gzip.open(args.records, "rt", encoding="utf-8") as f:
        for line in f:
            r = json.loads(line)
            if r.get("category") not in CITY or r.get("importance", {}).get("population", 0) < args.population:
                continue
            angle = math.radians(int(hashlib.sha256(r["id"].encode()).hexdigest()[:8], 16) % 360)
            d = args.metres / METRES_PER_DEGREE
            out.append({
                "id": r["id"],
                "name": r["name"],
                "lat": round(r["lat"] + d * math.cos(angle), 5),
                "lon": round(r["lon"] + d * math.sin(angle) / max(0.1, math.cos(math.radians(r["lat"]))), 5),
            })
    json.dump(out, sys.stdout, ensure_ascii=False)
    print(f"{len(out)} points", file=sys.stderr)


if __name__ == "__main__":
    main()
