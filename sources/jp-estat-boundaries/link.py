#!/usr/bin/env python3
"""Link census small areas to the Address Base Registry's 町字.

Copied from mokuji's demo/reverse/link.py at 51b710c (pipeline/jp.py runs it
for the jp-reverse file); the one change is that the registry's addresses
are normalized by the mokuji package this repository depends on
(node_modules/mokuji).

The town-level index in ../addresses answers an address with a point; this
index answers a point with a polygon. To go from the one to the other — find an
address, get its boundary — each polygon here is given the keys the town index
answers with: the registry's town address, normalized exactly as the town
index's `ja-address` tokenizer normalizes it, so the term a town lookup
returns is a term this index holds.

There is no published table to join on. The registry's position table has a
column for the census small area (`cns_bnd_s_area_kcode`), and in the
2026-11-15 release it is empty in every row. So the link is made the way a
person would make it, and each one says how:

  name      the municipality code agrees and the names agree, once numerals,
            ヶ/ケ, の/ノ, 大字 and 字 are folded and a parenthesized note is
            dropped
  within    the census area is a part of a registry 町字, which its name begins
            with: the census divides some 大字 the registry does not
  point     the registry's own representative point for the 町字 falls inside
            the polygon
  oaza      none of those, so the 町字 takes the polygons of its 大字・町

    python3 link.py --fullset ../addresses/abr/mt_town_fullset_all.csv \\
        --pos ../addresses/abr/pos --boundaries 'boundaries/pref??.geojson' \\
        --out links.tsv

The output is one census `KEY_CODE` per line with the keys it takes, which
`covering.py --terms links.tsv` adds to that polygon's document, and, when the
area's name names exactly one 町字, that 町字's key in a third column, which
covering.py gives the feature as its LINKED_ADDRESS.

A municipality the census names and the registry no longer has is looked for
under the ones that replaced it (successors.json): Hamamatsu's seven wards of
2020, which the registry has as the three of 2024. `--areas` writes every census
area once more, whether or not it took a key: its municipality as the
registry numbers it today, its extent, and the census's population and
households, summed over its parts (areas.tsv, which covering.py, towns.py and
municipalities.py read).
"""

import argparse
import collections
import csv
import glob
import json
import math
import pathlib
import re
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from covering import area_key, contains, rings_of

ROOT = pathlib.Path(__file__).resolve().parents[2]
TOKENIZERS = ROOT / "node_modules" / "mokuji" / "dist" / "tokenizers.js"

# The levels the town index joins into one address (../addresses/abr.py).
TOWN_LEVELS = ["pref", "county", "city", "ward", "oaza_cho", "chome", "koaza"]

KANJI = "〇一二三四五六七八九"

def successors(path=pathlib.Path(__file__).resolve().parent / "successors.json"):
    """The census's municipalities the registry has replaced, by code (PREF
    and CITY), with those that took their areas, in successors.json: 浜松市's
    seven wards of 2020, three since 2024-01-01, and whatever is replaced
    next. Where there is more than one, an area goes to the one its 町字 are
    in, and failing any to the first."""
    data = json.loads(path.read_text(encoding="utf-8"))
    return {m["code"]: m["successors"] for event in data["replaced"] for m in event["municipalities"]}


SUCCESSORS = successors()


def kanji(number):
    """An integer as the census writes it: 十一, 二十, 二十一."""
    n = int(number)
    if n >= 100:
        return "".join(KANJI[int(d)] for d in str(n))
    if n < 10:
        return KANJI[n]
    tens, ones = divmod(n, 10)
    return ("" if tens == 1 else KANJI[tens]) + "十" + ("" if ones == 0 else KANJI[ones])


WIDE = str.maketrans("０１２３４５６７８９", "0123456789")


def fold(name):
    """A place name with the differences between the two sources folded away.

    The registry writes 美園１０条 and ５丁目; the census writes 美園十条 and
    五丁目. ヶ and ケ, の and ノ, and a leading 大字 or 字 vary between them too.
    """
    name = re.sub(r"[0-9０-９]+", lambda m: kanji(m.group().translate(WIDE)), name)
    name = name.replace("ヶ", "ケ").replace("ヵ", "ケ").replace("之", "ノ").replace("の", "ノ")
    return name.replace("大字", "").replace("字", "").replace("　", "").replace(" ", "")


def normalize(texts):
    """`ja-address` over many texts, by the JS implementation of it.

    The keys have to be the town index's terms byte for byte, and the tokenizer
    that made those is implemented in Rust and in JS, not in Python. The JS one
    is checked against the Rust one by the conformance suite.
    """
    script = (
        f"import {{ jaAddress }} from {json.dumps(str(TOKENIZERS))};"
        "import { readFileSync } from 'node:fs';"
        "const lines = readFileSync(0, 'utf8').split('\\n');"
        "process.stdout.write(lines.map(jaAddress).join('\\n'));"
    )
    out = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input="\n".join(texts),
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    result = out.split("\n")
    assert len(result) == len(texts)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fullset", required=True, help="mt_town_fullset_all.csv")
    parser.add_argument("--pos", required=True, help="directory of mt_town_pos_pref*.csv")
    parser.add_argument("--boundaries", required=True, help="glob of the census GeoJSON")
    parser.add_argument("--skip", default="HCODE=8154", help="as covering.py --skip")
    parser.add_argument("--out", default="links.tsv")
    parser.add_argument(
        "--areas",
        help="also write every census area: KEY_CODE, its municipality's code "
        "today, its extent (west,south,east,north, to 10^-5 degree, outward), "
        "population and households",
    )
    args = parser.parse_args()
    skip_name, _, skip_value = args.skip.partition("=")

    # The registry: every 町字 in force, its town index key, and its own point.
    towns = {}  # (lg_code, machiaza_id) -> row
    for row in csv.DictReader(open(args.fullset, encoding="utf-8")):
        if row["ablt_date"]:
            continue
        key = "".join(row[level] for level in TOWN_LEVELS).strip()
        if key:
            towns[(row["lg_code"], row["machiaza_id"])] = (row, key)
    points = {}
    for path in sorted(glob.glob(f"{args.pos}/mt_town_pos_pref*.csv")):
        for row in csv.DictReader(open(path, encoding="utf-8")):
            if row["rep_lon"] and row["rep_lat"]:
                points[(row["lg_code"], row["machiaza_id"])] = (
                    float(row["rep_lon"]),
                    float(row["rep_lat"]),
                )
    keys = sorted({key for _, key in towns.values()})
    term_of = dict(zip(keys, normalize(keys)))
    print(f"{len(towns):,} 町字 in force, {len(keys):,} distinct keys", file=sys.stderr)

    by_name = collections.defaultdict(dict)  # municipality -> folded name -> ids
    for town_id, (row, _) in towns.items():
        chome = kanji(row["chome_number"]) + "丁目" if row["chome_number"] else ""
        names = [row["oaza_cho"] + chome]
        if row["koaza"]:
            names.append(row["oaza_cho"] + chome + row["koaza"])
        for name in names:
            by_name[row["lg_code"][:5]].setdefault(fold(name), []).append(town_id)

    # A successor the registry does not have is a mistake in successors.json;
    # a replaced municipality the registry still has, an entry no longer
    # needed. Either is said, and the first stops the build.
    in_force = {row["lg_code"][:5] for row, _ in towns.values()}
    if missing := sorted({c for cs in SUCCESSORS.values() for c in cs} - in_force):
        sys.exit(f"successors.json names {', '.join(missing)}, which the registry has no 町字 in")
    for code in sorted(SUCCESSORS.keys() & in_force):
        print(f"successors.json: {code} is in the registry still, and its entry is not used", file=sys.stderr)

    def names_in(code):
        """The registry's 町字 by folded name, under the census's municipality
        or, when the registry has replaced it, under its successors."""
        if code in by_name or code not in SUCCESSORS:
            return by_name.get(code, {})
        merged = {}
        for successor in SUCCESSORS[code]:
            for name, ids in by_name.get(successor, {}).items():
                merged.setdefault(name, []).extend(ids)
        return merged

    # The census: every polygon, by KEY_CODE, bucketed for point tests.
    areas = []  # (key_code, rings, bbox)
    totals = {}  # key_code -> [census code, west, south, east, north, population, households]
    grid = collections.defaultdict(list)
    links = collections.defaultdict(set)  # key_code -> town ids
    how = {}  # key_code -> method
    named = {}  # key_code -> the town ids its name matched
    for path in sorted(glob.glob(args.boundaries)):
        for feature in json.load(open(path, encoding="utf-8"))["features"]:
            props = feature.get("properties") or {}
            if str(props.get(skip_name)) == skip_value:
                continue
            rings = rings_of(feature.get("geometry") or {})
            if not rings:
                continue
            code = props["KEY_CODE"]
            xs = [x for r in rings for x, _ in r]
            ys = [y for r in rings for _, y in r]
            bbox = (min(xs), min(ys), max(xs), max(ys))
            # An area of several parts is one feature per part, its counts
            # spread over them, mostly on the largest.
            whole = totals.setdefault(area_key(code, props["PREF"] + props["CITY"]), [props["PREF"] + props["CITY"], *bbox, 0, 0])
            whole[1:5] = min(whole[1], bbox[0]), min(whole[2], bbox[1]), max(whole[3], bbox[2]), max(whole[4], bbox[3])
            whole[5] += int(props.get("JINKO") or 0)
            whole[6] += int(props.get("SETAI") or 0)
            at = len(areas)
            areas.append((code, rings, bbox))
            for gx in range(int(bbox[0] * 10), int(bbox[2] * 10) + 1):
                for gy in range(int(bbox[1] * 10), int(bbox[3] * 10) + 1):
                    grid[(gx, gy)].append(at)

            if code in how:
                continue  # a further part of an area already linked
            names = names_in(props["PREF"] + props["CITY"])
            name = props.get("S_NAME") or ""
            plain = fold(re.sub(r"[（(].*?[）)]", "", name))
            if fold(name) in names or plain in names:
                links[code].update(names.get(fold(name)) or names[plain])
                named[code] = set(names.get(fold(name)) or names[plain])
                how[code] = "name"
            elif plain and (within := [n for n in names if plain.startswith(n)]):
                links[code].update(names[max(within, key=len)])
                how[code] = "within"

    linked = {town for ids in links.values() for town in ids}
    agree = disagree = 0

    def holding(lon, lat):
        return [
            areas[i][0]
            for i in grid.get((int(lon * 10), int(lat * 10)), ())
            if areas[i][2][0] <= lon <= areas[i][2][2]
            and areas[i][2][1] <= lat <= areas[i][2][3]
            and contains(areas[i][1], lon, lat)
        ]

    by_town = collections.defaultdict(set)
    for code, ids in links.items():
        for town in ids:
            by_town[town].add(code)
    # A name link checked against the registry's own point, where it has one.
    for town, codes in by_town.items():
        if town in points:
            if set(holding(*points[town])) & codes:
                agree += 1
            else:
                disagree += 1

    methods = collections.Counter()
    for town in towns:
        if town in linked:
            methods["name" if any(how[c] == "name" for c in by_town[town]) else "within"] += 1
        elif town in points and (codes := holding(*points[town])):
            for code in codes:
                links[code].add(town)
                by_town[town].add(code)
            methods["point"] += 1
    for town in towns:
        if by_town.get(town):
            continue
        oaza = (town[0], town[1][:4] + "000")
        if by_town.get(oaza):
            for code in by_town[oaza]:
                links[code].add(town)
            methods["oaza"] += 1
        else:
            methods["none"] += 1

    # A piece with no small area is no 町字's: its two digits would key every
    # piece of its prefecture at once.
    for code in [c for c in links if len(c) < 9]:
        del links[code]
    with open(args.out, "w", encoding="utf-8") as out:
        for code in sorted(links):
            terms = sorted({term_of[towns[t][1]] for t in links[code]})
            # The one town its name names, when there is one: the registry's
            # address for this area, which covering.py can show for it.
            own = {term_of[towns[t][1]] for t in named.get(code, ())}
            line = f"{code}\t{' '.join(terms)}"
            out.write(f"{line}\t{own.pop()}\n" if len(own) == 1 else f"{line}\n")

    if args.areas:
        moved = collections.Counter()
        with open(args.areas, "w", encoding="utf-8") as out:
            for code in sorted(totals):
                census, west, south, east, north, population, households = totals[code]
                today = census
                if census in SUCCESSORS:
                    # The successor most of its 町字 are in, its name's above
                    # all; failing any, the first.
                    successors = SUCCESSORS[census]
                    chosen = [towns[t][0]["lg_code"][:5] for t in (named.get(code) or links.get(code, ()))]
                    votes = collections.Counter(c for c in chosen if c in successors)
                    today = votes.most_common(1)[0][0] if votes else successors[0]
                    moved[(census, today)] += 1
                box = ",".join(
                    f"{v:.5f}"
                    for v in (
                        math.floor(west * 1e5) / 1e5,
                        math.floor(south * 1e5) / 1e5,
                        math.ceil(east * 1e5) / 1e5,
                        math.ceil(north * 1e5) / 1e5,
                    )
                )
                out.write(f"{code}\t{today}\t{box}\t{population}\t{households}\n")
        for (census, today), n in sorted(moved.items()):
            print(f"  {n:6,} areas of {census} are in {today} today", file=sys.stderr)

    codes = {a[0] for a in areas}
    print(f"{len(codes):,} census areas, {len(links):,} with a key", file=sys.stderr)
    for method in ("name", "within", "point", "oaza", "none"):
        print(f"  町字 linked by {method:6} {methods[method]:8,}", file=sys.stderr)
    print(
        f"name links checked against the registry's point: {agree:,} agree, {disagree:,} do not",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
