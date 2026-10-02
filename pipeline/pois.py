"""POI indexes: shops, stations, landmarks, kept apart from the place names.

A POI index (`"payload": "poi"` in its definition) is built here instead of
by build.py's place-name path. It reads the same intermediate records, but:

- one file per country (`"shard": "country"`), each with that country as its
  region, and its own manifest, so that place-name completion never fills
  with convenience stores and the two are versioned apart;
- a prior made from what a POI source has (confidence, category, brand), as
  places have no population or name counts to rank by (`rank`);
- records with the same name within about 100 m are one (`dedupe_key`);
- the payload adds category, city and the record's attribution codes, which
  say which of the source's datasets a result came from, so that a response
  carries the credits of the records it returns (docs/datasets.md, "POI
  indexes").

The corpus line:

    names ⇥ display ⇥ lon ⇥ lat ⇥ (empty) ⇥ rank ⇥ id ⇥ labels ⇥ category ⇥ city ⇥ codes

The first seven columns are the places' (population is empty), so the
Worker's completion code reads them unchanged.
"""

import datetime
import json
import os
import pathlib
import resource
import subprocess
import sys
import time
import unicodedata
from collections import Counter

import policy

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Category tiers, by Overture taxonomy node: a record is in a tier when its
# primary category or any of its ancestors is listed. Nodes are chosen so
# that no unwanted child inherits them (theatre_venue, not
# performing_arts_venue, whose children include karaoke).
LANDMARK = {
    "airport", "train_station", "metro_station", "stadium_arena", "museum", "zoo", "aquarium",
    "amusement_park", "castle", "observatory", "shopping_mall", "department_store",
    "college_university", "national_park", "exhibition_and_trade_fair_venue",
}
FACILITY = {
    "park", "hotel", "resort", "hospital", "place_of_worship", "historic_site", "memorial_site",
    "bus_station", "town_hall", "library", "onsen", "hot_springs", "mountain", "beach", "lake",
    "waterfall", "island", "botanical_garden", "movie_theater", "theatre_venue", "event_venue",
    "visitor_center", "lighthouse", "garden",
}
# Businesses with no place to visit by name (companies, contractors),
# parking lots (named by block: 三井のリパーク alone is 30,000) and records
# with no category rank below shops.
LOW = {"services_and_business", "parking"}
TIER = {"landmark": 1.0, "facility": 0.5, "low": -0.25, "unknown": -0.25}
BRAND = 0.25


def tier(record):
    path = set(record.get("category_path") or ([record["category"]] if record.get("category") else []))
    if not path:
        return "unknown"
    if path & LANDMARK:
        return "landmark"
    if path & FACILITY:
        return "facility"
    if path & LOW:
        return "low"
    return None


def rank(record):
    """The prior: confidence (0 to 1), plus 1 for a landmark (stations,
    airports, museums, malls...), 0.5 for a facility (parks, hotels,
    hospitals, temples...), 0.25 for a brand Wikidata knows (a chain), and
    0.25 less for a business with nothing to visit or no category; times
    1,000. A station at 0.7 confidence (1,700) outranks a chain store at
    0.99 (1,240), which outranks an unbranded shop at 0.99 (990)."""
    score = record.get("confidence", 0.5)
    score += TIER.get(tier(record), 0.0)
    if (record.get("brand") or {}).get("wikidata"):
        score += BRAND
    return max(0, int(round(1000 * score)))


def fold(s):
    s = unicodedata.normalize("NFKC", s).casefold()
    return "".join(s.split())


def dedupe_key(record):
    """Same name, folded, in the same cell of 0.001° (about 110 m by 90 m in
    Japan). Two records of one place across a cell boundary are not caught."""
    return (fold(record["name"]), round(record["lat"] * 1000), round(record["lon"] * 1000))


def codes(record, datasets):
    """The record's attribution codes, sorted, from its sources' datasets;
    None if one is a dataset the source does not list, so that no record is
    published without the credit its license asks for."""
    out = set()
    for s in record.get("sources", []):
        d = datasets.get(s["dataset"])
        if d is None or d["license"] != s["license"]:
            return None
        out.add(d["code"])
    return "".join(sorted(out))


def city(record):
    a = record.get("address") or {}
    return policy.clean(a.get("locality") or a.get("region") or "")


def run(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def build(definition, args, binary, mokuji_info, sources):
    from build import coord, git_state, read_records, sha256  # noqa: PLC0415 - build imports this module

    t0 = time.time()
    work = pathlib.Path(args.work)
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tsv_dir = work / "build" / definition["id"]
    tsv_dir.mkdir(parents=True, exist_ok=True)
    if definition["shard"] != "country" or len(sources) != 1:
        sys.exit("a POI index has one source and one file per country (\"shard\": \"country\")")
    source = sources[0]
    datasets = {d["dataset"]: d for d in source["datasets"]}
    wanted = set(definition.get("countries", []))
    min_conf = definition.get("min_confidence", 0)
    exclude = set(definition.get("exclude_categories", []))
    dedupe = definition.get("dedupe", False)
    languages = {"JP": "ja"}  # a country's first language, for policy.split_names
    build_params = definition.get("build", {})
    records_path = work / source["id"] / "records.ndjson.gz"
    counts = Counter()

    def kept(record):
        if wanted and record.get("country") not in wanted:
            counts["dropped: country"] += 1
            return False
        if record.get("confidence", 1) < min_conf:
            counts["dropped: confidence"] += 1
            return False
        path = set(record.get("category_path") or ([record["category"]] if record.get("category") else []))
        if path & exclude:
            counts["dropped: category"] += 1
            return False
        return True

    # Pass 1: the best record of every name and cell.
    best = {}
    if dedupe:
        for seq, record in enumerate(read_records(records_path)):
            if not kept(record):
                continue
            key = hash(dedupe_key(record))
            r = rank(record)
            if key not in best or r > best[key][0]:
                best[key] = (r, seq)
        counts.clear()

    files = {}
    docs = Counter()
    for seq, record in enumerate(read_records(records_path)):
        counts["records"] += 1
        if not kept(record):
            continue
        if dedupe and best[hash(dedupe_key(record))][1] != seq:
            counts["dropped: same name within a cell"] += 1
            continue
        code = codes(record, datasets)
        if code is None:
            counts["dropped: dataset not in source.json"] += 1
            continue
        country = record["country"]
        r = rank(record)
        labels = policy.labels(record)
        main, other = policy.split_names(record, languages.get(country))
        brand = policy.clean((record.get("brand") or {}).get("name", ""))
        if brand and brand not in main and brand not in other:
            other.append(brand)
        tail = [policy.clean(record.get("category", "")), city(record), code]

        def doc(names, r):
            return "\t".join([
                "\x1f".join(names), policy.clean(record["name"]), coord(record["lon"]), coord(record["lat"]),
                "", str(r), record["id"], labels, *tail,
            ]) + "\n"

        if country not in files:
            files[country] = open(tsv_dir / f"{country}.tsv", "w", encoding="utf-8")
        files[country].write(doc(main, r))
        docs[country] += 1
        if other:
            files[country].write(doc(other, policy.other_rank(r)))
            docs[country] += 1
            counts["documents for other names"] += 1
        counts["kept"] += 1
        counts[f"tier: {tier(record) or 'shop or other'}"] += 1
        for c in code:
            counts[f"code: {c}"] += 1
        if labels:
            for part in labels.split("\x1f"):
                counts[f"places with a {part.split(':', 1)[0]} label"] += 1
        if city(record):
            counts["with a city"] += 1
    for f in files.values():
        f.close()
    t_read = time.time() - t0
    print(f"wrote corpora ({t_read:.0f} s): {dict(docs)}", file=sys.stderr)

    # Per-code credits travel in the file (SPEC.md §6 attrs) for a reader
    # that shows only the credits of the results it returns; the file's own
    # attribution is all of them, for a reader that does not.
    # Datasets that share a code share its credit (Overture's own entries).
    by_code = {}
    for d in datasets.values():
        if counts[f"code: {d['code']}"]:
            by_code.setdefault(d["code"], d)
    # Overture's own credit first, as the Worker gives it.
    by_code = dict(sorted(by_code.items(), key=lambda kv: (kv[0] != "o", kv[0])))
    used = [d for d in datasets.values() if counts[f"code: {d['code']}"]]
    license = " AND ".join(sorted({d["license"] for d in by_code.values()}))
    attribution = "; ".join(dict.fromkeys(d["attribution"] for d in by_code.values()))
    meta = []
    for c, d in by_code.items():
        meta += ["--meta", f"attribution.{c}={d['attribution']}", "--meta", f"license.{c}={d['license']}"]
        if d.get("notice"):
            meta += ["--meta", f"notice.{c}={d['notice']}"]

    for country in sorted(files):
        src = tsv_dir / f"{country}.tsv"
        dst = src.with_suffix(".sorted.tsv")
        run(["sort", "-t", "\t", "-k6,6nr", "-s", "-S", "1G", "-T", str(tsv_dir), "-o", str(dst), str(src)],
            env={**os.environ, "LC_ALL": "C"})
        src.unlink()
        run([
            binary, "build", str(dst), str(out / f"{country}.mokuji"),
            "--tokenizer", definition["tokenizer"], "--no-doc-lengths",
            "--docs-per-payload-block", str(build_params.get("docs_per_payload_block", 256)),
            "--completions", build_params.get("completions", "1024,16384,20"),
            "--license", license, "--attribution", attribution, *meta,
        ], stdout=subprocess.DEVNULL)
        if not args.keep_tsv:
            dst.unlink()
    t_build = time.time() - t0 - t_read

    manifest = out / "manifest.json"
    if manifest.exists():
        manifest.unlink()
    countries = sorted(files)
    run([binary, "manifest", "new", "manifest.json", *[f"{c}.mokuji" for c in countries]], cwd=out, stdout=subprocess.DEVNULL)
    for c in countries:
        run([binary, "manifest", "region", "manifest.json", f"{c}.mokuji", c], cwd=out, stdout=subprocess.DEVNULL)

    (out / "sources").mkdir(exist_ok=True)
    dst = out / "sources" / f"{source['id']}.ndjson.gz"
    if dst.exists():
        dst.unlink()
    try:
        os.link(records_path, dst)
    except OSError:
        import shutil  # noqa: PLC0415
        shutil.copyfile(records_path, dst)
    stats_path = work / source["id"] / "records.stats.json"
    normalize = json.loads(stats_path.read_text()) if stats_path.exists() else {}
    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    peak_mb = peak / (1 << 20) if sys.platform == "darwin" else peak / 1024
    self_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    self_mb = self_mb / (1 << 20) if sys.platform == "darwin" else self_mb / 1024
    lock = {
        "index": definition["id"],
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": git_state(ROOT),
        "mokuji": mokuji_info,
        "files": json.loads((work / source["id"] / "fetch.lock.json").read_text()),
        "records": [{"source": source["id"], "file": f"sources/{dst.name}", "sha256": sha256(dst),
                     "bytes": dst.stat().st_size, "count": normalize.get("records")}],
        "counts": dict(counts),
        "segments": {c: {"documents": docs[c], "bytes": (out / f"{c}.mokuji").stat().st_size} for c in countries},
    }
    (out / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    (out / "attribution.json").write_text(json.dumps([
        {**{k: source[k] for k in ("id", "name", "producer", "website", "license", "license_url", "attribution")},
         "datasets": [{k: d[k] for k in ("dataset", "code", "license", "attribution") if k in d} for d in used]}
    ], indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({
        "seconds": {"corpora": round(t_read), "sort_and_build": round(t_build), "total": round(time.time() - t0)},
        "peak_rss_mb": {"self": round(self_mb), "children": round(peak_mb)},
        "counts": dict(counts),
        "segments": lock["segments"],
    }, indent=2, ensure_ascii=False), file=sys.stderr)
