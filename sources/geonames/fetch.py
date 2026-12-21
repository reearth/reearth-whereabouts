#!/usr/bin/env python3
"""Download the GeoNames files source.json lists into a working directory.

    python3 sources/geonames/fetch.py --out work/geonames
    python3 sources/geonames/fetch.py --out work/geonames --from ../mokuji/tmp/data/geonames

--from reuses files already downloaded instead of fetching 600 MB again. They
are linked, not copied. For a .zip URL, the unzipped .txt is accepted in its
place; normalize reads either.

Every file is recorded in <out>/fetch.lock.json with its hash, size and when it
was retrieved, because GeoNames rebuilds these files daily under the same name.
The pipeline copies those entries into the build's sources.lock.json.
"""

import argparse
import datetime
import email.utils
import hashlib
import json
import os
import pathlib
import sys
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

HERE = pathlib.Path(__file__).resolve().parent
CHUNK = 1 << 20


def utc(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(CHUNK):
            h.update(block)
    return h.hexdigest()


def reuse(url, name, src_dir, out):
    """Link a file from src_dir, or None if it has neither the file nor, for a
    zip, its unzipped text."""
    candidates = [name]
    if name.endswith(".zip"):
        candidates.append(name[: -len(".zip")] + ".txt")
    for cand in candidates:
        src = (src_dir / cand).resolve()
        if not src.is_file():
            continue
        dest = out / cand
        if dest.is_symlink() or dest.exists():
            dest.unlink()
        dest.symlink_to(src)
        st = src.stat()
        entry = {
            "url": url,
            "file": cand,
            # A reused file was retrieved when it was written; its mtime is the
            # best record of that there is.
            "retrieved_at": utc(st.st_mtime),
            "sha256": sha256_of(src),
            "bytes": st.st_size,
            "upstream_version": None,
        }
        if cand != name:
            entry["note"] = f"unzipped {name}, reused from an earlier download"
        return entry
    return None


def download(url, name, out):
    dest = out / name
    part = out / (name + ".part")
    h = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(url, timeout=60) as res, open(part, "wb") as f:
        last_modified = res.headers.get("Last-Modified")
        while block := res.read(CHUNK):
            f.write(block)
            h.update(block)
            size += len(block)
    if dest.is_symlink() or dest.exists():
        dest.unlink()
    os.replace(part, dest)
    entry = {
        "url": url,
        "file": name,
        "retrieved_at": utc(datetime.datetime.now().timestamp()),
        "sha256": h.hexdigest(),
        "bytes": size,
        "upstream_version": None,
    }
    if last_modified:
        entry["last_modified"] = last_modified
    return entry


def version_of(entry):
    """The day a file was published, from its Last-Modified, else the day it
    was retrieved: `2026-12-04`."""
    modified = entry.get("last_modified")
    if modified:
        return email.utils.parsedate_to_datetime(modified).astimezone(datetime.timezone.utc).strftime("%Y-%m-%d")
    return entry["retrieved_at"][:10]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/geonames")
    parser.add_argument("--from", dest="src", help="a directory of files already downloaded")
    args = parser.parse_args()

    source = json.loads((HERE / "source.json").read_text())
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    src_dir = pathlib.Path(args.src) if args.src else None

    entries = []
    for url in source["fetch"]:
        name = url.rsplit("/", 1)[1]
        entry = reuse(url, name, src_dir, out) if src_dir else None
        how = "reused"
        if entry is None:
            print(f"downloading {url}", file=sys.stderr)
            entry = retry.retried(url, lambda: download(url, name, out))
            how = "downloaded"
        entries.append({"source": source["id"], **entry})
        print(f"{how} {entry['file']}: {entry['bytes']:,} bytes, sha256 {entry['sha256'][:12]}", file=sys.stderr)
    # The dump's version is allCountries.zip's day, which a published build
    # records (scripts/publish.py places): one entry's, as the other files
    # are dated otherwise.
    entries[0]["upstream_version"] = version_of(entries[0])

    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
