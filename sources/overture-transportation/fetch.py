#!/usr/bin/env python3
"""Fetch Japan's roads from an Overture Maps release, for the drive files.

    work/venv/bin/python sources/overture-transportation/fetch.py --out work/drive
    work/venv/bin/python sources/overture-transportation/fetch.py --out work/drive --release 2026-11-18.0 --region kanto

The reading is pipeline/drive-route/fetch.py's, run here with the release asked
of Overture's STAC catalog (the latest, unless --release names one) and with
the region of Japan: segments.parquet, connectors.parquet and release.txt in
--out, the directory prepare.py and build.ts then work in. This adds
<out>/fetch.lock.json, as every source's fetch does: the release as each
file's upstream_version, and the hash and size of the two parquet files.

Needs DuckDB (pip install duckdb, as for overture-places). With all of Japan,
DuckDB is held to FETCH_MEMORY_LIMIT (4 GB by default; pipeline/drive-route/fetch.py).
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
STAC = "https://stac.overturemaps.org"
USER_AGENT = "reearth-whereabouts update (https://github.com/reearth/reearth-whereabouts)"


def latest():
    """The latest release, from the STAC catalog; a 429 or 5xx is asked again
    (sources/overture-places/fetch.py)."""
    req = urllib.request.Request(f"{STAC}/catalog.json", headers={"User-Agent": USER_AGENT})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                return json.load(res)["latest"]
        except urllib.error.HTTPError as e:
            if attempt == 4 or not (e.code == 429 or e.code >= 500):
                raise
            wait = e.headers.get("Retry-After", "")
            time.sleep(min(int(wait) if wait.isdigit() else 15 * 2 ** attempt, 300))


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(1 << 20):
            h.update(block)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/drive")
    parser.add_argument("--release", help="e.g. 2026-11-18.0; the latest by default")
    parser.add_argument("--region", default="japan", help="pipeline/drive-route/fetch.py's: japan, or kanto to try")
    args = parser.parse_args()

    source = json.loads((HERE / "source.json").read_text())
    release = args.release or latest()
    out = pathlib.Path(args.out)
    print(f"release {release}, region {args.region}", file=sys.stderr)
    subprocess.run([sys.executable, "-I", str(ROOT / "pipeline" / "drive-route" / "fetch.py"), str(out),
                    "--release", release, "--region", args.region], check=True)

    retrieved = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    base = f"s3://overturemaps-us-west-2/release/{release}/theme=transportation"
    entries = []
    for name, kind in (("segments.parquet", "segment"), ("connectors.parquet", "connector")):
        path = out / name
        entries.append({
            "source": source["id"],
            "url": f"{base}/type={kind}/",
            "file": name,
            "retrieved_at": retrieved,
            "sha256": sha256_of(path),
            "bytes": path.stat().st_size,
            "upstream_version": release,
            # DuckDB writes the rows in another order each run, so the hash
            # names this copy, not the release (pipeline/drive-route/fetch.py).
            "note": f"the {kind}s in region {args.region}'s boxes, as pipeline/drive-route/fetch.py selects them",
        })
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
