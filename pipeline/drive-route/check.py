#!/usr/bin/env python3
"""Checks the drives cli.ts finds (packages/whereabouts' search, the
prototype's route.js ported) against kenro's Dijkstra (pgRouting's, in
SQLite) over the whole graph, which is exact where the levels are not,
and checks each path is made of edges that exist, one way streets included,
and makes no turn it may not.

    node pipeline/drive-route/cli.ts work/drive-route/drive.mokuji --delay=0 --json --no-flat > work/drive-route/drives.json
    work/venv/bin/python -I pipeline/drive-route/check.py work/drive-route work/drive-route/drives.json <libkenro_ext>

Costs are tenths of a second; a closed direction is a negative cost,
pgRouting's convention. kenro knows nothing of turns, so a drive ignoring
them should be as quick as kenro's, and a drive keeping to them no quicker.
A drive with `motorways` false is checked against kenro over the edges off
motorways, a toll road or 自動車専用道路 weighed as the package's
OFF_MOTORWAYS weighs it (AVOID, PENALISE and PENALTY below), and fails if it
drives a motorway.

Says how much slower each route.js drive is than kenro's, and exits 1 if a
path uses an edge that does not exist (or the wrong way along a one way
street), if a drive keeping to the turns makes one turns.tsv says not to,
makes every step of a rule in multiturns.tsv (staying on the segment between
steps), or turns round in the road (back to the vertex it came from, where it had
another way on), if route.js left out the segment of an edge at a vertex with
a turn not to make or a step of a longer rule, or of an edge of a segment
between a rule's steps, if a drive ignoring turns is slower than kenro's, or if
any is quicker. For turncases.py's drives (named "... at vertex N"), it says
whether the drive passed N, and for its drives of rules of more than one
step (named "... rule R at vertex N"), whether it made the rule's first step.

A drive with a `geometry` (its line along the roads) is checked against
Overture's own lines in segments.parquet: the line starts and ends at the
drive's ends; each step's points run from its one vertex to the other, and
those between are the points of its segment's line between the two, in
order, none left out but those within a metre of an end (which prepare.py
takes for the connector's); and the line is as long as the drive, within
1% (or 2 m).
"""

import json
import math
import sqlite3
import struct
import sys
import time

import duckdb


def line_of(wkb):
    order = "<" if wkb[0] == 1 else ">"
    (n,) = struct.unpack_from(order + "I", wkb, 5)
    xy = struct.unpack_from(order + f"{2 * n}d", wkb, 9)
    return [(math.floor(x * 1e6 + 0.5), math.floor(y * 1e6 + 0.5)) for x, y in zip(xy[0::2], xy[1::2])]


def metres(p, q):
    (x1, y1), (x2, y2) = p, q
    a, b = math.radians(y1), math.radians(y2)
    h = math.sin((b - a) / 2) ** 2 + math.cos(a) * math.cos(b) * math.sin(math.radians(x2 - x1) / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(min(1.0, h)))


def fits(inner, between, u, v):
    """Whether a step's points are the segment's between its ends, in order:
    all of them but those prepare.py gives to a connector (within a metre
    of it along the line; 1.5 m here, straight)."""
    near = lambda p, q: metres((p[0] / 1e6, p[1] / 1e6), (q[0] / 1e6, q[1] / 1e6)) <= 1.5
    k = 0
    for p in between:
        if k < len(inner) and inner[k] == p:
            k += 1
        elif not (near(p, u) or near(p, v)):
            return False
    return k == len(inner)


def check_line(label, d, vertex, point, pieces, lines):
    """The drive's line against its segments' lines: the number of faults found."""
    g = [(math.floor(x * 1e6 + 0.5), math.floor(y * 1e6 + 0.5)) for x, y in d["geometry"]]
    faults = []
    loose = 0  # steps with an end off its segment's points, checked only for a run of them
    states = [vertex[k] for k in d["keys"]]
    if g[0] != point[states[0][0]] or g[-1] != point[states[-1][0]]:
        faults.append("does not start and end at the drive's ends")
    if d.get("unmatched"):
        faults.append(f"{d['unmatched']} pieces were not found in the geometry documents")
    moves = sum(1 for (u, _), (v, _) in zip(states, states[1:]) if u != v)  # a change of level is no step
    if moves != len(d["steps"]):
        faults.append(f"{len(d['steps'])} steps for {moves} edges driven")
    spans = [st["line"] for st in d["steps"]]
    if spans and (spans[0][0] != 0 or spans[-1][1] != len(g) - 1 or any(a[1] != b[0] for a, b in zip(spans, spans[1:]))):
        faults.append("the steps do not cover the line end to end")
    for st in d["steps"]:
        (u, level), (v, _) = vertex[st["keys"][0]], vertex[st["keys"][1]]
        i, j = st["line"]
        run = g[i : j + 1]
        if run[0] != point[u] or run[-1] != point[v]:
            faults.append(f"step {u} → {v} does not run from the one to the other")
            continue
        inner = run[1:-1]
        ok = False
        strict = False
        for seg, dm in pieces.get((u, v, level), ()):
            if dm != st["dm"] and any(x[1] == st["dm"] for x in pieces[(u, v, level)]):
                continue
            line = lines[seg]
            for pts in (line, line[::-1]):
                # Where the ends are on the segment's line, the points between have to be all of its between them.
                at_u = [k for k, p in enumerate(pts) if p == point[u]]
                at_v = [k for k, p in enumerate(pts) if p == point[v]]
                if at_u and at_v and any(fits(inner, pts[a + 1 : b], point[u], point[v]) for a in at_u for b in at_v if a < b):
                    ok = strict = True
                elif not (at_u and at_v) and inner and any(pts[k : k + len(inner)] == inner for k in range(len(pts))):
                    ok = True  # an end off the line's points: the points between are a run of them
                elif not (at_u and at_v) and not inner:
                    ok = True
            if ok:
                break
        if not ok:
            faults.append(f"step {u} → {v}: its points are not its segment's")
        elif not strict:
            loose += 1
            faults.append(f"step {u} → {v}: an end is not a point of its segment's line")
    length = sum(metres(p, q) for p, q in zip(d["geometry"], d["geometry"][1:])) / 1000
    # Against the steps' decimetres (the drive's km is rounded to 10 m): within 1%, or 2 m on a short drive.
    driven = sum(st["dm"] for st in d["steps"]) / 10000
    if abs(length - driven) > max(0.01 * driven, 0.002):
        faults.append(f"the line is {length:.3f} km, the drive {driven:.3f} km")
    for f in faults[:5]:
        print(f"{label}: line: {f}")
    print(f"{label}: line of {len(g)} points, {length:.2f} km against {d['km']} km, {len(d['steps'])} steps ({loose} with an end off its segment's points), {len(faults)} faults")
    return len(faults)


# The package's OFF_MOTORWAYS (packages/whereabouts/src/route/drive.ts), over
# edges.tsv's motorway bits: kept off, weighed, and by how much.
AVOID, PENALISE, PENALTY = 1, 6, 5


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    directory, drives_path, ext = sys.argv[1:]
    con = sqlite3.connect(":memory:")
    con.enable_load_extension(True)
    con.load_extension(ext)
    con.execute("CREATE TABLE edges (id INTEGER, source INTEGER, target INTEGER, cost REAL, reverse_cost REAL, motorway INTEGER)")
    vertex = {}
    with open(f"{directory}/keys.tsv") as f:
        for line in f:
            v, *ks = line.split()
            for level, k in enumerate(ks):
                if float(k) >= 0:
                    vertex[int(float(k))] = (int(v), level)
    drives = json.load(open(drives_path))
    # Only the edges from a vertex some drive passes are kept in Python; all of
    # Japan's would not fit. kenro has every edge.
    near = {vertex[k][0] for d in drives for k in d.get("keys") or ()}
    rows = []
    pieces = {}  # (from, to, level) → [(segment, decimetres)], for the drives' lines
    edge = {}
    local = {}  # the same, of the edges off motorways
    onward = {}  # vertex → the vertices a car may drive on to from it
    with open(f"{directory}/edges.tsv") as f:
        for i, line in enumerate(f):
            a, b, fwd, bwd, _m, level, seg, motorway = line.split("\t")
            a, b, fwd, bwd, level, seg, motorway = int(a), int(b), int(fwd), int(bwd), int(level), int(seg), int(motorway)
            rows.append((i + 1, a, b, fwd, bwd, motorway))
            if len(rows) >= 1_000_000:
                con.executemany("INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?)", rows)
                rows = []
            if a not in near and b not in near:
                continue
            dm = round(float(_m) * 10)
            pieces.setdefault((a, b, level), []).append((seg, dm))
            pieces.setdefault((b, a, level), []).append((seg, dm))
            # Two vertices can be joined at more than one level, and by more than one
            # segment: an edge is (from, to, level), the cheapest of them, and
            # (from, to, level, signed segment) where route.js says which it took.
            k = PENALTY if motorway & PENALISE else 1
            for table, w in ((edge, 1), (local, k)) if not motorway & AVOID else ((edge, 1),):
                if fwd >= 0:
                    table[(a, b, level)] = min(table.get((a, b, level), fwd * w), fwd * w)
                    table[(a, b, level, seg + 1)] = fwd * w
                if bwd >= 0:
                    table[(b, a, level)] = min(table.get((b, a, level), bwd * w), bwd * w)
                    table[(b, a, level, -(seg + 1))] = bwd * w
            if fwd >= 0:
                onward.setdefault(a, set()).add(b)
            if bwd >= 0:
                onward.setdefault(b, set()).add(a)
    con.executemany("INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?)", rows)
    weigh = lambda c: f"CASE WHEN motorway & {PENALISE} AND {c} >= 0 THEN {c} * {PENALTY} ELSE {c} END AS {c}"  # noqa: E731
    con.execute(f"CREATE VIEW off_motorways AS SELECT id, source, target, {weigh('cost')}, {weigh('reverse_cost')}, motorway FROM edges WHERE motorway & {AVOID} = 0")
    banned = {}
    with open(f"{directory}/turns.tsv") as f:
        for line in f:
            v, a, b = map(int, line.split())
            banned.setdefault(v, set()).add((a, b))
    rules = {}  # rule → [(vertex, from, to)], the steps in order
    with open(f"{directory}/multiturns.tsv") as f:
        for line in f:
            r, _k, v, a, b, _last = map(int, line.split())
            rules.setdefault(r, []).append((v, a, b))
    stepping = {v for steps in rules.values() for v, _, _ in steps}
    between = {abs(b) - 1 for steps in rules.values() for _, _, b in steps[:-1]}
    pieces_between = set()  # (a, b) of an edge of a segment between a rule's steps, either way
    with open(f"{directory}/edges.tsv") as f:
        for line in f:
            a, b, *_ = fields = line.split("\t")
            seg = fields[6]
            if int(seg) in between:
                pieces_between |= {(int(a), int(b)), (int(b), int(a))}
    starts = {}  # (vertex, from, to) of a rule's first step → the rules
    for r, steps in rules.items():
        starts.setdefault(steps[0], []).append(r)

    def makes(moves, steps, p):
        # Whether the moves from p on are the rule's steps, staying on each segment between.
        for k, step in enumerate(steps):
            if k:
                while p < len(moves) and moves[p][1] == moves[p][2] == step[1] and moves[p][0] != step[0]:
                    p += 1
            if p >= len(moves) or moves[p] != step:
                return False
            p += 1
        return True

    # The vertices' points and the segments' lines, for the drives with a line.
    lined = [d for d in drives if d.get("geometry") and d.get("keys")]
    point, lines = {}, {}
    if lined:
        with open(f"{directory}/nodes.tsv") as f:
            for line in f:
                i, x, y = line.split("\t")
                if int(i) in near:
                    # As build.ts rounds them (JavaScript's Math.round, not Python's round to even).
                    point[int(i)] = (math.floor(float(x) * 1e6 + 0.5), math.floor(float(y) * 1e6 + 0.5))
        want = {seg for d in lined for st in d["steps"] for seg, _ in pieces.get((vertex[st["keys"][0]][0], vertex[st["keys"][1]][0], vertex[st["keys"][0]][1]), ())}
        db = duckdb.connect()
        db.execute("CREATE TEMP TABLE want (n BIGINT)")
        db.executemany("INSERT INTO want VALUES (?)", [(x,) for x in want])
        kept = f"FROM '{directory}/segments.parquet' WHERE coalesce(subclass, '') NOT IN ('parking_aisle', 'driveway')"
        # Numbered without the lines, which only the segments wanted are read with.
        db.execute(f"CREATE TEMP TABLE num AS SELECT row_number() OVER (ORDER BY id) - 1 AS n, id {kept}")
        for n, wkb in db.execute(f"SELECT num.n, s.geometry FROM num SEMI JOIN want USING (n) JOIN '{directory}/segments.parquet' s USING (id)").fetchall():
            lines[n] = line_of(wkb)

    failures = 0
    for d in drives:
        label = f"{d['name']} [{d['run']}]"
        if not d.get("keys"):
            print(f"{label}: route.js found none ({d.get('reason')})")
            continue
        states = [vertex[k] for k in d["keys"]]
        # Off motorways, the edges are those off them, and a motorway edge is not one.
        off = d.get("motorways") is False
        table = local if off else edge
        total = 0
        # route.js's segs: one a step, the segment driven (signed), 0 for a change of
        # level, and 0 for an edge at no vertex with a turn not to make.
        came_by = 0
        came_from = None
        refused = False
        moves = []  # (vertex, from, to) at each vertex passed
        for (u, _), (v, level), seg in zip(states, states[1:], d["segs"]):
            if u == v:
                continue  # a change of level is no move, and keeps the segment
            if seg == 0 and (u in banned or v in banned or u in stepping or v in stepping or (u, v) in pieces_between):
                print(f"{label}: {u} → {v} is at a vertex with a turn not to make or on a segment between steps, and has no segment")
                refused = True
            if d.get("turns", True) and v == came_from and len(onward.get(u, ())) > 1:
                print(f"{label}: turns round at {u}, back to {v}")
                refused = True
            k = (u, v, level, seg) if seg else (u, v, level)
            if k not in table:
                print(f"{label}: {u} → {v} is not an edge that way at level {level}{' off motorways' if off else ''}")
                failures += 1
                break
            total += table[k]
            if d.get("turns", True) and (came_by, seg) in banned.get(u, ()):
                print(f"{label}: at {u}, from {came_by} onto {seg}, a turn it may not make")
                refused = True
            moves.append((u, came_by, seg))
            came_by = seg
            came_from = u
        made = set()
        for p, m in enumerate(moves):
            for r in starts.get(m, ()):
                if makes(moves, rules[r], p):
                    made.add(r)
        if d.get("turns", True):
            for r in sorted(made):
                print(f"{label}: makes every step of rule {r}, a turn it may not make")
                refused = True
        failures += refused
        if d.get("geometry"):
            failures += check_line(label, d, vertex, point, pieces, lines) > 0
        passed = ""
        if " rule " in d["name"]:
            r = int(d["name"].split(" rule ")[1].split()[0])
            first = rules[r][0]
            passed = ", makes the rule's first step" if first in moves else ", does not make the rule's first step"
            if r in made:
                passed += ", and every step"
        elif " at vertex " in d["name"]:
            at = int(d["name"].rsplit(" ", 1)[1])
            passed = ", passes the turn's vertex" if any(v == at for v, _ in states) else ", does not pass the turn's vertex"
        t = time.perf_counter()
        (cost,) = con.execute(
            f"SELECT kenro_dijkstra_cost(source, target, cost, ?, ?, reverse_cost) FROM {'off_motorways' if off else 'edges'}", (states[0][0], states[-1][0])
        ).fetchone()
        ms = (time.perf_counter() - t) * 1000
        if cost is None:
            print(f"{label}: kenro finds no drive")
            failures += 1
            continue
        slower = d["costExact"] / cost - 1
        bad = d["costExact"] < cost - 1e-6 or total != d["costExact"] or (not d.get("turns", True) and d["costExact"] > cost + 1e-6)
        failures += bad
        print(f"{label}: route.js {d['costExact'] / 600:.2f} min, kenro {cost / 600:.2f} min, {slower:+.2%}{passed} ({ms:.0f} ms in kenro){'  MISMATCH' if bad else ''}")
    print(f"{failures} failures")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
