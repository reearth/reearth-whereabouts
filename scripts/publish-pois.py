#!/usr/bin/env python3
"""Publish a POI build: its files under a dated prefix, then the one manifest
the Worker reads (POIS_MANIFEST, pois/manifest.json) pointed at them.

    python3 scripts/publish-pois.py --build build/pois --label 2026-11-21 [--dry-run]
    python3 scripts/publish-pois.py --inputs      # what the build would be made from, as JSON
    python3 scripts/publish-pois.py --changed     # exit 0 if that differs from what is served, 1 if not

The layout (README.md, "Data"):

    pois/manifest.json           the collection served: generation, segments and pois_near
                                 with paths into one dated folder, and pois_inputs
    pois/<label>/JP.mokuji       a build's files, never rewritten
    pois/<label>/JP.near.mokuji
    pois/<label>/manifest.json   the build's own manifest, paths relative to its folder
    pois/<label>/sources.lock.json, attribution.json

Steps, each stopping the publish when it fails:

1. The build's files are uploaded under `pois/<label>/` (rclone, which takes
   the R2 keys from RCLONE_CONFIG_R2_ACCESS_KEY_ID and _SECRET_ACCESS_KEY),
   and their sizes checked against the build's manifest.
2. Each file's size is held to within SIZE_DRIFT of the served build's: a
   source that came back half empty stops here.
3. `pois/manifest.json` is replaced by the build's manifest with its paths
   under `<label>/`, the old one kept as `pois/<label>/previous-manifest.json`.
4. After the Worker's manifest check (two minutes at most, src/dataset.js),
   scripts/smoke.mjs asks production; if it fails, the previous manifest is
   put back.
5. Dated folders beyond the KEEP newest are deleted.

A second publish on one day writes the same folder again: a build found
broken can be replaced the same day. Its files are read by their hashes
(src/read.js), so the switch is as safe as to a new folder, and what it
rolls back to is the day before's.

`--inputs` is what the next build would read that changes: Overture's latest
release, the 厚生労働省 permits' month, the 国土数値情報 files source.json
names, and the tree of pipeline/, sources/ and indexes/pois-jp.json. The
served manifest records it as `pois_inputs`, and a scheduled run with
nothing changed stops there (`--changed`).
"""

import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
REMOTE = "r2:reearth-places"
PREFIX = "pois"
SIZE_DRIFT = 0.15
KEEP = 3
MANIFEST_WAIT_S = 150
FILES = ["JP.mokuji", "JP.near.mokuji", "manifest.json", "sources.lock.json", "attribution.json"]


def rclone(*args, capture=False):
    cmd = ["rclone", "--config", str(ROOT / "rclone.conf.example"), *args]
    r = subprocess.run(cmd, check=True, capture_output=capture, text=capture)
    return r.stdout if capture else None


def remote_json(key):
    # rclone cat prints nothing, and exits 0, for a key that is not there.
    try:
        text = rclone("cat", f"{REMOTE}/{key}", capture=True)
    except subprocess.CalledProcessError:
        return None
    return json.loads(text) if text.strip() else None


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "reearth-places update"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", errors="replace")


KSJ_SOURCES = ("jp-ksj-n02", "jp-ksj-facilities")


def code_of(commit):
    """The tree of what a build is made by, at a commit."""
    tree = subprocess.run(["git", "-C", str(ROOT), "rev-parse", f"{commit}:pipeline", f"{commit}:sources",
                           f"{commit}:indexes/pois-jp.json"], check=True, capture_output=True, text=True).stdout.split()
    return hashlib.sha256(" ".join(tree).encode()).hexdigest()[:16]


def ksj_of(commit):
    """The 国土数値情報 files the sources name at a commit: a new edition is a
    new URL in source.json."""
    urls = []
    for s in KSJ_SOURCES:
        text = subprocess.run(["git", "-C", str(ROOT), "show", f"{commit}:sources/{s}/source.json"],
                              check=True, capture_output=True, text=True).stdout
        urls += json.loads(text)["fetch"]
    return hashlib.sha256("\n".join(sorted(urls)).encode()).hexdigest()[:16]


def inputs():
    """What the next build would read, as a dict: the latest Overture release
    and permits' month, and this checkout's KSJ files and code."""
    out = {"overture": json.loads(get("https://stac.overturemaps.org/catalog.json"))["latest"]}
    m = re.search(r"(\d{4})年(\d{1,2})月末現在", get("https://i2fas.mhlw.go.jp/faspub/IO_S011001.do"))
    out["mhlw"] = f"{m.group(1)}-{int(m.group(2)):02d}" if m else None
    out["ksj"] = ksj_of("HEAD")
    out["code"] = code_of("HEAD")
    return out


def inputs_of(build):
    """What a build read, the same keys as inputs(), from its sources.lock.json."""
    lock = json.loads((build / "sources.lock.json").read_text())
    if lock["pipeline"].get("dirty"):
        sys.exit("the build was made from a tree with changes; publish only builds of a commit")
    files = lock["files"]
    def version(source):
        vs = {f["upstream_version"] for f in files if f["source"] == source and f.get("upstream_version")}
        if len(vs) != 1:
            sys.exit(f"{source}: the build read {sorted(vs) or 'no version'}, not one")
        return vs.pop()
    commit = lock["pipeline"]["commit"]
    return {"overture": version("overture-places"), "mhlw": version("jp-mhlw-food"), "ksj": ksj_of(commit),
            "code": code_of(commit), "commit": commit}


def publish(build, label, dry_run):
    manifest = json.loads((build / "manifest.json").read_text())
    listed = {s["path"]: s["length"] for s in manifest["segments"]}
    listed |= {e["path"]: e["length"] for e in manifest.get("pois_near", {}).values()}
    for path, length in listed.items():
        if (build / path).stat().st_size != length:
            sys.exit(f"{path} is not the size the build's manifest says")

    served = remote_json(f"{PREFIX}/manifest.json")
    # Rebuilt on the day of the build served: the same folder is written
    # again (a build found broken is replaced), and what to roll back to is
    # what that build would have rolled back to, not itself, whose files
    # are about to be replaced.
    rollback = served
    if served and served.get("pois_inputs", {}).get("label") == label:
        rollback = remote_json(f"{PREFIX}/{label}/previous-manifest.json")
        print(f"{label} is served already; replacing it, rolling back to "
              f"{(rollback or {}).get('pois_inputs', {}).get('label', 'nothing')} if need be", file=sys.stderr)
    if served:
        before = {s["path"].rsplit("/", 1)[-1]: s["length"] for s in served["segments"]}
        before |= {e["path"].rsplit("/", 1)[-1]: e["length"] for e in served.get("pois_near", {}).values()}
        for path, length in listed.items():
            if path in before and abs(length - before[path]) > SIZE_DRIFT * before[path]:
                sys.exit(f"{path} is {length:,} bytes against {before[path]:,} served: more than {SIZE_DRIFT:.0%} apart")

    def under(path):
        return f"{label}/{path}"

    new = json.loads(json.dumps(manifest))
    for s in new["segments"]:
        s["path"] = under(s["path"])
    for e in new.get("pois_near", {}).values():
        e["path"] = under(e["path"])
    new["pois_inputs"] = inputs_of(build) | {"label": label}
    print(json.dumps(new["pois_inputs"]), file=sys.stderr)
    if dry_run:
        print(json.dumps(new, indent=2, ensure_ascii=False))
        return

    dest = f"{REMOTE}/{PREFIX}/{label}"
    for f in FILES:
        kind = "application/json" if f.endswith(".json") else "application/octet-stream"
        rclone("copyto", str(build / f), f"{dest}/{f}", "--header-upload", f"Content-Type: {kind}",
               "--s3-upload-concurrency", "8")
    sizes = {line.split()[-1]: int(line.split()[0]) for line in rclone("ls", dest, capture=True).splitlines()}
    for path, length in listed.items():
        if sizes.get(path) != length:
            sys.exit(f"{dest}/{path} is {sizes.get(path)} bytes in the bucket, not {length}")

    local_new = build / "manifest.published.json"
    local_new.write_text(json.dumps(new, indent=2, ensure_ascii=False) + "\n")
    if rollback:
        prev = build / "previous-manifest.json"
        prev.write_text(json.dumps(rollback, indent=2, ensure_ascii=False) + "\n")
        rclone("copyto", str(prev), f"{dest}/previous-manifest.json", "--header-upload", "Content-Type: application/json")
    rclone("copyto", str(local_new), f"{REMOTE}/{PREFIX}/manifest.json", "--header-upload", "Content-Type: application/json")
    print(f"pois/manifest.json now names {label}; waiting {MANIFEST_WAIT_S} s for the Worker", file=sys.stderr)
    time.sleep(MANIFEST_WAIT_S)
    smoke = subprocess.run(["node", str(ROOT / "scripts" / "smoke.mjs")])
    if smoke.returncode != 0:
        if rollback:
            rclone("copyto", str(build / "previous-manifest.json"), f"{REMOTE}/{PREFIX}/manifest.json",
                   "--header-upload", "Content-Type: application/json")
            sys.exit(f"smoke test failed; pois/manifest.json is back at {rollback.get('pois_inputs', {}).get('label', 'the previous build')}")
        sys.exit("smoke test failed, with no previous manifest to put back")

    labels = sorted(d.rstrip("/") for d in rclone("lsf", "--dirs-only", f"{REMOTE}/{PREFIX}", capture=True).split())
    labels = [d for d in labels if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d)]
    for old in labels[:-KEEP]:
        print(f"deleting {PREFIX}/{old}/", file=sys.stderr)
        rclone("purge", f"{REMOTE}/{PREFIX}/{old}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--build", type=pathlib.Path)
    p.add_argument("--label", help="the dated folder, e.g. 2026-11-21")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--inputs", action="store_true")
    p.add_argument("--changed", action="store_true")
    a = p.parse_args()
    if a.inputs:
        print(json.dumps(inputs()))
    elif a.changed:
        served = (remote_json(f"{PREFIX}/manifest.json") or {}).get("pois_inputs", {})
        now = inputs()
        changed = {k: [served.get(k), v] for k, v in now.items() if served.get(k) != v}
        print(json.dumps(changed, ensure_ascii=False))
        sys.exit(0 if changed else 1)
    else:
        if not (a.build and a.label and re.fullmatch(r"\d{4}-\d{2}-\d{2}", a.label)):
            p.error("--build and --label YYYY-MM-DD are needed")
        publish(a.build, a.label, a.dry_run)


if __name__ == "__main__":
    main()
