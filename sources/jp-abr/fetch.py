#!/usr/bin/env python3
"""Download the Address Base Registry's town-level tables and its terms, and
unpack them.

    python3 sources/jp-abr/fetch.py --out work/jp-abr

The tables (as mokuji's demo/addresses/fetch-abr.sh fetches them):

    mt_town_fullset_all.csv.zip         the address text, nationwide
    pos/mt_town_pos_pref01..47.csv.zip  towns' representative points, per prefecture
    mt_city_pos_all.csv.zip             municipalities' representative points

Every file is recorded in <out>/fetch.lock.json with its hash, size, when it
was retrieved and the registry's Last-Modified; the town master's is the
data's date (`upstream_version`).
"""

import argparse
import datetime
import email.utils
import hashlib
import json
import pathlib
import sys
import time
import urllib.error
import urllib.request
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import relay  # noqa: E402  (JP_RELAY: from outside Japan)
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

BASE = "https://data.address-br.digital.go.jp"
TERMS = "https://www.digital.go.jp/policies/base_registry_address_tos"


def iso(t):
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download(url, dest):
    req = relay.request(url)

    def get():
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.read(), r.headers.get("Last-Modified")
    # A 403 (the registry's "blocked from your country") is not tried again;
    # a 5xx is, and either says whose it was once it is the last answer.
    try:
        data, modified = retry.retried(url, get)
    except urllib.error.HTTPError as e:
        raise relay.refused(url, e) from e
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    entry = {"source": "jp-abr", "url": url, "file": str(dest), "retrieved_at": iso(datetime.datetime.now(datetime.timezone.utc)),
             "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "upstream_version": None}
    if modified:
        entry["last_modified"] = iso(email.utils.parsedate_to_datetime(modified))
    if dest.suffix == ".zip":
        with zipfile.ZipFile(dest) as z:
            z.extractall(dest.parent)
    return entry


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default="work/jp-abr")
    out = pathlib.Path(p.parse_args().out)
    entries = [download(f"{BASE}/mt_town_fullset/mt_town_fullset_all.csv.zip", out / "mt_town_fullset_all.csv.zip")]
    entries[0]["upstream_version"] = (entries[0].get("last_modified") or "")[:10] or None
    for i in range(1, 48):
        entries.append(download(f"{BASE}/mt_town_pos/pref/mt_town_pos_pref{i:02d}.csv.zip", out / "pos" / f"mt_town_pos_pref{i:02d}.csv.zip"))
        time.sleep(0.2)
    entries.append(download(f"{BASE}/mt_city_pos/mt_city_pos_all.csv.zip", out / "mt_city_pos_all.csv.zip"))
    entries.append(download(TERMS, out / "terms.html"))
    for e in entries:
        e["file"] = str(pathlib.Path(e["file"]).relative_to(out))
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")
    print(f"town master of {entries[0]['upstream_version']}: {entries[0]['bytes']:,} bytes; {len(entries)} files")


if __name__ == "__main__":
    main()
