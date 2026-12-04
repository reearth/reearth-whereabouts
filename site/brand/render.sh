#!/bin/sh
# Render site/brand/og.html to the link previews (site/og-en.png,
# site/og-ja.png, 1200 × 630) and to the GitHub repository's social preview
# (site/brand/github-social.png, 1280 × 640, uploaded by hand in the
# repository's settings). Needs Google Chrome.
set -eu
cd "$(dirname "$0")"
chrome=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
shot() { # <query> <width> <height> <out>
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size="$2,$3" --virtual-time-budget=10000 --screenshot="$4" "file://$PWD/og.html$1" 2>/dev/null
}
shot "" 1200 630 ../og-en.png
shot "?lang=ja" 1200 630 ../og-ja.png
shot "" 1280 640 github-social.png
