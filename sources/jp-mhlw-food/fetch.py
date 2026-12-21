#!/usr/bin/env python3
"""Download 厚生労働省's 食品衛生申請等システム open data, every municipality's
CSV of food business permits, into a working directory.

    python3 sources/jp-mhlw-food/fetch.py --out work/jp-mhlw-food

The list page (食品等営業許可・届出一覧, IO_S011001.do) names a file per
prefecture, 保健所設置市 and 特別区 (157 in October 2026), each downloaded
by its page's script from `opendatadownload.jsp?param=<code>_food_business_all.csv`
within the session the list page opens; this does the same, with one
cookie jar. The terms of use, the FAQ and the list page itself are kept
too, so that a build records the terms as they read when it ran, and the
list page says the data's date (「2026年10月末現在」), recorded as
`upstream_version`.

Every file is recorded in <out>/fetch.lock.json with its hash, size and when
it was retrieved. The CSVs hold names and addresses of sole proprietors
(法人名, 法人住所) that are never published; they stay in the working
directory.
"""

import argparse
import datetime
import hashlib
import http.cookiejar
import json
import os
import pathlib
import re
import sys
import time
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

BASE = "https://i2fas.mhlw.go.jp/faspub/"
LIST = BASE + "IO_S011001.do"
CSV = BASE + "page/opendatadownload.jsp?param={code}_food_business_all.csv"
PAGES = ["https://i2fas.mhlw.go.jp/termsofuse.htm", "https://i2fas.mhlw.go.jp/faq.htm",
         # Municipalities' names, to find the one an address is in (normalize).
         "https://nlftp.mlit.go.jp/ksj/gml/codelist/AdminiBoundary_CD.xlsx"]
CHUNK = 1 << 20


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download(opener, url, dest, version=None):
    part = dest.with_name(dest.name + ".part")

    # The opener keeps the list page's cookies, so a further try is of the
    # same session.
    def get():
        h = hashlib.sha256()
        size = 0
        with opener.open(url, timeout=120) as res, open(part, "wb") as f:
            while block := res.read(CHUNK):
                f.write(block)
                h.update(block)
                size += len(block)
        return h, size
    h, size = retry.retried(url, get)
    os.replace(part, dest)
    return {"source": "jp-mhlw-food", "url": url, "file": dest.name, "retrieved_at": now(),
            "sha256": h.hexdigest(), "bytes": size, "upstream_version": version}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/jp-mhlw-food")
    args = parser.parse_args()
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    opener.addheaders = [("User-Agent", "reearth-whereabouts fetch")]

    entries = [download(opener, LIST, out / "list.html")]
    page = (out / "list.html").read_text(encoding="utf-8", errors="replace")
    codes = list(dict.fromkeys(re.findall(r'name="actionlink_a_n(\d{5})"', page)))
    if not codes:
        sys.exit("no files on the list page; has it changed?")
    m = re.search(r"(\d{4})年(\d{1,2})月末現在", page)
    version = f"{m.group(1)}-{int(m.group(2)):02d}" if m else None
    if version is None:
        sys.exit("the list page says no date (年月末現在); has it changed?")
    entries[0]["upstream_version"] = version
    for url in PAGES:
        entries.append(download(opener, url, out / url.rsplit("/", 1)[1]))
    for i, code in enumerate(codes, 1):
        e = download(opener, CSV.format(code=code), out / f"{code}_food_business_all.csv", version)
        entries.append(e)
        print(f"{i}/{len(codes)} {e['file']}: {e['bytes']:,} bytes", file=sys.stderr)
        time.sleep(0.5)
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
