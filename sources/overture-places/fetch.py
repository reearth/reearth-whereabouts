#!/usr/bin/env python3
"""Extract one country's places from an Overture Maps release.

    work/venv/bin/python sources/overture-places/fetch.py --out work/overture-places
    work/venv/bin/python sources/overture-places/fetch.py --out work/overture-places --release 2026-09-23.1

Unlike the other scripts, this one needs DuckDB (`pip install duckdb` into a
virtualenv under work/, README.md): the release is GeoParquet, 16 files of
about 650 MB each on S3, and DuckDB reads only the row groups whose bounding
boxes meet the country's, over HTTPS, without credentials. Japan is about 2.9
million rows out of 81 million, read in under a minute.

Which files to read comes from the release's STAC catalog
(stac.overturemaps.org): every file of theme=places/type=place whose bbox meets
the country's. Rows are kept when their first address is in the country;
Overture gives every place in Japan's box a country, and the box also holds
Korea, Sakhalin and parts of China.

Writes <out>/places-<CC>.ndjson.gz, one Overture row per line with the
columns normalize reads (contact columns, websites, emails, phones and
socials, are left out), ordered by id, and <out>/fetch.lock.json with the
release, every parquet file read (URL, size, ETag), the row count and the
output's hash.
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import sys
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
STAC = "https://stac.overturemaps.org"
# (west, south, east, north), generous: the filter that counts is the
# address's country.
BOXES = {"JP": (122.5, 20.0, 154.5, 46.0)}


# The catalog's CDN answers Python's own User-Agent with 429 at times (the
# POI update of 2026-11-24, a few minutes after publish.py had read it):
# requests say what they are, and a 429 or 5xx is tried again after the wait
# the server asks for (Retry-After), or a growing one.
USER_AGENT = "reearth-whereabouts update (https://github.com/reearth/reearth-whereabouts)"
RETRIES = 5


def urlopen(url, method="GET"):
    req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT})
    for attempt in range(RETRIES):
        try:
            return urllib.request.urlopen(req, timeout=60)
        except urllib.error.HTTPError as e:
            if attempt == RETRIES - 1 or not (e.code == 429 or e.code >= 500):
                raise
            wait = e.headers.get("Retry-After", "")
            wait = int(wait) if wait.isdigit() else 15 * 2 ** attempt
            print(f"{url}: HTTP {e.code}, again in {wait} s", file=sys.stderr)
            time.sleep(min(wait, 300))


def get_json(url):
    with urlopen(url) as res:
        return json.load(res)


def head(url):
    with urlopen(url, method="HEAD") as res:
        return {"etag": res.headers.get("ETag", "").strip('"'), "last_modified": res.headers.get("Last-Modified")}


def meets(a, b):
    return a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]


def files_for(release, box):
    """[(https url, s3 url, bytes)] of the place files whose bbox meets box."""
    collection = get_json(f"{STAC}/{release}/places/place/collection.json")
    out = []
    for link in collection["links"]:
        if link.get("rel") != "item":
            continue
        item = get_json(link["href"])
        if not meets(item["bbox"], box):
            continue
        asset = item["assets"]["aws"]
        out.append((asset["href"], asset["alternate"]["s3"]["href"], asset.get("file:size")))
    return out


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(1 << 20):
            h.update(block)
    return h.hexdigest()


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="work/overture-places")
    parser.add_argument("--release", help="e.g. 2026-09-23.1; the latest by default")
    parser.add_argument("--country", default="JP", choices=sorted(BOXES))
    args = parser.parse_args()

    import duckdb  # noqa: PLC0415 - only this script needs it

    source = json.loads((HERE / "source.json").read_text())
    release = args.release or get_json(f"{STAC}/catalog.json")["latest"]
    box = BOXES[args.country]
    files = files_for(release, box)
    if not files:
        sys.exit(f"no place file of {release} meets {box}")
    print(f"release {release}: {len(files)} file(s) meet {args.country}", file=sys.stderr)

    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    dest = out / f"places-{args.country}.ndjson.gz"
    part = out / f"places-{args.country}.part.ndjson.gz"

    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; SET s3_region='us-west-2';")
    urls = ", ".join(f"'{s3}'" for _, s3, _ in files)
    w, s, e, n = box
    t0 = time.time()
    con.execute(f"""
        COPY (
            SELECT id, round(ST_X(geometry), 7) AS lon, round(ST_Y(geometry), 7) AS lat,
                   confidence, names, brand, addresses, operating_status, basic_category,
                   taxonomy, sources, version
            FROM read_parquet([{urls}])
            WHERE bbox.xmin >= {w} AND bbox.xmax <= {e} AND bbox.ymin >= {s} AND bbox.ymax <= {n}
              AND addresses[1].country = '{args.country}'
            ORDER BY id
        ) TO '{part}' (FORMAT json, COMPRESSION gzip)
    """)
    seconds = time.time() - t0
    rows = con.execute(f"SELECT count(*) FROM read_json('{part}', format='newline_delimited')").fetchone()[0]
    part.replace(dest)
    print(f"{rows:,} rows in {seconds:.0f} s", file=sys.stderr)

    retrieved = utc_now()
    entries = []
    for https, s3, size in files:
        meta = head(https)
        entries.append({
            "source": source["id"],
            "url": s3,
            "file": https.rsplit("/", 1)[1],
            "retrieved_at": retrieved,
            # Read in part, by range, so there is no hash of the whole file;
            # the ETag and size identify it within the release.
            "sha256": None,
            "bytes": size,
            "etag": meta["etag"],
            "last_modified": meta["last_modified"],
            "upstream_version": release,
            "note": f"row groups meeting {list(box)} read by DuckDB; rows whose first address is in {args.country} kept",
        })
    entries.append({
        "source": source["id"],
        "url": None,
        "file": dest.name,
        "retrieved_at": retrieved,
        "sha256": sha256_of(dest),
        "bytes": dest.stat().st_size,
        "upstream_version": release,
        "rows": rows,
        "note": f"the extract fetch.py wrote, {args.country} only, ordered by id",
    })
    (out / "fetch.lock.json").write_text(json.dumps(entries, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
