#!/usr/bin/env python3
"""Give each town of the address file the census small areas it is drawn as.

The address file (sources/jp-abr/corpus.py town) answers a town with a point.
This adds, from link.py's links and areas and municipalities.py's table,
what a page needs to show the town before it asks for a polygon: which
census areas it is (their KEY_CODE, which /v1/jp-reverse?area_code= answers
with the polygon), their extent, and their population and households, by
which a municipality's towns can be listed largest first.

    python3 towns.py --town town.tsv --links links.tsv --areas areas.tsv \\
        --municipalities municipalities.tsv --ids town-ids.tsv --out town-areas.tsv

Each line of `--town` is `address<TAB>lon,lat<TAB>pos_level`; the payload
becomes, `|` between its parts:

    lon,lat|level|municipality code|area codes|west,south,east,north|population,households|lg_code,machiaza_id

- level is `m` for a municipality's own record and `t` for a town;
- the municipality code is the five digits of the municipality the address
  is in, as the registry numbers it today: its own, for a municipality;
- the area codes are the KEY_CODE of every census area link.py linked the
  town to, space-separated, and none for a municipality (whose polygon is
  municipalities.py's, by its code) or for a town link.py could not link;
- the extent is the union of those areas', or the municipality's, to 10^-5
  degree; empty with no area;
- population and households are the census's (2020) over those areas, each
  counted whole: a 大字 linked to the areas of its 小字 counts them all, and
  so does each 小字 linked to an area it shares. They rank towns against
  each other; they are not the town's own count. Empty with no area.
- lg_code and machiaza_id are the registry's own key of the town (the
  town master's 全国地方公共団体コード, six digits, and 町字ID, seven), from
  `--ids` (corpus.py town --ids), for joining a result to the registry's
  other tables or to records keyed by it. A municipality's own record has
  its lg_code and no machiaza_id. Without `--ids` the part is left out.

A town linked by its 大字 (link.py `oaza`) has the 大字's areas, which are
larger than it is.
"""

import argparse
import collections
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from link import normalize  # noqa: E402


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--town", required=True, help="corpus.py town --pos-level's corpus")
    parser.add_argument("--links", required=True, help="link.py's links.tsv")
    parser.add_argument("--areas", required=True, help="link.py --areas")
    parser.add_argument("--municipalities", required=True, help="municipalities.py --table")
    parser.add_argument("--ids", help="corpus.py town --ids: address, lg_code, machiaza_id")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    ids = None
    if args.ids:
        ids = {}
        for line in open(args.ids, encoding="utf-8"):
            address, lg_code, machiaza_id = line.rstrip("\n").split("\t")
            ids[address] = f"{lg_code},{machiaza_id}"

    areas_of = collections.defaultdict(list)  # normalized town key -> KEY_CODEs
    for line in open(args.links, encoding="utf-8"):
        code, keys, *_ = line.rstrip("\n").split("\t")
        for key in keys.split():
            areas_of[key].append(code)
    areas = {}
    for line in open(args.areas, encoding="utf-8"):
        code, _, box, population, households = line.rstrip("\n").split("\t")
        areas[code] = (tuple(map(float, box.split(","))), int(population), int(households))
    municipalities = {}  # normalized key -> (code, box, population, households)
    for line in open(args.municipalities, encoding="utf-8"):
        code, level, key, box, population, households = line.rstrip("\n").split("\t")
        if level == "municipality":
            municipalities[key] = (code, box, population, households)

    lines = [line.rstrip("\n").split("\t") for line in open(args.town, encoding="utf-8")]
    keys = normalize([cols[0] for cols in lines])
    linked = unlinked = 0
    with open(args.out, "w", encoding="utf-8") as out:
        for cols, key in zip(lines, keys):
            point = cols[1]
            if key in municipalities:
                code, box, population, households = municipalities[key]
                payload = [point, "m", code, "", box, f"{population},{households}"]
            else:
                # The municipality it is in: the longest that begins it (a
                # ward before its designated city).
                within = next((key[:i] for i in range(len(key) - 1, 1, -1) if key[:i] in municipalities), None)
                code = municipalities[within][0] if within else ""
                codes = sorted(set(areas_of.get(key, ())) & areas.keys())
                if codes:
                    linked += 1
                    boxes = [areas[c][0] for c in codes]
                    box = ",".join(f"{v:.5f}" for v in (
                        min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)))
                    counts = f"{sum(areas[c][1] for c in codes)},{sum(areas[c][2] for c in codes)}"
                else:
                    unlinked += 1
                    box = counts = ""
                payload = [point, "t", code, " ".join(codes), box, counts]
            if ids is not None:
                # Every address of the corpus has a row: one missing is another
                # corpus's ids, and the build stops rather than leave it empty.
                payload.append(ids[cols[0]])
            out.write("\t".join([cols[0], "|".join(payload), *cols[2:]]) + "\n")
    print(f"{linked:,} towns with census areas, {unlinked:,} without", file=sys.stderr)


if __name__ == "__main__":
    main()
