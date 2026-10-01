#!/bin/sh
# Rebuilds the test fixtures: two tiny shards cut from the GeoNames shards the
# mokuji repository builds (demo/web/README.md, "Shards"), 120 places each, and a
# manifest that gives each a region. MOKUJI is the mokuji CLI.
#
# east.tsv has the payload pipeline/build.py writes, with the record id as a
# sixth column; west.tsv has v0's five. The Worker reads both. In east.tsv,
# Tokyo Tower is two documents, as v2 builds write a place: "Tokyo Tower" at
# its rank, and its other names at a quarter of it, last; every line has v2's
# labels column, from the records (docs/datasets.md, "Labels"). iata.tsv is a
# code file as pipeline/build.py wrote it for v1 (codes-iata, no labels), listed under the
# manifest's places_codes rather than as a segment.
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
"$MOKUJI" build iata.tsv iata.mokuji --tokenizer name-list --no-doc-lengths \
  --docs-per-payload-block 16 \
  --license CC-BY-4.0 --attribution "GeoNames (geonames.org), CC BY 4.0"
python3 - <<'PY'
import hashlib, json, os
m = json.load(open("manifest.json"))
data = open("iata.mokuji", "rb").read()
m["places_codes"] = {"iata": {"path": "iata.mokuji", "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(), "length": len(data)}}
open("manifest.json", "w").write(json.dumps(m, indent=2) + "\n")
PY
