#!/usr/bin/env python3
"""Turn the GeoNames dump into intermediate records (schema/record.schema.json).

    python3 sources/geonames/normalize.py --dir work/geonames --out work/geonames/records.ndjson.gz

Reads allCountries and alternateNamesV2 from --dir, as .zip or unzipped .txt,
and writes one record per feature, every feature class included, in
allCountries order. Which classes and which names go into an index is the
pipeline's decision, not this script's.

Names come from alternateNamesV2, which has the flags that allCountries'
alternatenames column drops (preferred, short, colloquial, historic, from, to).
That column also carries GeoNames' ASCII transliterations, which are in no
other file; a name found in the column but not in alternateNamesV2 is kept as
`transliterated`.

The two files are joined on geonameid without holding either in memory: the
first pass numbers allCountries' rows, the second writes the alternate names
tagged with their row number to a temporary file, sorted by it only if they are
not in that order already, and the third walks both together.
"""

import argparse
import array
import collections
import contextlib
import gzip
import io
import json
import os
import pathlib
import re
import resource
import subprocess
import sys
import tempfile
import time
import unicodedata
import zipfile

# allCountries columns (readme.txt, "geoname" table); there is no header row.
GEONAMEID, NAME, ASCIINAME, ALTERNATES, LAT, LON, FCLASS, FCODE, COUNTRY = range(9)
POPULATION = 14
# The alternatenames column is varchar(10000); at that length its last name
# may be cut short.
ALTERNATES_MAX = 10000

# alternateNamesV2 columns.
A_GID, A_LANG, A_NAME, A_PREF, A_SHORT, A_COLL, A_HIST, A_FROM, A_TO = range(1, 10)

# isolanguage values that are identifiers, not names. Kept under `codes`.
CODES = {"post", "iata", "icao", "faac", "unlc", "lauc", "uicn", "nuts", "geoid", "tcid"}
# Neither names nor identifiers: website links (mostly Wikipedia) and IPA
# pronunciations.
DROPPED = {"link", "phon"}
# Pseudo-languages that are names, and what they mean.
PSEUDO = {
    "abbr": {"abbreviation": True},
    "fr_1793": {"lang": "fr", "historic": True},  # French Revolution names
    "piny": {"lang": "zh-Latn-pinyin"},
}
# Letters NFKD does not take apart.
LETTERS = str.maketrans({"ł": "l", "Ł": "L", "ø": "o", "Ø": "O", "đ": "d", "Đ": "D", "ß": "ss",
                         "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ı": "i", "þ": "th", "ð": "d"})
LANG = re.compile(r"^[a-z]{2,3}([-_][A-Za-z0-9]+)*$")
HIRAGANA = re.compile(r"^[\u3041-\u309f\u30fc\u30fb\s]+$")
WIKIDATA = re.compile(r"^Q[0-9]+$")
COUNTRY_CODE = re.compile(r"^[A-Z]{2}$")


def open_text(directory, stem):
    """<stem>.zip's <stem>.txt, streamed, or <stem>.txt."""
    z = directory / f"{stem}.zip"
    if z.exists():
        member = zipfile.ZipFile(z).open(f"{stem}.txt")
        return io.TextIOWrapper(member, encoding="utf-8", newline="\n")
    return open(directory / f"{stem}.txt", encoding="utf-8", newline="\n")


@contextlib.contextmanager
def open_output(path, compress):
    if not compress:
        with open(path, "w", encoding="utf-8") as f:
            yield f
        return
    # No name and no timestamp in the gzip header, so the same records give
    # the same bytes and the same hash in sources.lock.json.
    with open(path, "wb") as raw, gzip.GzipFile(
        filename="", fileobj=raw, mode="wb", compresslevel=1, mtime=0
    ) as gz, io.TextIOWrapper(gz, encoding="utf-8", newline="\n") as text:
        yield text


def number_rows(directory):
    """geonameid -> row number in allCountries, as a flat array (ids are dense,
    about 14 million, so 4 bytes each)."""
    pos = array.array("i")
    rows = 0
    with open_text(directory, "allCountries") as f:
        for rows, line in enumerate(f):
            gid = int(line[: line.index("\t")])
            if gid >= len(pos):
                pos.extend(array.array("i", [-1]) * (gid - len(pos) + (1 << 20)))
            pos[gid] = rows
    return pos, rows + 1


def tag_alternates(directory, pos, tmp):
    """Alternate names to `tmp`, each line prefixed by its feature's row
    number. Returns whether they came out in row order, and a count of names
    whose feature is not in allCountries."""
    in_order, last, orphans = True, -1, 0
    with open_text(directory, "alternateNamesV2") as f, open(tmp, "w", encoding="utf-8") as out:
        for line in f:
            cols = line.split("\t", 3)
            if cols[A_LANG] in DROPPED:
                continue
            gid = int(cols[A_GID])
            row = pos[gid] if gid < len(pos) else -1
            if row < 0:
                orphans += 1
                continue
            if row < last:
                in_order = False
            last = row
            out.write(f"{row}\t{line}")
    return in_order, orphans


def sort_by_row(tmp, workdir):
    sorted_path = tmp + ".sorted"
    env = {**os.environ, "LC_ALL": "C"}
    # -s keeps alternateNamesV2's own order within a feature.
    subprocess.run(
        ["sort", "-t", "\t", "-k1,1n", "-s", "-S", "1G", "-T", str(workdir), "-o", sorted_path, tmp],
        check=True,
        env=env,
    )
    os.replace(sorted_path, tmp)


def grouped(path):
    """(row, [alternate name columns]) in row order."""
    with open(path, encoding="utf-8", newline="\n") as f:
        current, group = None, []
        for line in f:
            row_s, rest = line.split("\t", 1)
            row = int(row_s)
            if row != current:
                if group:
                    yield current, group
                current, group = row, []
            group.append(rest.rstrip("\n").split("\t"))
        if group:
            yield current, group


def current(name):
    # The rule pipeline/policy.py indexes and ranks by.
    return not (name.get("colloquial") or name.get("historic") or "to" in name)


def fold(s):
    """Accents off and case folded: what GeoNames' transliteration of a name
    in a Latin script comes to."""
    s = unicodedata.normalize("NFKD", s.translate(LETTERS))
    return "".join(c for c in s if not unicodedata.combining(c)).casefold()


def build_record(row, alternates, stats):
    main = row[NAME].strip()
    if not main or not row[LAT] or not row[LON]:
        stats["skipped: no name or position"] += 1
        return None

    names, seen = [], set()

    def add(entry):
        key = tuple(sorted(entry.items()))
        if key not in seen:
            seen.add(key)
            names.append(entry)

    add({"name": main})
    ascii_name = row[ASCIINAME].strip()
    if ascii_name and ascii_name != main:
        add({"name": ascii_name, "transliterated": True})

    # Every string alternateNamesV2 has for the feature, and the pieces a
    # comma inside one of them was cut into in the alternatenames column.
    known = {main, ascii_name}
    links, codes = {}, collections.defaultdict(list)
    for a in alternates:
        lang, value = a[A_LANG], a[A_NAME].strip()
        if not value:
            continue
        known.add(value)
        known.update(p.strip() for p in value.split(","))
        if lang == "wkdt":
            # A handful of features carry two QIDs; the first is kept.
            if WIKIDATA.match(value) and "wikidata" not in links:
                links["wikidata"] = value
            continue
        if lang in CODES:
            if value not in codes[lang]:
                codes[lang].append(value)
            stats[f"codes: {lang}"] += 1
            continue
        entry = {}
        if lang in PSEUDO:
            entry.update(PSEUDO[lang])
        elif lang:
            if LANG.match(lang):
                entry["lang"] = lang
            else:
                stats[f"unknown language code: {lang}"] += 1
        if a[A_PREF] == "1":
            entry["preferred"] = True
        if a[A_SHORT] == "1":
            entry["short"] = True
        if a[A_COLL] == "1":
            if lang == "ja" and HIRAGANA.match(value):
                # GeoNames flags about 1,460 hiragana readings of Japanese
                # names colloquial (とうきょうたわー for Tokyo Tower), and
                # leaves 47,000 others unflagged. They are readings, not
                # slang, and typing one should find the place.
                entry["reading"] = True
                stats["names: colloquial hiragana taken as a reading"] += 1
            else:
                entry["colloquial"] = True
        if a[A_HIST] == "1":
            entry["historic"] = True
        if len(a) > A_FROM and a[A_FROM]:
            entry["from"] = a[A_FROM]
        if len(a) > A_TO and a[A_TO]:
            entry["to"] = a[A_TO]
        # About 39,000 alternate names hold several names separated by commas
        # ("Տլորս, Տլուս, Տղույք"); real names with a comma are rarer. Each
        # piece is a name, as it is in the alternatenames column.
        pieces = [p.strip() for p in value.split(",")]
        if len(pieces) > 1:
            stats["names: split at commas"] += 1
        for p in pieces:
            if p:
                add({"name": p, **entry})

    # A transliteration of a colloquial or historic name is one too: Mumbai's
    # column has "Bombejus", from the Lithuanian "Bombėjus". GeoNames does not
    # say which name a transliteration came from, so it takes the flags of
    # the names it is the accent-free form of, unless a current name is also
    # one. Transliterations from other scripts cannot be traced this way and
    # stay unflagged.
    folds_current, folds_old = set(), {}
    for n in names:
        if current(n):
            folds_current.add(fold(n["name"]))
        else:
            flags = folds_old.setdefault(fold(n["name"]), {})
            flags.update({k: True for k in ("colloquial", "historic") if n.get(k)})
            if "to" in n and not n.get("colloquial"):
                flags["historic"] = True

    ascii_folds = {f for f in folds_old if f.isascii()}
    untraced = 0
    column = row[ALTERNATES]
    pieces = column.split(",") if column else []
    if len(column) >= ALTERNATES_MAX - 10 and pieces:
        pieces.pop()  # possibly cut short
    for p in pieces:
        p = p.strip()
        if p and p not in known:
            known.add(p)
            entry = {"name": p, "transliterated": True}
            f = fold(p)
            if f not in folds_current and f in folds_old:
                entry.update(folds_old[f])
                stats["names: transliterated from a colloquial or historic name"] += 1
            elif f not in folds_current and not folds_old.keys() <= ascii_folds:
                untraced += 1
            add(entry)
            stats["names: transliterated from the column"] += 1
    if untraced:
        # Transliterations that may come from a colloquial or historic name
        # in another script, and are indexed anyway.
        stats["records: transliterations not traced, beside old names in another script"] += 1

    try:
        lon, lat = float(row[LON]), float(row[LAT])
    except ValueError:
        stats["skipped: no name or position"] += 1
        return None

    fclass, fcode = row[FCLASS], row[FCODE]
    record = {
        "id": f"geonames:{row[GEONAMEID]}",
        "kind": "poi" if fclass in ("S", "R") else "place",
    }
    if fclass:
        record["category"] = f"{fclass}.{fcode}" if fcode else fclass
    record["name"] = main
    record["names"] = names
    record["lon"] = lon
    record["lat"] = lat
    if COUNTRY_CODE.match(row[COUNTRY]):
        record["country"] = row[COUNTRY]
    population = int(row[POPULATION] or 0) if len(row) > POPULATION else 0
    record["importance"] = {
        "population": max(population, 0),
        "names_count": len({n["name"] for n in names if current(n)}),
    }
    if links:
        record["links"] = links
    if codes:
        record["codes"] = dict(codes)
    for n in names:
        for flag in ("colloquial", "historic"):
            if n.get(flag):
                stats[f"names: {flag}"] += 1
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="work/geonames", help="where fetch.py put the files")
    parser.add_argument("--out", default="work/geonames/records.ndjson.gz")
    args = parser.parse_args()

    directory = pathlib.Path(args.dir)
    out = pathlib.Path(args.out)
    t0 = time.time()

    pos, rows = number_rows(directory)
    print(f"numbered {rows:,} features ({time.time() - t0:.0f} s)", file=sys.stderr)

    stats = collections.Counter()
    with tempfile.TemporaryDirectory(dir=out.parent) as workdir:
        tmp = os.path.join(workdir, "alternates.tsv")
        in_order, orphans = tag_alternates(directory, pos, tmp)
        stats["alternate names without a feature"] = orphans
        print(f"tagged alternate names, {'in order' if in_order else 'sorting'} ({time.time() - t0:.0f} s)", file=sys.stderr)
        if not in_order:
            sort_by_row(tmp, workdir)
        del pos

        part = out.with_name(out.name + ".part")
        written = 0
        with open_text(directory, "allCountries") as f, open_output(part, out.suffix == ".gz") as sink:
            groups = grouped(tmp)
            pending = next(groups, None)
            for i, line in enumerate(f):
                alternates = []
                if pending is not None and pending[0] == i:
                    alternates = pending[1]
                    pending = next(groups, None)
                record = build_record(line.rstrip("\n").split("\t"), alternates, stats)
                if record is None:
                    continue
                sink.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
                sink.write("\n")
                written += 1
        os.replace(part, out)

    stats["records"] = written
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # ru_maxrss is bytes on macOS and kilobytes on Linux.
    peak_mb = peak / (1 << 20) if sys.platform == "darwin" else peak / 1024
    summary = {
        "records": written,
        "features": rows,
        "seconds": round(time.time() - t0),
        "peak_rss_mb": round(peak_mb),
        "stats": dict(sorted(stats.items())),
    }
    out.with_name(out.name.split(".")[0] + ".stats.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=2), file=sys.stderr)


if __name__ == "__main__":
    main()
