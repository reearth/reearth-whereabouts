#!/usr/bin/env python3
"""Download Japan Post's postal code table (utf_ken_all.zip) and its terms,
and unpack the table.

    python3 sources/jp-postal/fetch.py --out work/jp-postal

Every file is recorded in <out>/fetch.lock.json with its hash, size, when it
was retrieved and the publisher's Last-Modified, which pipeline/jp.py passes
to `mokuji build` as the index's source (SPEC.md §6) and which is the
table's date (`upstream_version`).
"""

import argparse
import datetime
import email.utils
import hashlib
import json
import pathlib
import sys
import urllib.request
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

TABLE = "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip"
TERMS = "https://www.post.japanpost.jp/zipcode/dl/readme.html"


def iso(t):
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "reearth-whereabouts fetch"})

    def get():
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.read(), r.headers.get("Last-Modified")
    data, modified = retry.retried(url, get)
    dest.write_bytes(data)
    entry = {"source": "jp-postal", "url": url, "file": dest.name, "retrieved_at": iso(datetime.datetime.now(datetime.timezone.utc)),
             "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "upstream_version": None}
    if modified:
        entry["last_modified"] = iso(email.utils.parsedate_to_datetime(modified))
    return entry


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default="work/jp-postal")
    out = pathlib.Path(p.parse_args().out)
    out.mkdir(parents=True, exist_ok=True)
    table = download(TABLE, out / "utf_ken_all.zip")
    table["upstream_version"] = (table.get("last_modified") or "")[:10] or None
    with zipfile.ZipFile(out / "utf_ken_all.zip") as z:
        z.extract("utf_ken_all.csv", out)
    entries = [table, download(TERMS, out / "readme.html")]
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")
    print(f"utf_ken_all.zip of {table['upstream_version']}: {table['bytes']:,} bytes")


if __name__ == "__main__":
    main()
