#!/usr/bin/env python3
"""Picks drives that would make a turn the data says not to make: from the
far end of the piece a car comes by to the far end of the piece it would
turn onto, both streets or main roads (level 1 or 2), at random.

    work/venv/bin/python -I pipeline/drive-route/turncases.py work/drive-route 20 > work/drive-route/turncases.json
    work/venv/bin/python -I pipeline/drive-route/turncases.py work/drive-route 20 --multi > work/drive-route/multicases.json

Writes [[name, [lon, lat], [lon, lat], vertex, from, to], ...] for cli.ts
--samples and check.py: the turn's vertex and its signed segments, as in
turns.tsv. With --multi, the turns are rules of more than one step, from
multiturns.tsv: the drive comes by the first segment to the first step's
vertex and leaves the last step's vertex by the last segment, and the vertex
and segments written are the first step's vertex, the first segment and the
last.
"""

import json
import random
import sys


def main():
    if len(sys.argv) not in (3, 4) or (len(sys.argv) == 4 and sys.argv[3] != "--multi"):
        sys.exit(__doc__)
    d, count = sys.argv[1], int(sys.argv[2])
    multi = len(sys.argv) == 4
    if multi:
        rules = {}
        for line in open(f"{d}/multiturns.tsv"):
            r, _k, v, a, b, _last = map(int, line.split())
            rules.setdefault(r, []).append((v, a, b))
        # (first vertex, from, to, last vertex, rule)
        turns = [(steps[0][0], steps[0][1], steps[-1][2], steps[-1][0], r) for r, steps in sorted(rules.items())]
    else:
        turns = [(v, a, b, v, None) for v, a, b in (tuple(map(int, line.split())) for line in open(f"{d}/turns.tsv"))]
    wanted = {abs(x) - 1 for _, a, b, _, _ in turns for x in (a, b)}
    pieces = {}  # segment → [(a, b, forward open, backward open, level)]
    for line in open(f"{d}/edges.tsv"):
        a, b, fwd, bwd, _m, level, seg = line.split("\t")[:7]
        seg = int(seg)
        if seg in wanted:
            pieces.setdefault(seg, []).append((int(a), int(b), int(fwd) >= 0, int(bwd) >= 0, int(level)))
    points = {}
    for line in open(f"{d}/nodes.tsv"):
        i, x, y = line.split("\t")
        points[int(i)] = (float(x), float(y))

    def arriving(v, signed):
        # The far end of the piece of the segment that arrives at v driven that way.
        for a, b, f, bw, level in pieces.get(abs(signed) - 1, []):
            if signed > 0 and b == v and f and level > 0:
                return a
            if signed < 0 and a == v and bw and level > 0:
                return b
        return None

    def leaving(v, signed):
        for a, b, f, bw, level in pieces.get(abs(signed) - 1, []):
            if signed > 0 and a == v and f and level > 0:
                return b
            if signed < 0 and b == v and bw and level > 0:
                return a
        return None

    random.seed(20261201)
    random.shuffle(turns)
    out = []
    for v, a, b, w, r in turns:
        s, t = arriving(v, a), leaving(w, b)
        if s is None or t is None or s == t:
            continue
        name = f"turn {len(out) + 1} rule {r} at vertex {v}" if multi else f"turn {len(out) + 1} at vertex {v}"
        out.append([name, points[s], points[t], v, a, b])
        if len(out) == count:
            break
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
