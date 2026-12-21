#!/usr/bin/env python3
"""Download the files source.json lists into a working directory.

    python3 sources/jp-ksj-facilities/fetch.py --out work/jp-ksj-facilities

The zips are the data, and the code list of 行政区域コード names the
municipalities their codes are; the pages are where their licenses are
stated (each dataset page's 使用許諾条件 and the site's 利用規約), kept so that
a build records the terms as they read when it ran.

Every file is recorded in <out>/fetch.lock.json with its hash, size and when it
was retrieved. The pipeline copies those entries into the build's
sources.lock.json.
"""

import argparse
import datetime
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
    os.replace(part, dest)
    entry = {
        "url": url,
        "file": name,
        "retrieved_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": h.hexdigest(),
        "bytes": size,
        # The edition is in the file name: P29-23 is 2023年度's schools,
        # P05-22 2022's offices and halls.
        "upstream_version": name.split("_")[0] if name.endswith(".zip") else None,
    }
    if last_modified:
        entry["last_modified"] = last_modified
    return entry


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/jp-ksj-facilities")
    args = parser.parse_args()

    source = json.loads((HERE / "source.json").read_text())
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    entries = []
    for url in source["fetch"]:
        name = url.rsplit("/", 1)[1]
        print(f"downloading {url}", file=sys.stderr)
        entry = retry.retried(url, lambda: download(url, name, out))
        entries.append({"source": source["id"], **entry})
        print(f"downloaded {entry['file']}: {entry['bytes']:,} bytes, sha256 {entry['sha256'][:12]}", file=sys.stderr)

    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
