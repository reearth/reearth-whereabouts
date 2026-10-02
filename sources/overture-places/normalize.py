#!/usr/bin/env python3
"""Overture places, as fetch.py extracted them, into intermediate records.

    python3 sources/overture-places/normalize.py --dir work/overture-places --out work/overture-places/records.ndjson.gz

Standard library only: fetch.py has already turned the GeoParquet into NDJSON.
One record per place, every category and confidence kept; which of them an
index uses is the index definition's decision (indexes/pois-jp.json). What
becomes of each Overture column is in README.md.

Writes <out> and, beside it, records.stats.json with the counts.
"""

import argparse
import contextlib
import gzip
import io
import json
import pathlib
import sys
from collections import Counter

ID = "overture-places"
# Name variants (Overture's names.rules[].variant) and what they become.
# `language` is the name in a language (Overture's own common names are
# empty for Japan), `official` and `alternate` are other names, `short` a
# short form.
VARIANT_FLAGS = {"language": {}, "official": {}, "alternate": {}, "short": {"short": True}}


@contextlib.contextmanager
def gzip_text(path):
    # No name and no timestamp in the gzip header, so the same records give
    # the same bytes and the same hash in sources.lock.json.
    with open(path, "wb") as raw, gzip.GzipFile(
        filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0
    ) as gz, io.TextIOWrapper(gz, encoding="utf-8", newline="\n") as text:
        yield text


def clean(s):
    return " ".join(s.split()) if isinstance(s, str) else ""


def build_record(row, stats):
    primary = clean((row.get("names") or {}).get("primary"))
    if not primary or row.get("lon") is None or row.get("lat") is None:
        stats["skipped: no name or position"] += 1
        return None
    if row.get("operating_status") in ("permanently_closed", "temporarily_closed"):
        stats[f"skipped: {row['operating_status']}"] += 1
        return None

    rules = [r for r in (row["names"].get("rules") or []) if r.get("variant") == "language" and clean(r.get("value"))]
    brand = row.get("brand") or {}
    branded = brand.get("wikidata") or (brand.get("names") or {}).get("primary")
    if rules and branded and not any(clean(r["value"]).casefold() in primary.casefold()
                                   or primary.casefold() in clean(r["value"]).casefold() for r in rules):
        # A branch named alone ("松阪店"), with its brand's names as its
        # language names ("マクドナルド", "McDonald's"): AllThePlaces' way.
        # The brand goes before the branch, in each language.
        langs = {r.get("language"): clean(r["value"]) for r in rules}
        lead = langs.get("ja") or next(iter(langs.values()))
        primary = f"{lead} {primary}"
        for r in rules:
            r["value"] = f"{clean(r['value'])} {clean(row['names']['primary'])}"
        stats["names: brand put before a branch name"] += 1

    names, seen = [{"name": primary}], {(primary, None, ())}

    def add(name, lang=None, **flags):
        name = clean(name)
        key = (name, lang, tuple(sorted(flags)))
        if not name or key in seen:
            return
        seen.add(key)
        entry = {"name": name}
        if lang:
            entry["lang"] = lang
        entry.update(flags)
        names.append(entry)

    for lang, value in ((row["names"].get("common") or {}).items()):
        add(value, lang.replace("_", "-"))
        stats["names: common"] += 1
    for rule in row["names"].get("rules") or []:
        variant = rule.get("variant")
        if variant not in VARIANT_FLAGS:
            stats[f"names: variant {variant} dropped"] += 1
            continue
        if rule.get("between") or rule.get("side") or rule.get("perspectives"):
            # A name for part of a line, or for some countries' point of
            # view; neither applies to a point POI.
            stats["names: scoped rule dropped"] += 1
            continue
        lang = rule.get("language")
        add(rule.get("value"), lang.replace("_", "-") if lang else None, **VARIANT_FLAGS[variant])
        stats[f"names: {variant}"] += 1

    record = {
        "id": f"{ID}:{row['id']}",
        "kind": "poi",
        "name": primary,
        "names": names,
        "lon": round(float(row["lon"]), 7),
        "lat": round(float(row["lat"]), 7),
    }
    taxonomy = row.get("taxonomy") or {}
    if taxonomy.get("primary"):
        record["category"] = taxonomy["primary"]
        record["category_path"] = list(taxonomy.get("hierarchy") or [taxonomy["primary"]])
    else:
        stats["no category"] += 1

    addresses = row.get("addresses") or []
    address = addresses[0] if addresses else {}
    if address.get("country"):
        record["country"] = address["country"]
    fields = {k: clean(address.get(k)) for k in ("freeform", "locality", "region", "postcode")}
    fields = {k: v for k, v in fields.items() if v}
    if fields:
        record["address"] = fields
    if row.get("confidence") is not None:
        record["confidence"] = round(float(row["confidence"]), 4)

    brand = row.get("brand") or {}
    brand_name = clean(((brand.get("names") or {}).get("primary")))
    if brand_name or brand.get("wikidata"):
        record["brand"] = {}
        if brand_name:
            record["brand"]["name"] = brand_name
        if brand.get("wikidata"):
            record["brand"]["wikidata"] = brand["wikidata"]
        stats["brand"] += 1

    # Who contributed the record and under what license; the pipeline turns
    # these into the attribution a result carries. Overture's own entries
    # (the confidence it computed) are CDLA-Permissive-2.0 like Overture.
    sources = []
    for s in row.get("sources") or []:
        entry = {"dataset": s.get("dataset") or "", "license": s.get("license") or ""}
        if s.get("record_id"):
            entry["record_id"] = s["record_id"]
        if entry not in sources:
            sources.append(entry)
    record["sources"] = sources
    stats["sources: " + "+".join(sorted({s["dataset"] for s in sources}))] += 1
    stats["records"] += 1
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="work/overture-places")
    parser.add_argument("--out", default="work/overture-places/records.ndjson.gz")
    parser.add_argument("--country", default="JP")
    args = parser.parse_args()

    src = pathlib.Path(args.dir) / f"places-{args.country}.ndjson.gz"
    stats = Counter()
    with gzip.open(src, "rt", encoding="utf-8") as f, gzip_text(args.out) as out:
        for line in f:
            stats["rows"] += 1
            record = build_record(json.loads(line), stats)
            if record:
                out.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    stats_path = pathlib.Path(args.out).with_name("records.stats.json")
    stats_path.write_text(json.dumps(dict(sorted(stats.items())), indent=2, ensure_ascii=False) + "\n")
    print(json.dumps(dict(sorted(stats.items())), indent=2, ensure_ascii=False), file=sys.stderr)


if __name__ == "__main__":
    main()
