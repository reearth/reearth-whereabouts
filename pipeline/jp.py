#!/usr/bin/env python3
"""Build the Japanese postal code and address files (/v1/jp-postal,
/v1/jp-address) from their sources' work directories.

    python3 pipeline/jp.py postal  --work work --out build/jp-postal
    python3 pipeline/jp.py address --work work --out build/jp-address

These are not POI or place-name indexes: each is one file with the tokenizer
its endpoint reads (space-split for postal codes, ja-address for addresses),
built straight from a corpus the source's corpus.py writes, as mokuji's demos
build them (demo/postal, demo/addresses, demo/fuzzy at a0df2ff; their corpora
are byte for byte the same from the same tables):

- postal: sources/jp-postal/corpus.py over Japan Post's utf_ken_all.csv,
  `--tokenizer space-split --no-doc-lengths`;
- address: sources/jp-abr/corpus.py over the Address Base Registry's town
  tables twice: `town --municipalities --pos-level` for town.mokuji
  (`--tokenizer ja-address --payload ints:6 --attribute pos_level`), and
  `town --municipalities --municipality-prior 10 --echo-address` for
  fuzzy.mokuji (`--tokenizer ja-address-bigram --attribute municipality`),
  which the manifest lists under jp_address_fuzzy.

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


def finish(out, files, sources_used, binary, info, extra=None):
    """The manifest (first file, JP region), plus sources.lock.json and
    attribution.json."""
    manifest = (out / "manifest.json").resolve()
    manifest.unlink(missing_ok=True)
    run([binary, "manifest", "new", manifest, files[0].name], cwd=out)
    run([binary, "manifest", "region", manifest, files[0].name, "JP"], cwd=out)
    m = json.loads(manifest.read_text())
    for key, path in (extra or {}).items():
        m[key] = {"path": path.name, "length": path.stat().st_size, "content_hash": sha256(path)}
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
    finish(out, [target], [("jp-postal", w)], binary, info)


def address(work, out, binary, info):
    w = work / "jp-abr"
    src = source("jp-abr")
    lock = json.loads((w / "fetch.lock.json").read_text())
    tables = ["mt_town_fullset_all.csv.zip", "mt_city_pos_all.csv.zip"] + [f"pos/mt_town_pos_pref{i:02d}.csv.zip" for i in range(1, 48)]
    common = ["town", "--fullset", w / "mt_town_fullset_all.csv", "--pos", w / "pos", "--city-pos", w / "mt_city_pos_all.csv",
              "--municipalities"]
    script = ROOT / "sources/jp-abr/corpus.py"
    credit = ["--license", src["license"], "--attribution", src["attribution"]]
    town_tsv, fuzzy_tsv = w / "town.tsv", w / "fuzzy.tsv"
    run([sys.executable, script, *common, "--pos-level", "--out", town_tsv])
    run([sys.executable, script, *common, "--municipality-prior", "10", "--echo-address", "--out", fuzzy_tsv])
    town, fuzzy = out / "town.mokuji", out / "fuzzy.mokuji"
    run([binary, "build", town_tsv, town, "--tokenizer", "ja-address", "--payload", "ints:6", "--attribute", "pos_level",
         *provenance(w, lock, tables), "--source", script, *credit])
    run([binary, "build", fuzzy_tsv, fuzzy, "--tokenizer", "ja-address-bigram", "--attribute", "municipality",
         *provenance(w, lock, tables), "--source", script, *credit])
    finish(out, [town], [("jp-abr", w)], binary, info, {"jp_address_fuzzy": fuzzy})


def main():
    p = argparse.ArgumentParser()
    p.add_argument("what", choices=["postal", "address"])
    p.add_argument("--work", default="work", type=pathlib.Path)
    p.add_argument("--out", required=True, type=pathlib.Path)
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    binary, info = mokuji.ensure(a.work)
    (postal if a.what == "postal" else address)(a.work, a.out, binary, info)


if __name__ == "__main__":
    main()
