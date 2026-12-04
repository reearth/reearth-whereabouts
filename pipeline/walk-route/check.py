#!/usr/bin/env python3
"""Checks the walks cli.ts finds (packages/whereabouts' search, the
prototype's route.js ported) against kenro's Dijkstra (pgRouting's, in
SQLite) over the same edges, and checks each path is made of edges that exist.

    node pipeline/walk-route/cli.ts work/walk-route/walk.mokuji --delay=0 --json > work/walk-route/walks.json
    work/venv/bin/python -I pipeline/walk-route/check.py work/walk-route work/walk-route/walks.json <libkenro_ext>

kenro's loadable extension is built from github.com/reearth/kenro with
`cargo build -p kenro-ext --release`. Costs are compared as route.js counts
them: metres, steps half as much again, and for a wheelchair the edges not for
wheelchairs closed (a negative cost, pgRouting's convention). kenro is given
the edges with an end within MARGIN_KM of the box around each walk's two ends
(for all of Japan the whole graph would not fit in SQLite's memory); a walk
that leaves it would show as a mismatch. So does a walk route.js finds no
route for, if kenro finds one there; but kenro finding none there does not
prove there is none further out. Exits 1 if any line is wrong, if any
walk differs by more than TOLERANCE metres, if kenro finds a walk route.js did
not or the other way round, or if a path uses an edge that does not exist.

Where the directory has prepare.py's pieces.u32, points.i32 and names.txt,
it also checks each walk's line: that it starts and ends at the path's first
and last vertices and passes through every vertex between, that the points
between two vertices are those of an edge joining them (in the way's order or
the reverse, at 1e-6° as build.ts rounds them), that each step's name and ref
are that edge's way's, and that the line is within LINE_TOLERANCE of the
summed lengths of the edges (which prepare.py rounds up, a decimetre at most
an edge).
"""

import json
import math
import os
import sqlite3
import sys
import time

STEPS, NO_WHEELCHAIR = 1, 2
TOLERANCE = 0.01  # metres: both read the same decimetres
MARGIN_KM = 5
LINE_TOLERANCE = 0.5  # metres, besides a decimetre an edge


def metres(p, q):
    (x1, y1), (x2, y2) = p, q
    p1, p2 = math.radians(y1), math.radians(y2)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(x2 - x1) / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(h))


def micro(v):
    """A point in 1e-7° as build.ts writes it, in 1e-6° (Math.round: halves up)."""
    return (v + 5) // 10


class Lines:
    """The points between each edge's ends and its way's name and ref, from prepare.py's files."""

    def __init__(self, directory):
        import numpy as np
        self.pieces = np.fromfile(f"{directory}/pieces.u32", dtype="<u4").reshape(-1, 3)
        self.start = np.concatenate(([0], np.cumsum(self.pieces[:, 0], dtype=np.int64)))
        path = f"{directory}/points.i32"
        self.points = np.memmap(path, dtype="<i4", mode="r") if os.path.getsize(path) else np.zeros(0, dtype="<i4")
        with open(f"{directory}/names.txt", encoding="utf-8") as f:
            self.names = f.read().split("\n")

    def between(self, row):
        """The points between edge `row`'s ends, from its a to its b, in 1e-6° integers."""
        xy = self.points[2 * self.start[row]:2 * self.start[row + 1]].tolist()
        return [(micro(xy[k]), micro(xy[k + 1])) for k in range(0, len(xy), 2)]

    def name(self, row):
        return [self.names[i] or None for i in self.pieces[row, 1:].tolist()]


def check_line(w, path, point, rows, lines):
    """What is wrong with a walk's line, or None."""
    line, edges = w.get("line"), w.get("edges")
    if not line or edges is None:
        return "no line"
    if len(edges) != len(path) - 1:
        return f"{len(edges)} steps for {len(path) - 1} edges"
    pt = [(round(x * 1e6), round(y * 1e6)) for x, y in line]
    # As build.ts rounds them (Math.round, halves up).
    vertex = [(math.floor(point[v][0] * 1e6 + 0.5), math.floor(point[v][1] * 1e6 + 0.5)) for v in path]
    if pt[0] != vertex[0] or pt[-1] != vertex[-1]:
        return "the line does not start and end at the walk's ends"
    ats = [e["at"] for e in edges] + [len(pt) - 1]
    for i, (u, v) in enumerate(zip(path, path[1:])):
        lo, hi = ats[i], ats[i + 1]
        if pt[lo] != vertex[i] or pt[hi] != vertex[i + 1]:
            return f"step {i}: the line is not at its vertices"
        inner = pt[lo + 1:hi]
        # The edges joining them of the step's decimetres and flags.
        same = lambda row: rows[row] == (round(edges[i]["metres"] * 10), edges[i]["flags"])
        ways = [(row, lines.between(row)) for row in rows.get((u, v), []) if same(row)]
        ways += [(row, lines.between(row)[::-1]) for row in rows.get((v, u), []) if same(row)]
        match = [row for row, between in ways if between == inner]
        if not match:
            return f"step {i}: its {len(inner)} points between {u} and {v} are no edge's"
        if [edges[i]["name"], edges[i]["ref"]] not in [lines.name(row) for row in match]:
            return f"step {i}: named {edges[i]['name']!r} {edges[i]['ref']!r}, not as its edge"
    return None


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    directory, walks_path, ext = sys.argv[1:]
    walks = [w for w in json.load(open(walks_path)) if w["prefetch"] == "none" or w["wheelchair"]]
    lines = Lines(directory) if os.path.exists(f"{directory}/pieces.u32") else None
    wanted = {k for w in walks for k in (w.get("ends") or []) + (w.get("keys") or [])}
    vertex = {}
    with open(f"{directory}/keys.tsv") as f:
        for line in f:
            v, k = line.split()
            if int(k) in wanted:
                vertex[int(k)] = int(v)
    ends = {vertex[k] for w in walks for k in (w.get("ends") or []) + ((w.get("keys") or []) if lines else [])}
    point = {}
    with open(f"{directory}/nodes.tsv") as f:
        for line in f:
            i, x, y = line.split("\t")
            if int(i) in ends:
                point[int(i)] = (float(x), float(y))
    boxes = []
    for w in walks:
        if w.get("ends"):
            (x1, y1), (x2, y2) = (point[vertex[k]] for k in w["ends"])
            dy = MARGIN_KM / 111.0
            dx = dy / math.cos(math.radians(max(abs(y1), abs(y2))))
            boxes.append((min(x1, x2) - dx, min(y1, y2) - dy, max(x1, x2) + dx, max(y1, y2) + dy))
    near = bytearray()
    with open(f"{directory}/nodes.tsv") as f:
        for line in f:
            _, x, y = line.split("\t")
            x, y = float(x), float(y)
            near.append(any(b[0] <= x <= b[2] and b[1] <= y <= b[3] for b in boxes))

    con = sqlite3.connect(":memory:")
    con.enable_load_extension(True)
    con.load_extension(ext)
    con.execute("CREATE TABLE edges (id INTEGER, source INTEGER, target INTEGER, cost REAL, chair REAL)")
    rows = []
    edge = {}
    row_of = {}  # (a, b) → the rows of edges.tsv from a to b
    with open(f"{directory}/edges.tsv") as f:
        for i, line in enumerate(f):
            a, b, m, flags = line.split("\t")
            a, b = int(a), int(b)
            if not (near[a] or near[b]):
                continue
            flags = int(flags)
            m = round(float(m) * 10) / 10
            cost = m * 1.5 if flags & STEPS else m
            rows.append((i + 1, a, b, cost, -1.0 if flags & NO_WHEELCHAIR else cost))
            for k in ((a, b), (b, a)):
                edge.setdefault(k, set()).add(m)
            row_of.setdefault((a, b), []).append(i)
            row_of[i] = (round(m * 10), flags)
    con.executemany("INSERT INTO edges VALUES (?, ?, ?, ?, ?)", rows)
    print(f"{len(rows)} edges near the walks", file=sys.stderr)
    failures = 0
    for w in walks:
        label = f"{w['name']}{' (wheelchair)' if w['wheelchair'] else ''}"
        column = "chair" if w["wheelchair"] else "cost"
        if not w.get("keys"):
            if not w.get("ends"):
                print(f"{label}: route.js found none ({w.get('reason') or 'no point to start or end at'})")
                continue
            a, b = (vertex[k] for k in w["ends"])
            (cost,) = con.execute(
                f"SELECT kenro_dijkstra_cost(source, target, {column}, ?, ?, {column}) FROM edges", (a, b)
            ).fetchone()
            gave_up = (w.get("reason") or "").startswith(("gave up", "too far"))
            bad = cost is not None and not gave_up
            failures += bad
            print(f"{label}: route.js found none ({w.get('reason')}), kenro {cost}{'  MISMATCH' if bad else ''}")
            continue
        path = [vertex[k] for k in w["keys"]]
        a, b = path[0], path[-1]
        # The path: every step an edge, the lengths summing to what route.js said.
        length = 0.0
        for u, v in zip(path, path[1:]):
            if (u, v) not in edge:
                print(f"{label}: {u} → {v} is not an edge")
                failures += 1
                break
            length += min(edge[(u, v)])
        t = time.perf_counter()
        (cost,) = con.execute(
            f"SELECT kenro_dijkstra_cost(source, target, {column}, ?, ?, {column}) FROM edges", (a, b)
        ).fetchone()
        ms = (time.perf_counter() - t) * 1000
        if a == b:
            cost = 0.0  # kenro answers NULL for a walk from a vertex to itself
        if cost is None:
            print(f"{label}: route.js found {w['costExact']:.1f}, kenro none")
            failures += 1
            continue
        diff = w["costExact"] - cost
        ok = abs(diff) <= TOLERANCE and abs(length - w["metres"]) <= 1
        line = ""
        if lines:
            wrong = check_line(w, path, point, row_of, lines)
            along = sum(metres(p, q) for p, q in zip(w["line"], w["line"][1:])) if not wrong else 0
            if not wrong and not (length - 0.1 * (len(path) - 1) - LINE_TOLERANCE <= along <= length + LINE_TOLERANCE):
                wrong = f"the line is {along:.1f} m, the edges {length:.1f} m"
            ok = ok and not wrong
            line = f"; line {len(w['line'])} points, {along:.1f} m against {length:.1f} m" if not wrong else f"; line: {wrong}"
        failures += not ok
        print(f"{label}: route.js {w['costExact']:.1f}, kenro {cost:.1f}, {diff:+.2f} ({ms:.0f} ms in kenro){line}{'' if ok else '  MISMATCH'}")
    print(f"{len(walks)} walks, {failures} failures")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
