#!/usr/bin/env python3
"""Download Geofabrik's OpenStreetMap extract of Japan, for the walk file and
the drive file's junction names.

    python3 sources/osm-japan/fetch.py --out work/osm
    python3 sources/osm-japan/fetch.py --out work/osm --url https://download.geofabrik.de/asia/japan/kanto-latest.osm.pbf
    python3 sources/osm-japan/fetch.py --version   # the extract the next download would be, as YYYY-MM-DD

Geofabrik answers `japan-latest.osm.pbf` with a redirect to the day's file
(`japan-261201.osm.pbf`, 2.6 GB). That file is downloaded, under the latest
name the routing scripts expect (pipeline/walk-route/prepare.py and
pipeline/drive-route/junctions.py write it into the files' metadata), checked
against Geofabrik's MD5 of it, and recorded in <out>/fetch.lock.json with its
sha256, size and Last-Modified; its day is the upstream_version
(scripts/publish.py routing-jp-walk --changed compares it).

A broken connection is resumed with a Range request, a few times, and the
other requests are made again over a few minutes when refused, timed out or
answered with a 5xx or 429. Standard library only, but for --cache.

    python -I sources/osm-japan/fetch.py --out work/osm --cache r2:reearth-places/_private/osm-japan

With --cache, the extract kept at that rclone remote (the last run's, with
its fetch.lock.json) is downloaded instead, checked against its sha256, and
brought up to date with Geofabrik's daily diffs (pyosmium-up-to-date, by the
replication URL in its header): a week's diffs are about 30 MB, where the
whole extract took 40 min from Geofabrik. A whole download is made instead
when there is none kept, it was downloaded whole FULL_EVERY_DAYS before, its
sha256 is not its lock's, or anything in the update fails; the result is put
back unless nothing changed. Needs rclone (with the R2 keys, as
scripts/publish.py) and pyosmium.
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
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
USER_AGENT = "reearth-whereabouts update (https://github.com/reearth/reearth-whereabouts)"
CHUNK = 1 << 22
TRIES = 6
ROOT = HERE.parent.parent
# A kept extract is downloaded whole again after this, so that whatever the
# diffs miss does not last.
FULL_EVERY_DAYS = 28
# Seconds waited before each further try of a small request that failed in a
# way that may pass (transient): Geofabrik has refused connections for a few
# minutes at a time, and a refusal should not fail the week's build.
WAITS = (10, 30, 60, 120)


def request(url, method="GET", headers=None):
    return urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT, **(headers or {})})


# The failures of a connection that may pass: refused, reset (TLS's too),
# timed out, or a name that did not resolve. Not a certificate refused, or a
# disk full or unwritable, which waiting will not mend.
PASSING = (ConnectionError, TimeoutError, socket.gaierror, ssl.SSLEOFError)


def transient(e):
    """Whether a request that raised `e` may succeed if made again: a refused,
    reset or timed-out connection, a name not resolved, one cut short, or an
    HTTP 5xx or 429. Any other HTTP error, a certificate refused, a URL urllib
    cannot open, or a local file's error will not."""
    if isinstance(e, urllib.error.HTTPError):
        return e.code == 429 or e.code >= 500
    if isinstance(e, urllib.error.URLError):
        return isinstance(e.reason, PASSING)
    return isinstance(e, (*PASSING, http.client.HTTPException))


def retried(url, call):
    """call(), made again after each of WAITS while it fails transiently."""
    for wait in (*WAITS, None):
        try:
            return call()
        except (OSError, http.client.HTTPException) as e:
            if wait is None or not transient(e):
                raise
            print(f"{url}: {e}; again in {wait} s", file=sys.stderr)
            time.sleep(wait)


def resolve(url):
    """(the dated file's URL, its day as YYYY-MM-DD or None, Last-Modified)
    that `url` redirects to today."""
    def head():
        with urllib.request.urlopen(request(url, "HEAD"), timeout=60) as res:
            return res.geturl(), res.headers.get("Last-Modified")
    final, last_modified = retried(url, head)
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
        # or a reset (an OSError, as URLError and timeouts are). A 404 or
        # 403 will not pass by waiting, so it is not tried again.
        except (OSError, http.client.HTTPException) as e:
            if attempt == TRIES - 1 or not transient(e):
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


def rclone(*args):
    return subprocess.run(["rclone", "--config", str(ROOT / "rclone.conf.example"), *args]).returncode


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def from_cache(cache, out, dest):
    """The extract kept at `cache`, up to date: (its fetch.lock.json entry,
    whether it changed), or None if a whole download is wanted instead, with
    nothing of it left in `out`."""
    new = dest.with_name("new-" + dest.name)
    try:
        got = update_kept(cache, out, dest, new)
    except Exception as e:  # a kept extract is a shortcut: anything wrong, and the whole one is downloaded
        print(f"{cache}: {e!r}", file=sys.stderr)
        got = None
    new.unlink(missing_ok=True)
    (out / "kept.lock.json").unlink(missing_ok=True)
    if got is None:
        dest.unlink(missing_ok=True)
    return got


def update_kept(cache, out, dest, new):
    kept = out / "kept.lock.json"
    if rclone("copyto", f"{cache}/fetch.lock.json", str(kept)) != 0 or not kept.exists():
        print(f"{cache}: none kept", file=sys.stderr)
        return None
    entry = json.loads(kept.read_text())[0]
    downloaded = datetime.datetime.fromisoformat(entry["downloaded_at"].replace("Z", "+00:00"))
    age = (datetime.datetime.now(datetime.timezone.utc) - downloaded).total_seconds() / 86400
    # Half a day short, so that the run four weeks on, which may start a
    # little earlier in the day, downloads it whole.
    if age >= FULL_EVERY_DAYS - 0.5:
        print(f"{cache}: downloaded whole {age:.1f} days ago, so again", file=sys.stderr)
        return None
    t0 = time.time()
    if rclone("copyto", f"{cache}/{dest.name}", str(dest)) != 0 or not dest.exists() or digests(dest)[1] != entry["sha256"]:
        print(f"{cache}/{dest.name}: not read, or not the sha256 its lock gives", file=sys.stderr)
        return None
    print(f"{cache}/{dest.name} read in {time.time() - t0:.0f} s", file=sys.stderr)
    import osmium  # only here: the rest is standard library

    def sequence():
        h = osmium.io.Reader(str(dest), osmium.osm.osm_entity_bits.NOTHING).header()
        return int(h.get("osmosis_replication_sequence_number") or -1), h

    # pyosmium's script, beside this Python's executable when pip put it there.
    up = pathlib.Path(sys.executable).with_name("pyosmium-up-to-date")
    up = str(up) if up.exists() else shutil.which("pyosmium-up-to-date")
    if not up:
        print("no pyosmium-up-to-date", file=sys.stderr)
        return None
    before, _ = sequence()
    if before < 0:
        print(f"{dest}: no replication sequence in its header", file=sys.stderr)
        return None
    t0 = time.time()
    # 0: up to date (and nothing written if it was already); 1: some applied,
    # more to come, or a crash, told apart by whether the sequence moved;
    # anything else, a signal's negative code too: failed, with what it wrote
    # not to be trusted.
    seq = before
    for _ in range(5):
        new.unlink(missing_ok=True)
        rc = subprocess.run([up, "-v", "-o", str(new), str(dest)]).returncode
        if rc not in (0, 1):
            print(f"pyosmium-up-to-date failed ({rc})", file=sys.stderr)
            return None
        if new.exists():
            os.replace(new, dest)
        last, seq = seq, sequence()[0]
        if rc == 0:
            break
        if seq <= last:
            print(f"pyosmium-up-to-date answered 1 and stayed at {seq}", file=sys.stderr)
            return None
    else:
        print("pyosmium-up-to-date: still behind after 5 rounds", file=sys.stderr)
        return None
    if seq == before:
        print(f"already up to date ({seq})", file=sys.stderr)
        return entry, False
    _, header = sequence()
    stamp = header.get("osmosis_replication_timestamp")
    if not stamp:
        print(f"{dest}: no replication timestamp in its header", file=sys.stderr)
        return None
    _, sha = digests(dest)
    entry.pop("md5", None)
    entry.pop("last_modified", None)
    entry.update(
        retrieved_at=now(),
        sha256=sha,
        bytes=dest.stat().st_size,
        upstream_version=stamp[:10],
        replication={"url": header.get("osmosis_replication_base_url"), "sequence": seq, "timestamp": stamp},
    )
    print(f"updated from {before} to {seq} ({stamp}) in {time.time() - t0:.0f} s", file=sys.stderr)
    return entry, True


def main():
    source = json.loads((HERE / "source.json").read_text())
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/osm")
    parser.add_argument("--url", default=source["fetch"][0], help="a -latest.osm.pbf of Geofabrik's")
    parser.add_argument("--version", action="store_true", help="print the day of the extract the URL now names, and stop")
    parser.add_argument("--cache", help="an rclone remote to keep the extract at, and update it from")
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
    got = from_cache(args.cache, out, dest) if args.cache else None
    entry, changed = got if got else (whole(final, day, last_modified, dest), True)
    (out / "fetch.lock.json").write_text(json.dumps([entry], indent=2, ensure_ascii=False) + "\n")
    if args.cache and changed:
        # The extract first, so that a lock never names one not there yet.
        for f in (dest, out / "fetch.lock.json"):
            if rclone("copyto", str(f), f"{args.cache}/{f.name}") != 0:
                sys.exit(f"{f}: not put in {args.cache}")


def whole(final, day, last_modified, dest):
    """The extract downloaded from Geofabrik: its fetch.lock.json entry."""
    source = json.loads((HERE / "source.json").read_text())
    print(f"downloading {final} as {dest}", file=sys.stderr)
    t0 = time.time()
    started = now()
    download(final, dest)
    def md5_file():
        with urllib.request.urlopen(request(final + ".md5"), timeout=60) as res:
            return res.read().decode().split()[0]
    expected = retried(final + ".md5", md5_file)
    md5, sha = digests(dest)
    if md5 != expected:
        sys.exit(f"{dest}: MD5 {md5}, Geofabrik's {expected}")
    entry = {
        "source": source["id"],
        "url": final,
        "file": dest.name,
        "retrieved_at": now(),
        "sha256": sha,
        "bytes": dest.stat().st_size,
        "upstream_version": day,
        "last_modified": last_modified,
        "md5": md5,
    }
    # When the download began: what the kept extract's age is counted from.
    entry["downloaded_at"] = started
    print(f"{entry['bytes']:,} bytes in {time.time() - t0:.0f} s, extract of {day}, sha256 {sha[:12]}", file=sys.stderr)
    return entry


if __name__ == "__main__":
    main()
