#!/usr/bin/env python3
"""Download the 2020 census's small-area boundaries (国勢調査 小地域, e-Stat),
every prefecture's, and convert them to GeoJSON in WGS84.

    python3 sources/jp-estat-boundaries/fetch.py --out work/jp-estat-boundaries

As mokuji's demo/reverse/fetch-boundaries.sh does: each prefecture's
shapefile archive from e-Stat's boundary download (survey A002005212020,
世界測地系緯度経度, Shapefile), unpacked, and reprojected with ogr2ogr (GDAL)
from JGD2000 to EPSG:4326, six decimals, as `geojson/prefNN.geojson`. e-Stat
sends no Last-Modified, so the date recorded as the publisher's is that of
the newest file in the archive (2022-06-23 for every prefecture). The terms
(e-Stat's, and its GIS functions', which defer to them) are kept as well.
Every file is in <out>/fetch.lock.json.
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import relay  # noqa: E402  (JP_RELAY: from outside Japan)
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

URL = ("https://www.e-stat.go.jp/gis/statmap-search/data?dlserveyId=A002005212020&code={code}"
       "&coordSys=1&format=shape&downloadType=5")
TERMS = ["https://www.e-stat.go.jp/terms-of-use", "https://www.e-stat.go.jp/gis-terms"]


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def download(url, dest):
    req = relay.request(url)

    def get():
        with urllib.request.urlopen(req, timeout=300) as r:
            return r.read()
    data = retry.retried(url, get)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    return {"source": "jp-estat-boundaries", "url": url, "file": dest.name, "retrieved_at": now(),
            "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "upstream_version": None}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default="work/jp-estat-boundaries")
    out = pathlib.Path(p.parse_args().out)
    if not shutil.which("ogr2ogr"):
        raise SystemExit("needs ogr2ogr (GDAL) to reproject the shapefiles")
    entries = []
    for i in range(1, 48):
        code = f"{i:02d}"
        e = download(URL.format(code=code), out / f"pref{code}.zip")
        with zipfile.ZipFile(out / f"pref{code}.zip") as z:
            newest = max(datetime.datetime(*info.date_time) for info in z.infolist())
            folder = out / f"pref{code}"
            shutil.rmtree(folder, ignore_errors=True)
            z.extractall(folder)
        e["last_modified"] = newest.strftime("%Y-%m-%dT00:00:00Z")
        e["modified_from"] = "the newest file in the archive"
        e["upstream_version"] = "2020"
        shp = sorted(folder.glob("*.shp"))[0]
        geojson = out / "geojson" / f"pref{code}.geojson"
        geojson.parent.mkdir(parents=True, exist_ok=True)
        geojson.unlink(missing_ok=True)
        subprocess.run(["ogr2ogr", "-f", "GeoJSON", "-t_srs", "EPSG:4326", "-lco", "COORDINATE_PRECISION=6",
                        str(geojson), str(shp)], check=True)
        entries.append(e)
        print(f"pref{code}: {e['bytes']:,} bytes", flush=True)
        time.sleep(0.5)
    for url in TERMS:
        entries.append(download(url, out / (url.rsplit("/", 1)[1] + ".html")))
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
