#!/bin/sh
# Rebuilds the test fixtures: two tiny shards cut from the GeoNames shards the
# mokuji repository builds (demo/web/README.md, "Shards"), 120 places each, and a
# manifest that gives each a region. MOKUJI is the mokuji CLI.
set -eu
cd "$(dirname "$0")"
MOKUJI=${MOKUJI:-mokuji}
for s in east west; do
  "$MOKUJI" build $s.tsv $s.mokuji --tokenizer name-list --no-doc-lengths \
    --docs-per-payload-block 16 --completions 16,0,20 \
    --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
done
"$MOKUJI" manifest new manifest.json east.mokuji west.mokuji
"$MOKUJI" manifest region manifest.json east.mokuji JP
"$MOKUJI" manifest region manifest.json west.mokuji AD,AL,AT,AX,BA,BE,BG,BY,CH,CY,CZ,DE,DK,EE,ES,FI,FO,FR,GB,GG,GI,GR,HR,HU,IE,IM,IS,IT,JE,XK,LI,LT,LU,LV,MC,MD,ME,MK,MT,NL,NO,PL,PT,RO,RS,RU,SE,SI,SJ,SK,SM,UA,VA,CS
