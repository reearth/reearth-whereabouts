#!/usr/bin/env python3
"""Download Geofabrik's OpenStreetMap extract of Japan, for the walk file and
the drive file's junction names.

    python3 sources/osm-japan/fetch.py --out work/osm
    python3 sources/osm-japan/fetch.py --out work/osm --url https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf
    python3 sources/osm-japan/fetch.py --version   # the extract the next download would be, as YYYY-MM-DD

Geofabrik answers `japan-latest.osm.pbf` with a redirect to the day's file
(`japan-261201.osm.pbf`, 2.6 GB). That file is downloaded, under the latest
name the routing scripts expect (proto/walk-route/prepare.py and
proto/drive-route/junctions.py write it into the files' metadata), checked
against Geofabrik's MD5 of it, and recorded in <out>/fetch.lock.json with its
sha256, size and Last-Modified; its day is the upstream_version
(scripts/publish.py routing-jp-walk --changed compares it).

A broken connection is resumed with a Range request, a few times. Standard
library only.
"""

import argparse
import datetime
import email.utils
import hashlib
import http.client
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
USER_AGENT = "reearth-whereabouts update (https://github.com/reearth/reearth-whereabouts)"
CHUNK = 1 << 22
TRIES = 6


def request(url, method="GET", headers=None):
    return urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT, **(headers or {})})


def resolve(url):
    """(the dated file's URL, its day as YYYY-MM-DD or None, Last-Modified)
    that `url` redirects to today."""
    with urllib.request.urlopen(request(url, "HEAD"), timeout=60) as res:
        final = res.geturl()
        last_modified = res.headers.get("Last-Modified")
    m = re.search(r"-(\d{2})(\d{2})(\d{2})\.osm\.pbf$", final)
    day = f"20{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else None
    if not day and last_modified:
        day = email.utils.parsedate_to_datetime(last_modified).strftime("%Y-%m-%d")
    return final, day, last_modified


def download(url, dest):
    """The file at url into dest, resumed where a try broke off."""
    part = dest.with_name(dest.name + ".part")
    if part.exists():
        part.unlink()
    for attempt in range(TRIES):
        have = part.stat().st_size if part.exists() else 0
        try:
            headers = {"Range": f"bytes={have}-"} if have else {}
            with urllib.request.urlopen(request(url, headers=headers), timeout=120) as res, open(part, "ab" if have else "wb") as f:
                if have and res.status != 206:
                    sys.exit(f"{url}: asked to resume at {have:,} and answered {res.status}")
                while block := res.read(CHUNK):
                    f.write(block)
            break
        # A connection cut short ends in IncompleteRead (an HTTPException)
        # or a reset (an OSError, as URLError and timeouts are).
        except (OSError, http.client.HTTPException) as e:
            if attempt == TRIES - 1:
                raise
            print(f"{url}: {e}; again in {30 * (attempt + 1)} s", file=sys.stderr)
            time.sleep(30 * (attempt + 1))
    os.replace(part, dest)


def digests(path):
    md5, sha = hashlib.md5(), hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(CHUNK):
            md5.update(block)
            sha.update(block)
    return md5.hexdigest(), sha.hexdigest()


def main():
    source = json.loads((HERE / "source.json").read_text())
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/osm")
    parser.add_argument("--url", default=source["fetch"][0], help="a -latest.osm.pbf of Geofabrik's")
    parser.add_argument("--version", action="store_true", help="print the day of the extract the URL now names, and stop")
    args = parser.parse_args()

    final, day, last_modified = resolve(args.url)
    if not day:
        sys.exit(f"{final}: no day in its name and no Last-Modified, so no version to record")
    if args.version:
        print(day)
        return
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    dest = out / args.url.rsplit("/", 1)[1]
    print(f"downloading {final} as {dest}", file=sys.stderr)
    t0 = time.time()
    download(final, dest)
    with urllib.request.urlopen(request(final + ".md5"), timeout=60) as res:
        expected = res.read().decode().split()[0]
    md5, sha = digests(dest)
    if md5 != expected:
        sys.exit(f"{dest}: MD5 {md5}, Geofabrik's {expected}")
    entry = {
        "source": source["id"],
        "url": final,
        "file": dest.name,
        "retrieved_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": sha,
        "bytes": dest.stat().st_size,
        "upstream_version": day,
        "last_modified": last_modified,
        "md5": md5,
    }
    (out / "fetch.lock.json").write_text(json.dumps([entry], indent=2, ensure_ascii=False) + "\n")
    print(f"{entry['bytes']:,} bytes in {time.time() - t0:.0f} s, extract of {day}, sha256 {sha[:12]}", file=sys.stderr)


if __name__ == "__main__":
    main()
