#!/usr/bin/env python3
"""The routing files' steps in the pipeline, around the build scripts in
proto/drive-route and proto/walk-route, which stay where they are while the
routers are prototypes (proto/TOWARD-RELEASE.md).

    python3 pipeline/routing.py licenses jp-drive
    python3 pipeline/routing.py samples jp-drive > work/drive/samples.json
    python3 pipeline/routing.py gate jp-drive work/drive/drives.json [--no-motorways]
    python3 pipeline/routing.py gate jp-drive work/drive/ch.json --against work/drive/drives.json [--same]
    python3 pipeline/routing.py gate jp-walk work/walk/walks.json
    python3 pipeline/routing.py assemble jp-drive work/drive --lock work/drive/fetch.lock.json --lock work/osm/fetch.lock.json

What each kind is made of, and what its drives or walks should come to, is
pipeline/routing.json. The steps:

- `licenses`: every source of the kind, and each dataset a source gathers,
  is under a license of the kind's family (schema/license-families.json),
  as pipeline/build.py checks an index's; scripts/validate.py checks the
  same in CI. The routing files are ODbL, apart from every permissive file.
- `samples`: the drives of routing.json as proto/drive-route/cli.ts and
  cli-ch.ts read them (--samples).
- `gate`: the results those CLIs and proto/walk-route/cli.ts write with
  --json, held to what routing.json expects (see gate()). It exits 1 on the
  first build that fails any, before anything is uploaded.
- `assemble`: beside the files in the directory, the build's manifest.json
  (each file's size and sha256), sources.lock.json (what was read, from the
  sources' fetch.lock.json, and the commit) and attribution.json, which
  scripts/publish.py uploads with them.

Standard library only.
"""

import argparse
import datetime
import json
import math
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from build import check_licenses, git_state, sha256  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
LICENSE = "ODbL-1.0"
# How far a result may be from routing.json's figures: Overture's and OSM's
# roads change from one release to the next.
TOLERANCE = 0.15
# A point of a sample snaps to a vertex no farther than this.
SNAP_M = 1000
# Average speed of a drive, km/h: the classes' speeds run from 15 (residential)
# to 80 (motorway) in proto/drive-route/prepare.py.
DRIVE_KMH = (8, 100)


def definitions():
    return json.loads((ROOT / "pipeline" / "routing.json").read_text())


def sources_of(kind):
    return [json.loads((ROOT / "sources" / s / "source.json").read_text()) for s in definitions()[kind]["sources"]]


def licenses(kind):
    d = definitions()[kind]
    sources = sources_of(kind)
    check_licenses(d, sources)
    for s in sources:
        if s["license"] != LICENSE:
            sys.exit(f"{s['id']} is {s['license']}; the routing files are written as {LICENSE}")
    return sources


def km_between(a, b):
    """Great-circle distance between two [lon, lat], in km."""
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6371.0088 * math.asin(math.sqrt(h))


def near(value, expected):
    return abs(value - expected) <= TOLERANCE * expected


def credited(r, sources):
    """Problems with a result's credit: it carries the file's license and
    attribution (route.js, ch.js), which must be ODbL and name every source."""
    out = []
    if r.get("license") != LICENSE:
        out.append(f"license {r.get('license')!r}, not {LICENSE}")
    for s in sources:
        if s["attribution"] not in (r.get("attribution") or ""):
            out.append(f"attribution {r.get('attribution')!r} lacks {s['attribution']!r}")
    return out


def gate_drive(results, motorways, against, same=False):
    """A drive of every sample, kept to the turns ("levels" from cli.ts,
    "ch" from cli-ch.ts): found; each end snapped within SNAP_M; along the
    roads no shorter than the straight line and no more than 2.5 times it
    and 5 km; at an average speed within DRIVE_KMH; by motorway, within
    TOLERANCE of routing.json's km and minutes where it has them; credited
    to every source. With `against` (cli.ts's results over the same file), a
    hierarchy's drive is found when the levels' is and is no slower, as
    cli-ch.ts asks when it runs both; with `same` too, exactly as quick: a
    hierarchy over level 0 finds the levels' drive every time
    (proto/drive-route/README.md, All of Japan), so a quicker one there is a
    wrong shortcut."""
    d = definitions()["jp-drive"]
    sources = sources_of("jp-drive")
    runs = {r["name"]: r for r in results if r.get("run") in ("levels", "ch") and r.get("turns", True)}
    levels = {r["name"]: r for r in (against or []) if r.get("run") == "levels" and r.get("turns", True)}
    problems = []
    for s in d["samples"]:
        name = s["name"]
        r = runs.get(name)
        if r is None:
            problems.append(f"{name}: no result")
            continue
        if not r.get("found"):
            problems.append(f"{name}: not found ({r.get('reason')})")
            continue
        straight = km_between(s["from"], s["to"])
        km, minutes = r["km"], r["seconds"] / 60
        if any(m > SNAP_M for m in r.get("snapped", [])):
            problems.append(f"{name}: an end snapped {max(r['snapped']):.0f} m away")
        if not (straight - 2 * SNAP_M / 1000 <= km <= 2.5 * straight + 5):
            problems.append(f"{name}: {km} km for {straight:.1f} km in a straight line")
        kmh = km / (minutes / 60) if minutes else math.inf
        if not (DRIVE_KMH[0] <= kmh <= DRIVE_KMH[1]):
            problems.append(f"{name}: {kmh:.0f} km/h on average")
        e = s.get("motorways") if motorways else None
        if e and not (near(km, e["km"]) and near(minutes, e["minutes"])):
            problems.append(f"{name}: {km} km, {minutes:.0f} min; expected about {e['km']} km, {e['minutes']} min")
        if r.get("motorways", True) != motorways:
            problems.append(f"{name}: driven with motorways {r.get('motorways')}, not {motorways}")
        problems += [f"{name}: {p}" for p in credited(r, sources)]
        if against is not None:
            lv = levels.get(name)
            if lv is None or not lv.get("found"):
                problems.append(f"{name}: the levels' drive to compare with is missing")
            elif r["costExact"] > lv["costExact"]:
                problems.append(f"{name}: {r['costExact']} tenths of a second, slower than the levels' {lv['costExact']}")
            elif same and r["costExact"] != lv["costExact"]:
                problems.append(f"{name}: {r['costExact']} tenths of a second, not the levels' {lv['costExact']}")
        print(f"{name}: {km} km, {minutes:.0f} min, {kmh:.0f} km/h", file=sys.stderr)
    return problems


def gate_walk(results):
    """A walk of every name routing.json lists, on foot (not the wheelchair
    runs, whose tags are often missing): found, or refused when routing.json
    says so; within TOLERANCE of its km; the same length whether the ring is
    read ahead or not (A*'s cost), since both are exact; credited to OSM."""
    expect = definitions()["jp-walk"]["expect"]
    sources = sources_of("jp-walk")
    problems = []
    for name, e in expect.items():
        runs = [r for r in results if r.get("name") == name and not r.get("wheelchair")]
        if not runs:
            problems.append(f"{name}: no result")
            continue
        for r in runs:
            where = f"{name} [{r.get('prefetch')}]"
            if "refused" in e:
                if r.get("found") or not str(r.get("reason", "")).startswith(e["refused"]):
                    problems.append(f"{where}: expected refused ({e['refused']}), got {r.get('reason') or 'a walk'}")
            elif not r.get("found"):
                problems.append(f"{where}: not found ({r.get('reason')})")
            elif not near(r["metres"] / 1000, e["km"]):
                problems.append(f"{where}: {r['metres'] / 1000:.2f} km; expected about {e['km']} km")
            problems += [f"{where}: {p}" for p in credited(r, sources)]
        costs = {r.get("costExact") for r in runs if r.get("found")}
        if len(costs) > 1:
            problems.append(f"{name}: costs {sorted(costs)}, by how far it read ahead")
        if runs[0].get("found"):
            print(f"{name}: {runs[0]['metres'] / 1000:.2f} km", file=sys.stderr)
    return problems


def gate(kind, path, motorways=True, against=None, same=False):
    results = json.loads(pathlib.Path(path).read_text())
    if kind == "jp-drive":
        levels = json.loads(pathlib.Path(against).read_text()) if against else None
        problems = gate_drive(results, motorways, levels, same)
    else:
        problems = gate_walk(results)
    for p in problems:
        print(p, file=sys.stderr)
    if problems:
        sys.exit(f"{kind}: {len(problems)} problem(s) in {path}")
    print(f"{kind}: {path} passes", file=sys.stderr)


def assemble(kind, d, locks):
    sources = licenses(kind)
    defn = definitions()[kind]
    d = pathlib.Path(d)
    missing = [f for f in defn["files"] if not (d / f).is_file()]
    if missing:
        sys.exit(f"{d}: {', '.join(missing)} missing")
    files = []
    for f in defn["files"]:
        files.append({"path": f, "length": (d / f).stat().st_size, "sha256": sha256(d / f)})
    read = [e for lock in locks for e in json.loads(pathlib.Path(lock).read_text())]
    have = {e["source"] for e in read}
    if have != set(defn["sources"]):
        sys.exit(f"the locks given are of {sorted(have)}, not {sorted(defn['sources'])}")
    manifest = {"routing": kind, "license": LICENSE, "attribution": "; ".join(s["attribution"] for s in sources), "files": files}
    lock = {
        "routing": kind,
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pipeline": git_state(ROOT),
        "files": read,
        "outputs": {f["path"]: {"bytes": f["length"], "sha256": f["sha256"]} for f in files},
    }
    (d / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    (d / "sources.lock.json").write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n")
    (d / "attribution.json").write_text(json.dumps([
        {k: s[k] for k in ("id", "name", "producer", "website", "license", "license_url", "attribution")}
        for s in sources
    ], indent=2, ensure_ascii=False) + "\n")
    for f in files:
        print(f"{f['path']}: {f['length']:,} bytes, sha256 {f['sha256'][:12]}", file=sys.stderr)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="step", required=True)
    s = sub.add_parser("licenses")
    s.add_argument("kind", choices=["jp-drive", "jp-walk"])
    s = sub.add_parser("samples")
    s.add_argument("kind", choices=["jp-drive"])
    s = sub.add_parser("gate")
    s.add_argument("kind", choices=["jp-drive", "jp-walk"])
    s.add_argument("results", help="cli.ts's or cli-ch.ts's --json output")
    s.add_argument("--no-motorways", action="store_true", help="the drives kept off motorways")
    s.add_argument("--against", help="cli.ts's results over the same drive file, for a hierarchy's")
    s.add_argument("--same", action="store_true", help="with --against: as quick as the levels, not only no slower "
                   "(a hierarchy over level 0)")
    s = sub.add_parser("assemble")
    s.add_argument("kind", choices=["jp-drive", "jp-walk"])
    s.add_argument("dir")
    s.add_argument("--lock", action="append", default=[], help="a source's fetch.lock.json; one for each source")
    a = p.parse_args()
    if a.step == "licenses":
        for s in licenses(a.kind):
            print(f"{s['id']}: {s['license']}", file=sys.stderr)
    elif a.step == "samples":
        print(json.dumps([[s["name"], s["from"], s["to"]] for s in definitions()["jp-drive"]["samples"]], ensure_ascii=False))
    elif a.step == "gate":
        gate(a.kind, a.results, not a.no_motorways, a.against, a.same)
    else:
        assemble(a.kind, a.dir, a.lock)


if __name__ == "__main__":
    main()
