#!/usr/bin/env python3
"""Publish a build of one of the collections the Worker serves from one fixed
manifest: its files under a dated folder, then that manifest pointed at them.

    python3 scripts/publish.py jp-pois --build build/pois --label 2026-11-21 [--dry-run]
    python3 scripts/publish.py jp-postal --build build/jp-postal --label 2026-11-21
    python3 scripts/publish.py jp-address --build build/jp-address --label 2026-11-21
    python3 scripts/publish.py jp-pois --inputs    # what the next build would be made from, as JSON
    python3 scripts/publish.py jp-pois --changed   # exit 0 if that differs from what is served, 3 if not
    python3 scripts/publish.py routing-jp-drive --build work/drive --label 2026-12-07   # read by /v1/jp-route

The layout, for each collection's prefix (jp-pois, jp-postal, jp-address;
README.md, "Data"):

    <prefix>/manifest.json            the collection served: its files' paths into one dated
                                      folder, and what the build was made from (pois_inputs
                                      for the POIs, build_inputs for the others)
    <prefix>/<label>/<files>          a build's files: the segment, and the files the
                                      manifest lists beside it (pois_near, jp_address_fuzzy,
                                      jp_reverse_municipalities)
    <prefix>/<label>/manifest.json    the build's own manifest, paths relative to its folder
    <prefix>/<label>/previous-manifest.json, sources.lock.json, attribution.json

Steps, each stopping the publish when it fails:

1. The build's files are uploaded under `<prefix>/<label>/` (rclone, which
   takes the R2 keys from RCLONE_CONFIG_R2_ACCESS_KEY_ID and
   _SECRET_ACCESS_KEY), and their sizes checked against the build's manifest.
2. Each file's size is held to within SIZE_DRIFT of the served build's: a
   source that came back half empty stops here. `--resized` skips this, for
   a build meant to differ (a payload with more in it), run by hand.
3. `<prefix>/manifest.json` is replaced by the build's manifest with its
   paths under `<label>/`, the old one kept as
   `<prefix>/<label>/previous-manifest.json`.
4. After the Worker's manifest check (two minutes at most, src/dataset.ts),
   scripts/smoke.ts asks production; if it fails, the previous manifest is
   put back.
5. Dated folders beyond the KEEP newest are deleted.

The routing files (routing-jp-drive, routing-jp-walk; pipeline/routing.py) are
uploaded the same way, and /v1/jp-route reads the last upload of each kind
through routing/<kind>-latest.json (src/route.ts), within the Worker's
manifest check; /v1/datasets lists them as jp-drive and jp-walk
(src/catalog.ts ROUTINGS), and there is no smoke test or switch. Their layout:

    routing/<label>/<kind>/<files>    the build's files (pipeline/routing.json), with its
                                      manifest.json, sources.lock.json and attribution.json
    routing/<kind>-latest.json        the manifest of the last upload, paths under <label>/,
                                      with build_inputs: what --changed compares with

Steps 1 and 2 are as above (the sizes held to the last upload's); then
`routing/<kind>-latest.json` is replaced, and a kind's folders beyond the KEEP
newest are deleted, the other kind's left alone. Then, as a one-off migration
(drop_legacy, to be removed later), the kind's objects from before the jp-
rename: routing/<date>/drive/ (or walk/) and routing/drive-latest.json (or
walk-latest.json), all of them: the new manifest names only jp- folders, and a
copy of the old manifest it replaces no longer reads them. /files serves every key
outside _private/, so the files can be read by anyone who knows their keys.

A second publish on one day writes the same folder again: a build found
broken can be replaced the same day. Its files are read by their hashes
(src/read.ts), so the switch is as safe as to a new folder, and what it
rolls back to is the day before's.

`--inputs` is what the next build would read that changes (DATASETS), and
the served manifest records what its build read; a scheduled run with
nothing changed stops there (`--changed`).
"""

import argparse
import email.utils
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
import relay  # noqa: E402
REMOTE = "r2:reearth-places"
SIZE_DRIFT = 0.15
KEEP = 3
# --changed's exit status when nothing has changed.
UNCHANGED = 3
MANIFEST_WAIT_S = 150
META = ["manifest.json", "sources.lock.json", "attribution.json"]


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
    """A page's text. A 429 or 5xx is tried again after the wait asked
    (Retry-After), or a growing one, as sources/overture-places/fetch.py does:
    Overture's catalog answered 429 on 2026-11-24."""
    req = urllib.request.Request(url, headers={"User-Agent": "reearth-whereabouts update"})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if attempt == 4 or not (e.code == 429 or e.code >= 500):
                raise
            wait = e.headers.get("Retry-After", "")
            time.sleep(min(int(wait) if wait.isdigit() else 15 * 2 ** attempt, 300))


KSJ_SOURCES = ("jp-ksj-n02", "jp-ksj-facilities")


def code_of(commit, paths):
    """The tree of what a build is made by, at a commit."""
    tree = subprocess.run(["git", "-C", str(ROOT), "rev-parse", *[f"{commit}:{p}" for p in paths]],
                          check=True, capture_output=True, text=True).stdout.split()
    return hashlib.sha256(" ".join(tree).encode()).hexdigest()[:16]


# What builds each collection, so that a change to one's code rebuilds that
# one alone: the POI build's pipeline and the sources jp-pois lists (with
# GeoNames for its anchors), and for the postal and address files jp.py and
# their source.
POI_CODE = ["pipeline/build.py", "pipeline/pois.py", "pipeline/formats.py", "pipeline/policy.py", "pipeline/geohash.py", "pipeline/shard.py",
            "pipeline/zh_script.py", "pipeline/zh_script.txt", "pipeline/mokuji.py", "pipeline/tools.json",
            "indexes/jp-pois.json", "sources/overture-places", "sources/jp-ksj-n02", "sources/jp-ksj-facilities",
            "sources/jp-mhlw-food", "sources/geonames", "sources/wikidata-geonames"]
JP_CODE = ["pipeline/jp.py", "pipeline/formats.py", "pipeline/mokuji.py", "pipeline/tools.json"]


def modified(url):
    """The day a published file was last changed, by its Last-Modified
    (through the relay for the registry, when JP_RELAY is set)."""
    req = relay.request(url, method="HEAD", user_agent="reearth-whereabouts update")
    try:
        r = urllib.request.urlopen(req, timeout=60)
    except urllib.error.HTTPError as e:
        raise relay.refused(url, e) from e
    with r:
        return email.utils.parsedate_to_datetime(r.headers["Last-Modified"]).strftime("%Y-%m-%d")


def ksj_of(commit):
    """The 国土数値情報 files the sources name at a commit: a new edition is a
    new URL in source.json."""
    urls = []
    for s in KSJ_SOURCES:
        text = subprocess.run(["git", "-C", str(ROOT), "show", f"{commit}:sources/{s}/source.json"],
                              check=True, capture_output=True, text=True).stdout
        urls += json.loads(text)["fetch"]
    return hashlib.sha256("\n".join(sorted(urls)).encode()).hexdigest()[:16]


def poi_inputs():
    """What the next POI build would read: the latest Overture release and
    permits' month, and this checkout's KSJ files and code."""
    out = {"overture": json.loads(get("https://stac.overturemaps.org/catalog.json"))["latest"]}
    m = re.search(r"(\d{4})年(\d{1,2})月末現在", get("https://i2fas.mhlw.go.jp/faspub/IO_S011001.do"))
    out["mhlw"] = f"{m.group(1)}-{int(m.group(2)):02d}" if m else None
    out["ksj"] = ksj_of("HEAD")
    out["code"] = code_of("HEAD", POI_CODE)
    return out


def locked(build):
    lock = json.loads((build / "sources.lock.json").read_text())
    if lock["pipeline"].get("dirty"):
        sys.exit("the build was made from a tree with changes; publish only builds of a commit")

    def version(source):
        vs = {f["upstream_version"] for f in lock["files"] if f["source"] == source and f.get("upstream_version")}
        if len(vs) != 1:
            sys.exit(f"{source}: the build read {sorted(vs) or 'no version'}, not one")
        return vs.pop()
    return lock["pipeline"]["commit"], version


def poi_inputs_of(build):
    """What a POI build read, the same keys as poi_inputs(), from its sources.lock.json."""
    commit, version = locked(build)
    return {"overture": version("overture-places"), "mhlw": version("jp-mhlw-food"), "ksj": ksj_of(commit),
            "code": code_of(commit, POI_CODE), "commit": commit}


def jp_inputs(source, url, also=()):
    """(now, of) for a postal or address collection: the day its table was
    last changed and the code that builds it (its source's folder, and the
    folders of `also`, sources it reads that are not watched), now and as a
    build read them."""
    paths = JP_CODE + [f"sources/{source}"] + [f"sources/{s}" for s in also]

    def now():
        return {source: modified(url), "code": code_of("HEAD", paths)}

    def of(build):
        commit, version = locked(build)
        return {source: version(source), "code": code_of(commit, paths), "commit": commit}
    return now, of


_postal = jp_inputs("jp-postal", "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip")
# The address file takes the census areas' links too (pipeline/jp.py
# address): the census's boundaries change with each census, and are fetched
# again with the registry; the code that links them is watched.
_abr = jp_inputs("jp-abr", "https://data.address-br.digital.go.jp/mt_town_fullset/mt_town_fullset_all.csv.zip",
                 also=["jp-estat-boundaries"])

# What builds the routing files: the workflow (its steps and ch.ts's
# arguments), the scripts of pipeline/ it runs, the sources' folders, and
# package.json, which pins the mokuji writer the build scripts import.
# pipeline/routing.py and routing.json check a build rather than make it,
# and are left out, so that a new expectation does not rebuild.
ROUTING_CODE = {
    "jp-drive": [".github/workflows/update-jp-drive.yml", "package.json",
                 "pipeline/drive-route/fetch.py", "pipeline/drive-route/junctions.py", "pipeline/drive-route/motorroads.py",
                 "pipeline/drive-route/prepare.py",
                 "pipeline/drive-route/build.ts", "pipeline/drive-route/ch.ts",
                 # OFF_MOTORWAYS, which build.ts and ch.ts write into the files
                 "packages/whereabouts/src/route/drive.ts",
                 "sources/overture-transportation", "sources/osm-japan"],
    "jp-walk": [".github/workflows/update-jp-walk.yml", "package.json",
                "pipeline/walk-route/prepare.py", "pipeline/walk-route/build.ts", "sources/osm-japan"],
}


def watched(kind):
    """The source whose version a kind's update watches (pipeline/routing.json)."""
    return json.loads((ROOT / "pipeline" / "routing.json").read_text())[kind]["watch"]


def routing_inputs(kind):
    """(now, of) for a kind of routing file: the version of the source it
    watches (Overture's latest release for the drives, the day of
    Geofabrik's extract for the walks) and its code, now and as a build read
    them."""
    def now():
        if kind == "jp-drive":
            version = json.loads(get("https://stac.overturemaps.org/catalog.json"))["latest"]
        else:
            # Its stderr passes through, so that a retry or a failure is in the log.
            version = subprocess.run([sys.executable, str(ROOT / "sources" / "osm-japan" / "fetch.py"), "--version"],
                                     check=True, stdout=subprocess.PIPE, text=True).stdout.strip()
        return {watched(kind): version, "code": code_of("HEAD", ROUTING_CODE[kind])}

    def of(build):
        commit, version = locked(build)
        return {watched(kind): version(watched(kind)), "code": code_of(commit, ROUTING_CODE[kind]), "commit": commit}
    return now, of


ROUTING_PREFIX = "routing"
_drive = routing_inputs("jp-drive")
_walk = routing_inputs("jp-walk")


def manual_of(source):
    """What a build of a collection made by hand read: its main source's
    version and the commit, from its sources.lock.json."""
    def of(build):
        commit, version = locked(build)
        return {source: version(source), "commit": commit}
    return of


def not_watched():
    sys.exit("this collection is built by hand, and nothing watches its sources")


# Each collection: its prefix in the bucket, the manifest keys whose entries
# are files beside the segments, the key the served manifest records its
# inputs under, and what the next build would read and what a build did.
DATASETS = {
    "jp-pois": {"prefix": "jp-pois", "listed": ["pois_near"], "inputs_key": "pois_inputs",
             "inputs": poi_inputs, "inputs_of": poi_inputs_of},
    "jp-postal": {"prefix": "jp-postal", "listed": [], "inputs_key": "build_inputs",
                  "inputs": _postal[0], "inputs_of": _postal[1]},
    "jp-address": {"prefix": "jp-address", "listed": ["jp_address_fuzzy"], "inputs_key": "build_inputs",
                   "inputs": _abr[0], "inputs_of": _abr[1]},
    # Built by hand (README, "Data"): published the same way, never watched.
    "places": {"prefix": "places", "listed": ["places_codes", "places_planet", "places_countries", "places_near"],
               "inputs_key": "build_inputs", "inputs": not_watched, "inputs_of": manual_of("geonames")},
    "jp-reverse": {"prefix": "jp-reverse", "listed": ["jp_reverse_municipalities"], "inputs_key": "build_inputs",
                   "inputs": not_watched, "inputs_of": manual_of("jp-estat-boundaries")},
    # Not a collection (above): `served` is the last upload's manifest, which /v1/jp-route reads.
    "routing-jp-drive": {"prefix": ROUTING_PREFIX, "routing": "jp-drive", "inputs_key": "build_inputs",
                         "served": f"{ROUTING_PREFIX}/jp-drive-latest.json", "inputs": _drive[0], "inputs_of": _drive[1]},
    "routing-jp-walk": {"prefix": ROUTING_PREFIX, "routing": "jp-walk", "inputs_key": "build_inputs",
                        "served": f"{ROUTING_PREFIX}/jp-walk-latest.json", "inputs": _walk[0], "inputs_of": _walk[1]},
}


def entries(manifest, keys):
    """Every file entry the manifest lists: segments, and those under keys,
    which hold one entry (jp_address_fuzzy) or one per country (pois_near)."""
    out = list(manifest["segments"])
    for k in keys:
        v = manifest.get(k)
        if isinstance(v, dict) and "path" in v:
            out.append(v)
        elif isinstance(v, dict):
            out += list(v.values())
    return out


def publish(name, build, label, dry_run, resized=False):
    d = DATASETS[name]
    prefix, key = d["prefix"], d["inputs_key"]
    manifest = json.loads((build / "manifest.json").read_text())
    listed = {e["path"]: e["length"] for e in entries(manifest, d["listed"])}
    for path, length in listed.items():
        if (build / path).stat().st_size != length:
            sys.exit(f"{path} is not the size the build's manifest says")

    served = remote_json(f"{prefix}/manifest.json")
    # Rebuilt on the day of the build served: the same folder is written
    # again (a build found broken is replaced), and what to roll back to is
    # what that build would have rolled back to, not itself, whose files
    # are about to be replaced.
    rollback = served
    if served and served.get(key, {}).get("label") == label:
        rollback = remote_json(f"{prefix}/{label}/previous-manifest.json")
        print(f"{label} is served already; replacing it, rolling back to "
              f"{(rollback or {}).get(key, {}).get('label', 'nothing')} if need be", file=sys.stderr)
    if served and not resized:
        # A served path is <label>/<path>; the rest is the build's path. Not
        # the base name alone: places has AF.mokuji (Africa) and
        # countries/AF.mokuji (Afghanistan).
        before = {e["path"].split("/", 1)[-1]: e["length"] for e in entries(served, d["listed"])}
        for path, length in listed.items():
            if path in before and abs(length - before[path]) > SIZE_DRIFT * before[path]:
                sys.exit(f"{path} is {length:,} bytes against {before[path]:,} served: more than {SIZE_DRIFT:.0%} apart")

    def under(path):
        return f"{label}/{path}"

    new = json.loads(json.dumps(manifest))
    for e in entries(new, d["listed"]):
        e["path"] = under(e["path"])
    new[key] = d["inputs_of"](build) | {"label": label}
    print(json.dumps(new[key], ensure_ascii=False), file=sys.stderr)
    if dry_run:
        print(json.dumps(new, indent=2, ensure_ascii=False))
        return

    dest = f"{REMOTE}/{prefix}/{label}"
    for f in [*listed, *META]:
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
    rclone("copyto", str(local_new), f"{REMOTE}/{prefix}/manifest.json", "--header-upload", "Content-Type: application/json")
    print(f"{prefix}/manifest.json now names {label}; waiting {MANIFEST_WAIT_S} s for the Worker", file=sys.stderr)
    time.sleep(MANIFEST_WAIT_S)
    smoke = subprocess.run(["node", str(ROOT / "scripts" / "smoke.ts")])
    if smoke.returncode != 0:
        if rollback:
            rclone("copyto", str(build / "previous-manifest.json"), f"{REMOTE}/{prefix}/manifest.json",
                   "--header-upload", "Content-Type: application/json")
            sys.exit(f"smoke test failed; {prefix}/manifest.json is back at {rollback.get(key, {}).get('label', 'the previous build')}")
        sys.exit("smoke test failed, with no previous manifest to put back")

    labels = sorted(d.rstrip("/") for d in rclone("lsf", "--dirs-only", f"{REMOTE}/{prefix}", capture=True).split())
    labels = [d for d in labels if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d)]
    for old in labels[:-KEEP]:
        print(f"deleting {prefix}/{old}/", file=sys.stderr)
        rclone("purge", f"{REMOTE}/{prefix}/{old}")


def publish_routing(name, build, label, dry_run, resized=False):
    """A build of routing files to routing/<label>/<kind>/, and
    routing/<kind>-latest.json to its manifest; nothing switches, and
    nothing is asked of production."""
    d = DATASETS[name]
    kind, prefix, key = d["routing"], d["prefix"], d["inputs_key"]
    manifest = json.loads((build / "manifest.json").read_text())
    if manifest.get("routing") != kind:
        sys.exit(f"{build}/manifest.json is of {manifest.get('routing')!r}, not {kind}")
    listed = {e["path"]: e["length"] for e in manifest["files"]}
    for path, length in listed.items():
        if (build / path).stat().st_size != length:
            sys.exit(f"{path} is not the size the build's manifest says")

    latest = remote_json(d["served"])
    if latest and not resized:
        before = {e["path"].rsplit("/", 1)[-1]: e["length"] for e in latest["files"]}
        for path, length in listed.items():
            if path in before and abs(length - before[path]) > SIZE_DRIFT * before[path]:
                sys.exit(f"{path} is {length:,} bytes against {before[path]:,} last uploaded: "
                         f"more than {SIZE_DRIFT:.0%} apart")

    folder = f"{label}/{kind}"
    new = json.loads(json.dumps(manifest))
    for e in new["files"]:
        e["path"] = f"{folder}/{e['path']}"
    new[key] = d["inputs_of"](build) | {"label": label}
    print(json.dumps(new[key], ensure_ascii=False), file=sys.stderr)
    if dry_run:
        print(json.dumps(new, indent=2, ensure_ascii=False))
        drop_legacy(prefix, kind, new, dry_run=True)
        return

    dest = f"{REMOTE}/{prefix}/{folder}"
    for f in [*listed, *META]:
        content_type = "application/json" if f.endswith(".json") else "application/octet-stream"
        rclone("copyto", str(build / f), f"{dest}/{f}", "--header-upload", f"Content-Type: {content_type}",
               "--s3-upload-concurrency", "8")
    sizes = {line.split()[-1]: int(line.split()[0]) for line in rclone("ls", dest, capture=True).splitlines()}
    for path, length in listed.items():
        if sizes.get(path) != length:
            sys.exit(f"{dest}/{path} is {sizes.get(path)} bytes in the bucket, not {length}")

    local_new = build / "manifest.published.json"
    local_new.write_text(json.dumps(new, indent=2, ensure_ascii=False) + "\n")
    rclone("copyto", str(local_new), f"{REMOTE}/{d['served']}", "--header-upload", "Content-Type: application/json")
    print(f"{d['served']} now names {label}", file=sys.stderr)

    # The dated folders that hold this kind, oldest first; the other kind's
    # files in them stay.
    dirs = rclone("lsf", "--dirs-only", "-R", "--max-depth", "2", f"{REMOTE}/{prefix}", capture=True).split()
    labels = sorted({p.split("/")[0] for p in dirs
                     if p.rstrip("/").split("/")[1:] == [kind] and re.fullmatch(r"\d{4}-\d{2}-\d{2}", p.split("/")[0])})
    for old in labels[:-KEEP]:
        print(f"deleting {prefix}/{old}/{kind}/", file=sys.stderr)
        rclone("purge", f"{REMOTE}/{prefix}/{old}/{kind}")

    drop_legacy(prefix, kind, new)


# One-off migration, to be removed once each kind has had a jp- upload:
# before the jp- rename the kinds were drive and walk, uploaded to
# routing/<date>/drive/ and routing/drive-latest.json (and walk's). Until
# that upload, jp-<kind>-latest.json may be a copy of the old manifest,
# naming the old folders.
LEGACY_KINDS = {"jp-drive": "drive", "jp-walk": "walk"}


def drop_legacy(prefix, kind, latest, dry_run=False):
    """After routing/<kind>-latest.json is written with `latest`, the same
    kind's objects under its name from before the jp- rename: every
    routing/<date>/<old>/ folder and routing/<old>-latest.json, and nothing
    else; never a folder `latest` lists a file in (a guard: an upload's
    manifest names only its jp- folder). --dry-run lists them, and says so
    when the bucket cannot be listed."""
    old = LEGACY_KINDS[kind]
    named = {e["path"].rsplit("/", 1)[0] for e in latest["files"]}
    try:
        dirs = rclone("lsf", "--dirs-only", "-R", "--max-depth", "2", f"{REMOTE}/{prefix}", capture=True).split()
        keys = rclone("lsf", "--files-only", "--max-depth", "1", f"{REMOTE}/{prefix}", capture=True).split()
    except subprocess.CalledProcessError:
        if not dry_run:
            raise
        print(f"could not list {prefix}/: the objects from before the jp- rename are not listed", file=sys.stderr)
        return
    folders = sorted(p.rstrip("/") for p in dirs if re.fullmatch(rf"\d{{4}}-\d{{2}}-\d{{2}}/{old}/?", p))
    verb = "would delete" if dry_run else "deleting"
    for f in folders:
        if f in named:
            print(f"keeping {prefix}/{f}/: {prefix}/{kind}-latest.json names it", file=sys.stderr)
            continue
        print(f"{verb} {prefix}/{f}/ (from before the jp- rename)", file=sys.stderr)
        if not dry_run:
            rclone("purge", f"{REMOTE}/{prefix}/{f}")
    if f"{old}-latest.json" in keys:
        print(f"{verb} {prefix}/{old}-latest.json (from before the jp- rename)", file=sys.stderr)
        if not dry_run:
            rclone("deletefile", f"{REMOTE}/{prefix}/{old}-latest.json")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("dataset", choices=sorted(DATASETS))
    p.add_argument("--build", type=pathlib.Path)
    p.add_argument("--label", help="the dated folder, e.g. 2026-11-21")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--inputs", action="store_true")
    p.add_argument("--changed", action="store_true")
    p.add_argument("--resized", action="store_true",
                   help="skip the size check: a build whose files are meant to differ from the served ones' "
                   "by more than SIZE_DRIFT (a payload with more in it)")
    a = p.parse_args()
    d = DATASETS[a.dataset]
    if a.inputs:
        print(json.dumps(d["inputs"](), ensure_ascii=False))
    elif a.changed:
        served = (remote_json(d.get("served", f"{d['prefix']}/manifest.json")) or {}).get(d["inputs_key"], {})
        now = d["inputs"]()
        changed = {k: [served.get(k), v] for k, v in now.items() if served.get(k) != v}
        print(json.dumps(changed, ensure_ascii=False))
        # Not 1, which is also what Python exits with on an exception: a
        # source that cannot be asked is a failure, not nothing new.
        sys.exit(0 if changed else UNCHANGED)
    else:
        if not (a.build and a.label and re.fullmatch(r"\d{4}-\d{2}-\d{2}", a.label)):
            p.error("--build and --label YYYY-MM-DD are needed")
        run = publish_routing if "routing" in d else publish
        run(a.dataset, a.build, a.label, a.dry_run, a.resized)


if __name__ == "__main__":
    main()
