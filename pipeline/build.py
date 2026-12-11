#!/usr/bin/env python3
"""Build the mokuji files an index definition describes, from its sources'
intermediate records.

    python3 pipeline/build.py indexes/places-world.json --out build/v1

Reads, for every source the definition names, work/<source>/records.ndjson.gz
(normalize) and work/<source>/fetch.lock.json (fetch). Writes to --out:

    <shard>.mokuji      one per continent, numbered by rank, highest first
    planet.mokuji       every shard's documents in one file, if asked for
    near.mokuji         the populated places keyed by their cell, if asked for
    manifest.json       the collection, each shard with its countries
    sources.lock.json   every file read, the mokuji commit, counts
    attribution.json    credits of the sources used
    sources/<id>.ndjson.gz  the records, linked, so the build can be redone

The corpus line is the one v0 used plus the record id at the end, which is
what the API returns as `source`:

    names (U+001F separated)  display  lon  lat  population  rank  id  labels  wikidata

Everything after the first tab is the payload. Readers that split it and take
the first five columns, as v0's do, keep working. A place with names besides
its main ones has a second line, with those names and a lower rank
(policy.py); the payload is otherwise the same, so a reader that ranks by the
sixth column and lists a place once by its id needs nothing else. `labels`
(v2 on) is the place's name in each of policy.LABEL_LANGS, `ja:東京タワー`
and `en:` (the display name), U+001F separated, or empty. `wikidata` (v4 on)
is the record's Wikidata item id, `Q183536`, or empty (policy.wikidata). A
code file and the planet add the country after it, as the last column.
"""

import argparse
import concurrent.futures
import datetime
import gzip
import hashlib
import json
import os
import pathlib
import resource
import shutil
import subprocess
import sys
import time
from collections import Counter

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import formats  # noqa: E402
import geohash  # noqa: E402
import mokuji  # noqa: E402
import policy  # noqa: E402
import shard  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent


def coord(x):
    """A coordinate as the upstream wrote it, as near as a float allows:
    no trailing .0, no exponent."""
    s = repr(float(x))
    if "e" in s or "E" in s:
        s = format(x, ".7f").rstrip("0").rstrip(".")
    return s[:-2] if s.endswith(".0") else s


def read_records(path):
    opener = gzip.open if str(path).endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as f:
        for line in f:
            yield json.loads(line)


def git_state(path):
    try:
        commit = subprocess.run(["git", "-C", str(path), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        dirty = bool(subprocess.run(["git", "-C", str(path), "status", "--porcelain"], capture_output=True, text=True, check=True).stdout.strip())
        return {"commit": commit, "dirty": dirty}
    except (subprocess.CalledProcessError, FileNotFoundError):
        return {"commit": None}


def check_licenses(definition, sources):
    families = json.loads((ROOT / "schema" / "license-families.json").read_text())
    allowed = families[definition["license_family"]]
    for s in sources:
        if s["license"] not in allowed:
            sys.exit(f"{s['id']} is {s['license']}, not in the {definition['license_family']} family")
        for d in s.get("datasets", []):
            if d["license"] not in allowed:
                sys.exit(f"{s['id']} dataset {d['dataset']} is {d['license']}, not in the {definition['license_family']} family")


def run(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("definition", help="indexes/<id>.json")
    parser.add_argument("--out", required=True, help="e.g. build/v1")
    parser.add_argument("--work", default="work", help="where fetch and normalize wrote")
    parser.add_argument("--jobs", type=int, default=2, help="mokuji builds at once; the largest shard takes a few GB")
    parser.add_argument("--keep-tsv", action="store_true", help="keep the sorted corpora in <work>/build/<index>/")
    parser.add_argument("--only", default="",
                        help="planet, countries and/or near, comma separated: build only those and the manifest, "
                             "beside the other files already in --out from the same records")
    parser.add_argument("--planet-only", action="store_true", help="the same as --only planet")
    args = parser.parse_args()
    only = {p for p in args.only.split(",") if p} | ({"planet"} if args.planet_only else set())
    if only - {"planet", "countries", "near"}:
        sys.exit("--only takes planet, countries and near")

    t0 = time.time()
    definition = json.loads(pathlib.Path(args.definition).read_text())
    work = pathlib.Path(args.work)
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tsv_dir = work / "build" / definition["id"]
    tsv_dir.mkdir(parents=True, exist_ok=True)

    sources = [json.loads((ROOT / "sources" / s / "source.json").read_text()) for s in definition["sources"]]
    check_licenses(definition, sources)
    binary, mokuji_info = mokuji.ensure(work)
    if definition.get("payload") == "poi":
        # Shops, stations, landmarks: a file per country, apart from the
        # place names (pipeline/pois.py).
        import pois  # noqa: PLC0415
        return pois.build(definition, args, binary, mokuji_info, sources)

    # Shards: continents by GeoNames' country table, which the geonames
    # source fetches, plus countries built alone for measurement.
    if definition["shard"] == "continent":
        continents = shard.continents(work / "geonames" / "countryInfo.txt")
    else:
        continents = {"world": None}
    extra = definition.get("extra_shards", [])
    by_country = {c: name for name, codes in continents.items() if codes for c in codes}
    languages = shard.languages(work / "geonames" / "countryInfo.txt")
    names = list(continents) + extra
    files = {} if only else {n: open(tsv_dir / f"{n}.tsv", "w", encoding="utf-8") for n in names}
    # Country files: each country's documents alone, for a reader that ranks
    # a country's places higher (prefer=) and has to find them even when
    # none is among the planet's or the shards' first.
    country_files = definition.get("country_files", False) and (not only or "countries" in only)
    if "countries" in only and not definition.get("country_files"):
        sys.exit("--only countries needs \"country_files\": true in the definition")
    country_dir = tsv_dir / "countries"
    if country_files:
        country_dir.mkdir(exist_ok=True)
    by_file = {}
    categories = tuple(definition.get("categories", ()))
    # Code indexes (IATA): one small file per scheme, beside the shards.
    schemes = definition.get("codes", [])
    code_lines = {c: [] for c in schemes}
    license = " AND ".join(sorted({s["license"] for s in sources}))
    attribution = "; ".join(s["attribution"] for s in sources)
    build = definition.get("build", {})

    # The planet: every shard's documents in one file, for a query about no
    # place in particular. Numbered as the Worker ranks the shards' answers
    # against each other: highest rank first, then shard order, then file
    # order, which is each shard's own order among equals. The payload is the
    # shards' plus the country, as in a code file, to name the shard a result
    # stands for. It is every record, so it is streamed: through sort, with
    # the two key columns cut off on the way out, into mokuji build, which
    # reads its input whole and needs no file of it.
    planet = definition.get("planet", False) and (not only or "planet" in only)
    if "planet" in only and not definition.get("planet"):
        sys.exit("--only planet needs \"planet\": true in the definition")
    shard_order = {n: i for i, n in enumerate(names)}
    if planet:
        c_locale = {**os.environ, "LC_ALL": "C"}
        planet_sort = subprocess.Popen(
            ["sort", "-t", "\t", "-k1,1nr", "-k2,2n", "-s", "-S", "1G", "-T", str(tsv_dir), "--compress-program=gzip"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=c_locale, text=True, encoding="utf-8",
        )
        planet_cut = subprocess.Popen(["cut", "-f3-"], stdin=planet_sort.stdout, stdout=subprocess.PIPE, env=c_locale)
        planet_sort.stdout.close()
        planet_build = subprocess.Popen([
            binary, "build", "/dev/stdin", str(out / "planet.mokuji"),
            "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
            "--docs-per-payload-block", str(build.get("docs_per_payload_block", 256)),
            "--completions", build.get("completions", "1024,16384,20"),
            "--license", license, "--attribution", attribution,
        ], stdin=planet_cut.stdout, stdout=subprocess.DEVNULL)
        planet_cut.stdout.close()

    # The near file (docs/datasets.md, "The places near file"): every
    # populated place, one document each, whose only term is the geohash cell
    # it is in, at the finest of the precisions; numbered by its cell at the
    # coarsest, then by rank, so that a cell at any of them completes to its
    # best-ranked places first. /v1/places/near reads it
    # (packages/whereabouts/src/nearby.ts). The payload is the planet's.
    near = definition.get("near") if not only or "near" in only else None
    if "near" in only and not definition.get("near"):
        sys.exit("--only near needs \"near\" in the definition")
    if near:
        near_precisions = sorted(near["precisions"], reverse=True)
        near_exclude = set(near.get("exclude", ()))
        near_tsv = open(tsv_dir / "near.tsv", "w", encoding="utf-8")

    counts = Counter()
    docs = Counter()
    for s in sources:
        for record in read_records(work / s["id"] / "records.ndjson.gz"):
            counts["records"] += 1
            if categories and not record.get("category", "").startswith(categories):
                counts["dropped: category"] += 1
                continue
            country = record.get("country")
            target = by_country.get(country) if by_country else "world"
            if target is None:
                counts["dropped: no country" if not country else "dropped: country in no continent"] += 1
                continue
            rank = policy.rank(record)
            labels = policy.labels(record)
            for part in labels.split("\x1f") if labels else ():
                counts[f"places with a {part.split(':', 1)[0]} label"] += 1
            wikidata = policy.wikidata(record)
            if wikidata:
                counts["places with a wikidata id"] += 1

            def doc(names, rank):
                return "\t".join([
                    "\x1f".join(names),
                    policy.clean(record["name"]),
                    coord(record["lon"]),
                    coord(record["lat"]),
                    str(record.get("importance", {}).get("population", 0)),
                    str(rank),
                    record["id"],
                    labels,
                    wikidata,
                ]) + "\n"

            # A place's main names, and its other names at a share of its
            # rank, as two documents (policy.py).
            main, other = policy.split_names(record, languages.get(country))
            line = doc(main, rank)
            ranked = [(rank, line)] + ([(policy.other_rank(rank), doc(other, policy.other_rank(rank)))] if other else [])
            text = "".join(l for _, l in ranked)
            if files:
                files[target].write(text)
            docs[target] += 1 + bool(other)
            if planet:
                for r, l in ranked:
                    planet_sort.stdin.write(f"{r}\t{shard_order[target]}\t{l[:-1]}\t{country}\n")
                docs["planet"] += len(ranked)
            category = record.get("category", "")
            if near and category.startswith("P") and category not in near_exclude:
                cell = geohash.encode(record["lat"], record["lon"], near_precisions[0])
                payload = line.split("\t", 1)[1].rstrip("\n")
                near_tsv.write(f"{cell[:near_precisions[-1]]}\t{rank}\t{cell}\t{payload}\t{country}\n")
                docs["near"] += 1
            if other:
                counts["documents for other names"] += 1
            for scheme, lines in code_lines.items():
                values = record.get("codes", {}).get(scheme)
                # Airports only. GeoNames gives a city its airport's code too
                # (LAX is Los Angeles as well, PAR is Paris), but a code is
                # typed for the airport, and the city is found by its name.
                if values and record.get("category", "").startswith("S.AIR"):
                    # The code is the only term; the payload is the shards'
                    # plus the country, since a code file has no region to
                    # filter by.
                    payload = line.split("\t", 1)[1].rstrip("\n") + f"\t{country}"
                    key = (values[0].casefold(), -rank)
                    lines.append((key, "\x1f".join(values) + "\t" + payload + "\n"))
                    docs[f"codes-{scheme}"] += 1
            if country in extra:
                if files:
                    files[country].write(text)
                docs[country] += 1 + bool(other)
            if country_files:
                if country not in by_file:
                    by_file[country] = open(country_dir / f"{country}.tsv", "w", encoding="utf-8")
                by_file[country].write(text)
                docs[f"country-{country}"] += 1 + bool(other)
            counts["kept"] += 1
    for f in [*files.values(), *by_file.values()]:
        f.close()
    if planet:
        # Finished before the shards are built, so that the largest build of
        # all does not run beside them.
        planet_sort.stdin.close()
        if planet_sort.wait() or planet_cut.wait() or planet_build.wait():
            sys.exit("building the planet failed")
    t_read = time.time() - t0
    print(f"wrote corpora ({t_read:.0f} s): {dict(docs)}", file=sys.stderr)

    if near:
        # By the coarse cell, then rank, highest first, input order among
        # equals; the two keys are cut off on the way into mokuji build.
        near_tsv.close()
        src = tsv_dir / "near.tsv"
        dst = src.with_suffix(".sorted.tsv")
        c_locale = {**os.environ, "LC_ALL": "C"}
        run(["sort", "-t", "\t", "-k1,1", "-k2,2nr", "-s", "-S", "1G", "-T", str(tsv_dir), "-o", str(dst), str(src)], env=c_locale)
        src.unlink()
        with open(dst, "rb") as f:
            cut = subprocess.Popen(["cut", "-f3-"], stdin=f, stdout=subprocess.PIPE, env=c_locale)
            proc = subprocess.Popen([
                binary, "build", "/dev/stdin", str(out / "near.mokuji"),
                "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
                "--docs-per-payload-block", str(near.get("docs_per_payload_block", 256)),
                "--completions", near.get("completions", "1024,16384,20"),
                "--license", license, "--attribution", attribution,
                "--meta", f"near_precisions={','.join(map(str, near_precisions))}",
                "--meta", f"near_numbered_by={near_precisions[-1]}",
            ], stdin=cut.stdout, stdout=subprocess.DEVNULL)
            cut.stdout.close()
            if proc.wait() or cut.wait():
                sys.exit("building near.mokuji failed")
        if not args.keep_tsv:
            dst.unlink()

    # Highest rank first, file order among equals: the numbering is the
    # ranking a completion list is in (--order-by without a column).
    def sort(src):
        dst = src.with_suffix(".sorted.tsv")
        run(["sort", "-t", "\t", "-k6,6nr", "-s", "-S", "1G", "-T", str(tsv_dir), "-o", str(dst), str(src)], env={**os.environ, "LC_ALL": "C"})
        src.unlink()
        return dst

    def build_one(src, dst):
        sorted_tsv = sort(src)
        cmd = [
            binary, "build", str(sorted_tsv), str(dst),
            "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
            "--docs-per-payload-block", str(build.get("docs_per_payload_block", 256)),
            "--completions", build.get("completions", "1024,16384,20"),
            "--license", license, "--attribution", attribution,
        ]
        run(cmd, stdout=subprocess.DEVNULL)
        if not args.keep_tsv:
            sorted_tsv.unlink()

    # Largest first, so the long pole starts at once. A shard with no
    # documents is not built: mokuji refuses an empty corpus.
    for n in names:
        if not docs[n] and files:
            (tsv_dir / f"{n}.tsv").unlink()
    order = sorted((n for n in names if docs[n]), key=lambda n: -docs[n])
    if not only:
        with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
            list(pool.map(lambda n: build_one(tsv_dir / f"{n}.tsv", out / f"{n}.mokuji"), order))
    countries_built = sorted(by_file)
    if country_files:
        (out / "countries").mkdir(exist_ok=True)
        with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
            list(pool.map(
                lambda c: build_one(country_dir / f"{c}.tsv", out / "countries" / f"{c}.mokuji"),
                sorted(countries_built, key=lambda c: -docs[f"country-{c}"]),
            ))

    def build_codes(scheme):
        # In code order: a code then mostly names one document, its own ID
        # (SPEC.md §5.3.4), so a lookup needs no postings read except for the
        # codes several airports share. Within a code, the highest-ranked first.
        # A few thousand lines.
        dst = tsv_dir / f"codes-{scheme}.sorted.tsv"
        with open(dst, "w", encoding="utf-8") as f:
            f.writelines(line for _, line in sorted(code_lines[scheme], key=lambda kv: kv[0]))
        run([
            binary, "build", str(dst), str(out / f"{scheme}.mokuji"),
            "--tokenizer", definition["tokenizer"], "--no-doc-lengths", "--docs-per-payload-block", "16",
            "--license", license, "--attribution", attribution,
        ], stdout=subprocess.DEVNULL)
        if not args.keep_tsv:
            dst.unlink()

    if not only:
        for scheme in schemes:
            build_codes(scheme)
    t_build = time.time() - t0 - t_read

    # Upload order matters (MANIFEST.md §6); writing order does not.
    shards = [n for n in continents if docs[n]]
    manifest = out / "manifest.json"
    if manifest.exists():
        manifest.unlink()
    run([binary, "manifest", "new", "manifest.json", *[f"{n}.mokuji" for n in shards]], cwd=out, stdout=subprocess.DEVNULL)
    for n in shards:
        if continents[n]:
            run([binary, "manifest", "region", "manifest.json", f"{n}.mokuji", ",".join(continents[n])], cwd=out, stdout=subprocess.DEVNULL)
    if schemes:
        # Code files are listed under a key of their own, not as segments: a
        # collection is every segment's documents, and a reader completing a
        # prefix must not see these. MANIFEST.md §2 has readers ignore keys
        # they do not know, so other readers are unaffected.
        m = json.loads(manifest.read_text())
        m["places_codes"] = {
            scheme: {
                "path": f"{scheme}.mokuji",
                "content_hash": f"sha2-256:{sha256(out / f'{scheme}.mokuji')}",
                "length": (out / f"{scheme}.mokuji").stat().st_size,
            }
            for scheme in schemes
        }
        manifest.write_text(json.dumps(m, indent=2) + "\n")
    def listed(path):
        return {"path": path, "content_hash": f"sha2-256:{sha256(out / path)}", "length": (out / path).stat().st_size}

    # The planet and the country files are listed apart from the segments for
    # the same reason: their documents are the shards' again. With --only,
    # those built earlier into --out are listed too.
    m = json.loads(manifest.read_text())
    if definition.get("planet") and (out / "planet.mokuji").exists():
        m["places_planet"] = listed("planet.mokuji")
    if definition.get("country_files") and (out / "countries").is_dir():
        m["places_countries"] = {
            f.stem: listed(f"countries/{f.name}") for f in sorted((out / "countries").glob("*.mokuji"))
        }
    if definition.get("near") and (out / "near.mokuji").exists():
        m["places_near"] = listed("near.mokuji")
    formats.stamp(m, "places")
    manifest.write_text(json.dumps(m, indent=2) + "\n")

    # The records themselves, beside the build (a hard link costs nothing).
    (out / "sources").mkdir(exist_ok=True)
    records = []
    for s in sources:
        src = work / s["id"] / "records.ndjson.gz"
        dst = out / "sources" / f"{s['id']}.ndjson.gz"
        if dst.exists():
            dst.unlink()
        try:
            os.link(src, dst)
        except OSError:
            shutil.copyfile(src, dst)
        from_fetch = json.loads((work / s["id"] / "fetch.lock.json").read_text())
        stats_path = work / s["id"] / "records.stats.json"
        normalize = json.loads(stats_path.read_text()) if stats_path.exists() else {}
        records.append({"source": s["id"], "files": from_fetch, "records": {
            "file": f"sources/{dst.name}",
            "sha256": sha256(dst),
            "bytes": dst.stat().st_size,
            "count": normalize.get("records"),
        }})

    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    peak_mb = peak / (1 << 20) if sys.platform == "darwin" else peak / 1024
    lock = {
        "index": definition["id"],
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": git_state(ROOT),
        "mokuji": mokuji_info,
        "files": [f for r in records for f in r["files"]],
        "records": [{"source": r["source"], **r["records"]} for r in records],
        "counts": dict(counts),
        "segments": {n: {"documents": docs[n], "bytes": (out / f"{n}.mokuji").stat().st_size} for n in order},
        "codes": {c: {"documents": docs[f"codes-{c}"], "bytes": (out / f"{c}.mokuji").stat().st_size} for c in schemes},
    }
    if "places_planet" in m:
        lock["planet"] = {"bytes": m["places_planet"]["length"], **({"documents": docs["planet"]} if planet else {})}
    if "places_near" in m:
        lock["near"] = {"bytes": m["places_near"]["length"], **({"documents": docs["near"]} if near else {})}
    if "places_countries" in m:
        lock["countries"] = {
            c: {"bytes": f["length"], **({"documents": docs[f"country-{c}"]} if country_files else {})}
            for c, f in m["places_countries"].items()
        }
    (out / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    (out / "attribution.json").write_text(json.dumps([
        {k: s[k] for k in ("id", "name", "producer", "website", "license", "license_url", "attribution")}
        for s in sources
    ], indent=2, ensure_ascii=False) + "\n")

    print(json.dumps({
        "seconds": {"corpora": round(t_read), "sort_and_build": round(t_build), "total": round(time.time() - t0)},
        "peak_child_rss_mb": round(peak_mb),
        "counts": dict(counts),
        "segments": lock["segments"],
    }, indent=2), file=sys.stderr)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(1 << 20):
            h.update(block)
    return h.hexdigest()


if __name__ == "__main__":
    main()
