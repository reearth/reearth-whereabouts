#!/usr/bin/env python3
"""Whether a postal or address build answers as it should before it is
published (.github/workflows/update-jp.yml): a few queries of the files on
disk with the mokuji CLI the build used ($MOKUJI, or pipeline/mokuji.py's).

    python3 scripts/check-jp.py postal build/jp-postal
    python3 scripts/check-jp.py address build/jp-address
    python3 scripts/check-jp.py reverse build/jp-reverse

Each check is a query and a string its first answers must contain.
"""

import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
import mokuji  # noqa: E402

CHECKS = {
    "postal": [
        ("postal.mokuji", ["prefix", "1000005"], "1000005|東京都千代田区丸の内"),
        ("postal.mokuji", ["prefix", "北海道札幌市中央区大通西"], "0600042|北海道札幌市中央区大通西"),
        ("postal.mokuji", ["prefix", "9071801"], "沖縄県八重山郡与那国町"),
    ],
    "address": [
        ("town.mokuji", ["prefix", "東京都千代田区丸の内"], "東京都千代田区丸の内1丁目\t139.767"),
        ("town.mokuji", ["prefix", "埼玉県和光市"], "埼玉県和光市"),
        # A town with its census area, and a municipality with its code.
        ("town.mokuji", ["prefix", "東京都渋谷区宇田川町"], "|t|13113|131130180|"),
        ("town.mokuji", ["prefix", "東京都渋谷区"], "|m|13113||"),
        # The registry's key, last in the payload: a municipality's lg_code.
        ("town.mokuji", ["prefix", "東京都渋谷区"], "|131130,"),
        ("fuzzy.mokuji", ["search", "千代田区丸の内", "--any", "--boost", "municipality"], "東京都千代田区丸の内"),
        ("fuzzy.mokuji", ["search", "和光市", "--any", "--boost", "municipality"], "埼玉県和光市|"),
    ],
    # A geohash cell's candidates: Tokyo Tower's (xn76ggr) and Tokyo
    # Station's (xn76urx) 町丁目 are among them. An area by its KEY_CODE and
    # by its address; Hamamatsu's wards as they are since 2024; a
    # municipality and a prefecture by name and code.
    "reverse": [
        ("chome.mokuji", ["prefix", "xn76ggr"], "芝公園"),
        ("chome.mokuji", ["prefix", "xn76urx"], "丸の内"),
        ("chome.mokuji", ["prefix", "131130180"], "宇田川町"),
        ("chome.mokuji", ["prefix", "静岡県浜松市中央区元城町"], "浜松市中央区\x1f元城町"),
        ("municipality.mokuji", ["prefix", "東京都渋谷区"], "13113"),
        ("municipality.mokuji", ["prefix", "22140"], "浜松市天竜区"),
        ("municipality.mokuji", ["prefix", "13"], "prefecture"),
    ],
}


def main():
    what, folder = sys.argv[1], pathlib.Path(sys.argv[2])
    binary, _ = mokuji.ensure(ROOT / "work")
    failed = 0
    for file, query, want in CHECKS[what]:
        out = subprocess.run([binary, query[0], folder / file, *query[1:], "-n", "5"],
                             capture_output=True, text=True, check=True).stdout
        ok = want in out
        failed += not ok
        first = out.strip().splitlines()[0] if out.strip() else ""
        print(f"{'ok  ' if ok else 'FAIL'} {file} {' '.join(query)}: {first[:120]}")
    print(f"{failed} failed" if failed else f"all {len(CHECKS[what])} as expected")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
