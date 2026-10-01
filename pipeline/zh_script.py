#!/usr/bin/env python3
"""Writes pipeline/zh_script.txt, the characters policy.zh_script tells
Simplified from Traditional Chinese by, from Unihan's variant data:

    curl -LO https://www.unicode.org/Public/16.0.0/ucd/Unihan.zip
    unzip Unihan.zip Unihan_Variants.txt
    python3 pipeline/zh_script.py Unihan_Variants.txt

`hans` is every character with a kTraditionalVariant other than itself,
`hant` every character with a kSimplifiedVariant other than itself; a
character in both lists is in neither, and one that is its own variant is
not evidence either way (后 is the simplified 後, and also "queen"). Basic
Multilingual Plane only, which is where place names are. The output is
committed, so a build needs neither the download nor this script.
"""

import collections
import pathlib
import sys

OUT = pathlib.Path(__file__).resolve().parent / "zh_script.txt"


def main(path):
    trad, simp = collections.defaultdict(set), collections.defaultdict(set)
    for line in open(path, encoding="utf-8"):
        if line.startswith("#") or not line.strip():
            continue
        cp, field, value = line.rstrip("\n").split("\t")
        c = chr(int(cp[2:], 16))
        variants = {chr(int(v.split("<")[0][2:], 16)) for v in value.split()}
        if field == "kTraditionalVariant":
            trad[c] |= variants
        elif field == "kSimplifiedVariant":
            simp[c] |= variants
    hans = {c for c, vs in trad.items() if c not in vs and ord(c) < 0x10000}
    hant = {c for c, vs in simp.items() if c not in vs and ord(c) < 0x10000}
    hans, hant = hans - hant, hant - hans
    with open(OUT, "w", encoding="utf-8") as f:
        f.write("# Written by pipeline/zh_script.py from Unihan_Variants.txt, Unicode 16.0\n")
        f.write("# (Unicode License v3, https://www.unicode.org/terms_of_use.html).\n")
        f.write("hans\t" + "".join(sorted(hans)) + "\n")
        f.write("hant\t" + "".join(sorted(hant)) + "\n")
    print(f"{len(hans)} simplified, {len(hant)} traditional", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1])
