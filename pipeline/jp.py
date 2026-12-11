#!/usr/bin/env python3
"""Build the Japanese postal code and address files (/v1/jp-postal,
/v1/jp-address) from their sources' work directories.

    python3 pipeline/jp.py postal  --work work --out build/jp-postal
    python3 pipeline/jp.py address --work work --out build/jp-address
    python3 pipeline/jp.py reverse --work work --out build/jp-reverse

These are not POI or place-name indexes: each is one file with the tokenizer
its endpoint reads (space-split for postal codes, ja-address for addresses),
built straight from a corpus the source's corpus.py writes, as mokuji's demos
build them (demo/postal, demo/addresses, demo/fuzzy at a0df2ff; their corpora
are byte for byte the same from the same tables):

- postal: sources/jp-postal/corpus.py over Japan Post's utf_ken_all.csv,
  `--tokenizer space-split --no-doc-lengths`;
- address: sources/jp-abr/corpus.py over the Address Base Registry's town
  tables twice: `town --municipalities --pos-level` for town.mokuji, each
  town given its census small areas, their extent and counts by
  sources/jp-estat-boundaries/towns.py (from link.py's links and areas and
  municipalities.py's table, so the census boundaries are an input too),
  `--tokenizer ja-address --attribute pos_level`; and `town --municipalities
  --municipality-prior 10 --echo-address` for fuzzy.mokuji (`--tokenizer
  ja-address-bigram --attribute municipality`), which the manifest lists
  under jp_address_fuzzy;
- reverse: sources/jp-estat-boundaries/link.py, which links each census
  small area to the registry's 町字, then its covering.py a prefecture at a
  time (demo/reverse at 51b710c, with each area's municipality today, its
  counts and its KEY_CODE as a key added), `--tokenizer space-split
  --no-freqs --no-doc-lengths --docs-per-payload-block 32` with the geohash
  precisions, the geometry's encoding and the payload's fields in its
  metadata, as the Worker reads them (packages/whereabouts/src/jp.ts); and
  municipalities.py's municipalities and prefectures, the union of their
  areas, as municipality.mokuji, which the manifest lists under
  jp_reverse_municipalities.

Each file records the tables it was made from (their URL, hash, Last-Modified
and retrieval, from the source's fetch.lock.json) and the corpus script, its
license and its credit (SPEC.md §6), and the manifest has the file with JP as
its region. sources.lock.json and attribution.json are written beside it, as
the POI build writes them.
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import formats  # noqa: E402
import mokuji  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent


def run(cmd, **kw):
    print("+ " + " ".join(str(c) for c in cmd), file=sys.stderr)
    subprocess.run([str(c) for c in cmd], check=True, **kw)


def source(sid):
    return json.loads((ROOT / "sources" / sid / "source.json").read_text())


def provenance(work_dir, lock, names):
    """`mokuji build`'s --source flags for the locked files named."""
    args = []
    by_file = {e["file"]: e for e in lock}
    for name in names:
        e = by_file[name]
        args += ["--source", work_dir / name, "--source-uri", e["url"], "--source-retrieved", e["retrieved_at"]]
        if e.get("last_modified"):
            args += ["--source-modified", e["last_modified"]]
    return args


def sha256(path):
    return "sha2-256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def finish(fmt, out, files, sources_used, binary, info, extra=None):
    """The manifest (first file, JP region, and `fmt`, the files' format),
    plus sources.lock.json and attribution.json."""
    manifest = (out / "manifest.json").resolve()
    manifest.unlink(missing_ok=True)
    run([binary, "manifest", "new", manifest, files[0].name], cwd=out)
    run([binary, "manifest", "region", manifest, files[0].name, "JP"], cwd=out)
    m = json.loads(manifest.read_text())
    for key, path in (extra or {}).items():
        m[key] = {"path": path.name, "length": path.stat().st_size, "content_hash": sha256(path)}
    formats.stamp(m, fmt)
    manifest.write_text(json.dumps(m, indent=2, ensure_ascii=False) + "\n")
    commit = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    dirty = bool(subprocess.run(["git", "-C", str(ROOT), "status", "--porcelain", "--", "pipeline", "sources"],
                                capture_output=True, text=True).stdout.strip())
    lock = {
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": {"commit": commit, "dirty": dirty},
        "mokuji": info,
        "files": [e for s, w in sources_used for e in json.loads((w / "fetch.lock.json").read_text())],
    }
    (out / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    credits = [{"source": s, "license": source(s)["license"], "attribution": source(s)["attribution"]} for s, _ in sources_used]
    (out / "attribution.json").write_text(json.dumps(credits, indent=2, ensure_ascii=False) + "\n")


def postal(work, out, binary, info):
    w = work / "jp-postal"
    src = source("jp-postal")
    lock = json.loads((w / "fetch.lock.json").read_text())
    tsv = w / "postal.tsv"
    run([sys.executable, ROOT / "sources/jp-postal/corpus.py", "--ken-all", w / "utf_ken_all.csv", "--out", tsv])
    target = out / "postal.mokuji"
    run([binary, "build", tsv, target, "--tokenizer", "space-split", "--no-doc-lengths",
         *provenance(w, lock, ["utf_ken_all.zip"]), "--source", ROOT / "sources/jp-postal/corpus.py",
         "--license", src["license"], "--attribution", src["attribution"]])
    finish("jp-postal", out, [target], [("jp-postal", w)], binary, info)


ESTAT = ROOT / "sources/jp-estat-boundaries"
PREFECTURES = [f"{i:02d}" for i in range(1, 48)]


def link(work):
    """link.py over the census boundaries and the registry: links.tsv and
    areas.tsv in the boundaries' work directory, and municipalities.py's
    table beside them, which both the address and the 町丁目 files read."""
    w, a = work / "jp-estat-boundaries", work / "jp-abr"
    run([sys.executable, ESTAT / "link.py", "--fullset", a / "mt_town_fullset_all.csv", "--pos", a / "pos",
         "--boundaries", str(w / "geojson" / "pref??.geojson"), "--out", w / "links.tsv", "--areas", w / "areas.tsv"])
    run([sys.executable, ESTAT / "municipalities.py", "--areas", w / "areas.tsv", "--fullset", a / "mt_town_fullset_all.csv",
         "--city-pos", a / "mt_city_pos_all.csv", "--table", w / "municipalities.tsv"])
    return w


# What towns.py writes a town's payload as, which the reader takes the parts
# of by name (packages/whereabouts/src/jp.ts).
TOWN_PAYLOAD = "point|level|municipality_code|area_codes|bbox|population,households"


def address(work, out, binary, info):
    w = work / "jp-abr"
    src, est = source("jp-abr"), source("jp-estat-boundaries")
    lock = json.loads((w / "fetch.lock.json").read_text())
    e = link(work)
    lock_e = json.loads((e / "fetch.lock.json").read_text())
    tables = ["mt_town_fullset_all.csv.zip", "mt_city_pos_all.csv.zip"] + [f"pos/mt_town_pos_pref{i:02d}.csv.zip" for i in range(1, 48)]
    common = ["town", "--fullset", w / "mt_town_fullset_all.csv", "--pos", w / "pos", "--city-pos", w / "mt_city_pos_all.csv",
              "--municipalities"]
    script = ROOT / "sources/jp-abr/corpus.py"
    credit = ["--license", src["license"], "--attribution", src["attribution"]]
    town_tsv, fuzzy_tsv, areas_tsv = w / "town.tsv", w / "fuzzy.tsv", w / "town-areas.tsv"
    run([sys.executable, script, *common, "--pos-level", "--out", town_tsv])
    run([sys.executable, script, *common, "--municipality-prior", "10", "--echo-address", "--out", fuzzy_tsv])
    run([sys.executable, ESTAT / "towns.py", "--town", town_tsv, "--links", e / "links.tsv", "--areas", e / "areas.tsv",
         "--municipalities", e / "municipalities.tsv", "--out", areas_tsv])
    town, fuzzy = out / "town.mokuji", out / "fuzzy.mokuji"
    # The payload is text: the area codes it now carries are not the
    # fixed-point numbers ints:6 stores.
    run([binary, "build", areas_tsv, town, "--tokenizer", "ja-address", "--attribute", "pos_level",
         "--meta", f"town-payload={TOWN_PAYLOAD}",
         *provenance(w, lock, tables), *provenance(e, lock_e, [f"pref{c}.zip" for c in PREFECTURES]),
         "--source", script, *[x for f in ("link.py", "municipalities.py", "towns.py") for x in ("--source", ESTAT / f)],
         "--license", f"{src['license']} AND {est['license']}",
         "--attribution", f"{src['attribution']}; {est['attribution']}"])
    run([binary, "build", fuzzy_tsv, fuzzy, "--tokenizer", "ja-address-bigram", "--attribute", "municipality",
         *provenance(w, lock, tables), "--source", script, *credit])
    finish("jp-address", out, [town], [("jp-abr", w), ("jp-estat-boundaries", e)], binary, info, {"jp_address_fuzzy": fuzzy})


REVERSE_FIELDS = "KEY_CODE,PREF_NAME,MUNICIPALITY,S_NAME,LINKED_ADDRESS,MUNICIPALITY_CODE,POPULATION,HOUSEHOLDS"
MUNICIPALITY_FIELDS = "CODE,LEVEL,PREF_NAME,MUNICIPALITY,POPULATION,HOUSEHOLDS"


def reverse(work, out, binary, info):
    import concurrent.futures  # noqa: PLC0415
    import os  # noqa: PLC0415
    a = work / "jp-abr"
    folder = ESTAT
    w = link(work)
    links = w / "links.tsv"
    codes = PREFECTURES

    def cover(code):
        tsv = w / f"c{code}.tsv"
        with open(w / f"s{code}.txt", "w") as log:
            subprocess.run([sys.executable, str(folder / "covering.py"), "--geojson", str(w / "geojson" / f"pref{code}.geojson"),
                            "--out", str(tsv), "--max-precision", "7", "--label-fields", "PREF_NAME,CITY_NAME,S_NAME",
                            "--key", "--skip", "HCODE=8154", "--terms", str(links), "--decimals", "5",
                            "--payload-fields", REVERSE_FIELDS, "--municipalities", str(a / "mt_town_fullset_all.csv"),
                            "--areas", str(w / "areas.tsv"), "--code-term"],
                           check=True, stdout=log, stderr=log)
        return tsv

    with concurrent.futures.ThreadPoolExecutor(max_workers=os.cpu_count() or 4) as pool:
        parts = list(pool.map(cover, codes))
    national = w / "national.tsv"
    with open(national, "wb") as sink:
        for part in parts:
            sink.write(part.read_bytes())
    est, abr = source("jp-estat-boundaries"), source("jp-abr")
    lock_e = json.loads((w / "fetch.lock.json").read_text())
    lock_a = json.loads((a / "fetch.lock.json").read_text())
    target = out / "chome.mokuji"
    run([binary, "build", national, target, "--tokenizer", "space-split", "--no-freqs", "--no-doc-lengths",
         "--docs-per-payload-block", "32", "--meta", "geohash-precisions=5,6,7", "--meta", "geometry=delta-int-1e5",
         "--meta", f"payload-fields={REVERSE_FIELDS}",
         *provenance(w, lock_e, [f"pref{c}.zip" for c in codes]), *provenance(a, lock_a, ["mt_town_fullset_all.csv.zip"]),
         "--source", folder / "covering.py", "--source", folder / "link.py",
         "--license", f"{est['license']} AND {abr['license']}",
         "--attribution", f"{est['attribution']}; {abr['attribution']}"])
    # The municipalities and prefectures, keyed by address and code alone:
    # no cells, so a point never finds one. A document to a payload block,
    # so a municipality's polygon is read without its neighbours'.
    corpus = w / "municipalities-corpus.tsv"
    run([sys.executable, folder / "municipalities.py", "--areas", w / "areas.tsv",
         "--boundaries", str(w / "geojson" / "pref??.geojson"), "--fullset", a / "mt_town_fullset_all.csv",
         "--city-pos", a / "mt_city_pos_all.csv", "--out", corpus, "--table", w / "municipalities.tsv"])
    municipalities = out / "municipality.mokuji"
    run([binary, "build", corpus, municipalities, "--tokenizer", "space-split", "--no-freqs", "--no-doc-lengths",
         "--docs-per-payload-block", "1", "--meta", "geometry=delta-int-1e5",
         "--meta", f"payload-fields={MUNICIPALITY_FIELDS}",
         *provenance(w, lock_e, [f"pref{c}.zip" for c in codes]),
         *provenance(a, lock_a, ["mt_town_fullset_all.csv.zip", "mt_city_pos_all.csv.zip"]),
         "--source", folder / "link.py", "--source", folder / "municipalities.py",
         "--license", f"{est['license']} AND {abr['license']}",
         "--attribution", f"{est['attribution']}; {abr['attribution']}"])
    finish("jp-reverse", out, [target], [("jp-estat-boundaries", w), ("jp-abr", a)], binary, info,
           {"jp_reverse_municipalities": municipalities})


def main():
    p = argparse.ArgumentParser()
    p.add_argument("what", choices=["postal", "address", "reverse"])
    p.add_argument("--work", default="work", type=pathlib.Path)
    p.add_argument("--out", required=True, type=pathlib.Path)
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    binary, info = mokuji.ensure(a.work)
    {"postal": postal, "address": address, "reverse": reverse}[a.what](a.work, a.out, binary, info)


if __name__ == "__main__":
    main()
