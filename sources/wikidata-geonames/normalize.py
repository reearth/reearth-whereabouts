#!/usr/bin/env python3
"""Turn fetch.py's answer into records of names alone: one per GeoNames
feature, `geonames:<id>`, with the Japanese names Wikidata gives it.

    python3 sources/wikidata-geonames/normalize.py --dir work/wikidata-geonames --out work/wikidata-geonames/records.ndjson.gz

They are not places of their own: the POI pipeline adds their names to the
GeoNames records of the same id (pipeline/pois.py, `names`) and credits
Wikidata for them. `importance.sitelinks` is how many Wikipedia articles the
item has, which orders namesakes (高尾山 in 八王子市 before eight others). The label is kept, and of the aliases only those that
name the feature as its label does: ending in the label's last character, its
kind (華厳の滝 for 華厳滝, びわ湖 for 琵琶湖), or written in kana alone, a
reading (びわこ). Other aliases are epithets and old names (近畿の水瓶,
淡海, Mother Lake), which a POI should not be found by. An item listed
twice for one GeoNames id (two items share it) gives the names of both.
"""

import argparse
import gzip
import json
import re
import sys

_KANA = re.compile(r"^[ぁ-ゟ゠-ヿー・ 　]+$")
_JA = re.compile(r"[぀-ヿ一-鿿]")


def literal(cell):
    """A TSV cell of the query service: "text"@ja or "text", unquoted."""
    cell = cell.strip()
    if cell.endswith("@ja"):
        cell = cell[:-3]
    if len(cell) >= 2 and cell[0] == cell[-1] == '"':
        cell = cell[1:-1]
    return cell.replace('\\"', '"').replace("\\\\", "\\")


def kept_aliases(label, aliases):
    return [a for a in aliases if a and a != label and _JA.search(a)
            and (a.endswith(label[-1]) or _KANA.match(a))]


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dir", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    names, links = {}, {}
    with open(f"{args.dir}/labels.tsv", encoding="utf-8") as f:
        next(f)
        for line in f:
            cells = line.rstrip("\n").split("\t")
            if len(cells) < 3:
                continue
            gid, label = literal(cells[1]), literal(cells[2])
            if not gid.isdigit() or not _JA.search(label):
                continue
            count = literal(cells[3]).split("^^")[0].strip('"') if len(cells) > 3 else "0"
            links[gid] = max(links.get(gid, 0), int(count) if count.isdigit() else 0)
            aliases = literal(cells[4]).split("|") if len(cells) > 4 else []
            have = names.setdefault(gid, [])
            for n in [label, *kept_aliases(label, aliases)]:
                if n not in have:
                    have.append(n)
    with gzip.open(args.out, "wt", encoding="utf-8") as out:
        for gid, ns in names.items():
            out.write(json.dumps({"id": f"geonames:{gid}", "names": [{"name": n, "lang": "ja"} for n in ns],
                                  "importance": {"sitelinks": links.get(gid, 0)},
                                  "sources": [{"dataset": "Wikidata", "license": "CC0-1.0"}]}, ensure_ascii=False) + "\n")
    stats = {"records": len(names), "names": sum(len(v) for v in names.values())}
    with open(f"{args.dir}/records.stats.json", "w") as f:
        json.dump(stats, f)
    print(f"wikidata-geonames: {stats}", file=sys.stderr)


if __name__ == "__main__":
    main()
