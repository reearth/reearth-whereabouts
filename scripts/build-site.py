#!/usr/bin/env python3
"""Write the site into dist-site/, which wrangler serves as static assets
(wrangler.jsonc "assets"): the page at / in English and at /ja/ in Japanese,
with its stylesheet, script, icon and the shared navigation bar, the
downloader (scripts/download.sh) at /download.sh, and the API's OpenAPI
definition (docs/openapi.json) at /openapi.json, which a page elsewhere may
fetch (_headers).

    python3 scripts/build-site.py

Both languages are in site/index.html already, and the stylesheet shows the
one the address names; what differs is what a crawler reads without running
the page: the html element's lang, the title, the description and the link
preview, replaced here for /ja/ as Mokuji's site/build.py does.
"""

import pathlib
import shutil
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
OUT = ROOT / "dist-site"
SKIP = {"DESIGN.md"}

TITLE_EN = "Re:Earth Whereabouts — open search for places and addresses"
TITLE_JA = "Re:Earth Whereabouts — 場所と住所を、オープンに検索"
DESC_EN = ("Place names, Japan's addresses, postal codes, points of interest and routes, from open data: "
           "a free API, or files you download and use offline.")
DESC_JA = "世界の地名と、日本の住所・郵便番号・施設・経路を、オープンデータから。無料の API でも、ダウンロードしてオフラインでも使えます。"

# Each must be found in index.html as many times as said, so that a change to
# the page that misses this fails the build rather than publishing English
# under /ja/.
JA = [
    ('<html lang="en" data-lang="en">', '<html lang="ja" data-lang="ja">', 1),
    (f"<title>{TITLE_EN}</title>", f"<title>{TITLE_JA}</title>", 1),
    (f'content="{TITLE_EN}"', f'content="{TITLE_JA}"', 1),
    (f'content="{DESC_EN}"', f'content="{DESC_JA}"', 2),
    ('<link rel="canonical" href="https://whereabouts.reearth.land/" />', '<link rel="canonical" href="https://whereabouts.reearth.land/ja/" />', 1),
    ('<meta property="og:url" content="https://whereabouts.reearth.land/" />', '<meta property="og:url" content="https://whereabouts.reearth.land/ja/" />', 1),
    ('<meta property="og:locale" content="en_US" />', '<meta property="og:locale" content="ja_JP" />', 1),
    ('<meta property="og:image" content="https://whereabouts.reearth.land/og-en.png" />', '<meta property="og:image" content="https://whereabouts.reearth.land/og-ja.png" />', 1),
]


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir()
    for f in SITE.iterdir():
        if f.name not in SKIP and f.is_file():
            shutil.copy2(f, OUT / f.name)
    shutil.copy2(ROOT / "scripts" / "download.sh", OUT / "download.sh")
    shutil.copy2(ROOT / "docs" / "openapi.json", OUT / "openapi.json")
    # Read by the static assets, not served: an API viewer on another origin
    # reads the definition by its URL.
    (OUT / "_headers").write_text("/openapi.json\n  Access-Control-Allow-Origin: *\n")
    page = (SITE / "index.html").read_text()
    ja = page
    for old, new, count in JA:
        found = ja.count(" ".join(old.split())) if "\n" in old else ja.count(old)
        if found != count:
            sys.exit(f"build-site: {old[:60]!r} is in index.html {found} times, not {count}")
        ja = ja.replace(old, new)
    (OUT / "ja").mkdir()
    (OUT / "ja" / "index.html").write_text(ja)
    print(f"wrote {OUT.relative_to(ROOT)}/ ({len(list(OUT.rglob('*')))} files)")


if __name__ == "__main__":
    main()
