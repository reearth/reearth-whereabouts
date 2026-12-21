#!/usr/bin/env python3
"""Ask Wikidata for the Japanese names of GeoNames' features in Japan: every
item in Japan (P17 Q17) with a GeoNames ID (P1566), its Japanese label and
aliases and how many Wikipedia articles it has (sitelinks), in one query to
the query service.

    python3 sources/wikidata-geonames/fetch.py --out work/wikidata-geonames

GeoNames has many of Japan's best-known features with romanized names alone
(Biwa-ko, Tone-gawa, Yariga-take): its older records came from a gazetteer
in Latin script. Wikidata names them (琵琶湖, 利根川, 槍ヶ岳) and links them
to GeoNames by id, so the POI pipeline adds those names to GeoNames' records
(indexes/jp-pois.json "names"). About 15,500 items, a minute.

The answer is saved as the service gave it (labels.tsv) and recorded in
<out>/fetch.lock.json with its hash, size and when it was retrieved; the
query service has no version, so `upstream_version` is the day it was asked.
"""

import argparse
import datetime
import hashlib
import json
import pathlib
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "pipeline"))
import retry  # noqa: E402  (a 5xx or a refused connection is tried again)

ENDPOINT = "https://query.wikidata.org/sparql"
# The query service asks automated clients for a User-Agent that says what
# they are and where to find them; the repository's, not a person's.
USER_AGENT = "reearth-whereabouts-build/1.0 (https://github.com/reearth/reearth-whereabouts)"
QUERY = """SELECT ?item ?gn ?label ?links (GROUP_CONCAT(DISTINCT ?alias; separator="|") AS ?aliases) WHERE {
  ?item wdt:P17 wd:Q17; wdt:P1566 ?gn; wikibase:sitelinks ?links.
  ?item rdfs:label ?label FILTER(lang(?label) = "ja")
  OPTIONAL { ?item skos:altLabel ?alias FILTER(lang(?alias) = "ja") }
} GROUP BY ?item ?gn ?label ?links"""
# Far fewer would mean the query or the service changed, not Wikidata.
MIN_ROWS = 10000


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    url = ENDPOINT + "?" + urllib.parse.urlencode({"query": QUERY})
    request = urllib.request.Request(url, headers={"Accept": "text/tab-separated-values", "User-Agent": USER_AGENT})
    retrieved = datetime.datetime.now(datetime.timezone.utc)

    def ask():
        with urllib.request.urlopen(request, timeout=300) as res:
            return res.read()
    # The query service answers 500 when the query runs past its own minute
    # (2026-12-21), which depends on its load: asked again, it has answered.
    body = retry.retried(ENDPOINT, ask)
    rows = body.count(b"\n") - 1
    if rows < MIN_ROWS:
        sys.exit(f"wikidata-geonames: {rows} rows, fewer than {MIN_ROWS}")
    dest = out / "labels.tsv"
    dest.write_bytes(body)
    lock = [{
        "source": "wikidata-geonames",
        "url": ENDPOINT,
        "query": QUERY,
        "file": dest.name,
        "retrieved_at": retrieved.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": hashlib.sha256(body).hexdigest(),
        "bytes": len(body),
        "upstream_version": retrieved.strftime("%Y-%m-%d"),
    }]
    (out / "fetch.lock.json").write_text(json.dumps(lock, indent=1, ensure_ascii=False) + "\n")
    print(f"wikidata-geonames: {rows} items", file=sys.stderr)


if __name__ == "__main__":
    main()
