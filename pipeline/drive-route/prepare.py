#!/usr/bin/env python3
"""Turn Overture's transportation segments into the driving graph build.ts
writes in three levels.

    work/venv/bin/python -I pipeline/drive-route/prepare.py work/drive-route

Reads segments.parquet and connectors.parquet from the directory (fetch.py
writes them), and junctions.tsv and motorroads.tsv if there (junctions.py,
motorroads.py), and writes there:

    nodes.tsv   id  lon  lat                      (dense ids 0..N-1: every connector
                a kept segment has, in id order, some of them on no edge)
    source.sha256  the sha256 of segments.parquet, for build.ts's metadata
    edges.tsv   a  b  forward  backward  metres  level  segment  motorway
                forward and backward are tenths of a second to drive the
                piece a → b and b → a, or -1 where that way is closed;
                segment the piece's segment, numbered from 0 (a → b is the
                segment's own direction); motorway the bits of what the
                piece is, for drives off motorways: 1 class motorway
                (its links included), 2 自動車専用道路 (motorroad=yes), 4
                a toll road (toll=yes), 0 none (see Off motorways)
    turns.tsv   vertex  from  to
                a turn a car may not make at a vertex: from a segment onto
                another, each signed by the way it is driven (+(n+1) along
                segment n, -(n+1) against it)
    multiturns.tsv  rule  step  vertex  from  to  last
                the rules of two or three steps, a line a step: a car that
                has made steps 0 … k-1 of a rule, and stayed on the segment
                between them, may not make its last step
    shapes.tsv  road  points
                a line for each line of edges.tsv, in its order: the road
                (a line of roads.tsv, -1 for none) and the points of the
                segment's line strictly between a and b, as lon * 1e6, lat *
                1e6, comma-separated (empty for a straight piece)
    roads.tsv   id  name  routes
                the names a piece is known by: `names.primary`, and the
                `routes` that cover it as JSON [[name, network, ref], ...]
    names.tsv   vertex  kind  name
                the junctions with a name (junctions.py's, joined by the OSM
                node the connector came from); none if junctions.tsv is not
                in the directory

A segment is cut at each of its connectors (`connectors[].at`, a fraction of
its length), and a piece is as long as its share of the segment. Overture
connects two segments only through a shared connector.

Closed: a direction an `access_restrictions` rule denies with no `mode` or a
motor vehicle's, no `during`, `using`, `recognized` or `vehicle` (a one-way
street is `denied` `heading: backward`), over the piece, unless a rule allows
it to motor vehicles (by `mode`, or `using` only at_destination; not one with
`recognized`, `during` or `vehicle`). An exception with a `heading` reopens
that direction; one with none reopens only a denial with no `heading`, so it
never makes a one-way street two-way. Timed and size rules are ignored. A rule's `between`
meets a piece when it overlaps it by more than OVERLAP of the segment.

Speed: a class's speed in town, or the posted limit for cars where there is
one and it is lower, for each direction.

Two connectors at one `at` are joined by a piece of no length, so that the
road is not cut there.

Turns: a `prohibited_transitions` rule for cars at any time, with its
`heading` on this segment and `final_heading` on the last. A rule of one step
(onto the next segment, through a connector) goes in turns.tsv; one of two
or three (a U-turn across a central reservation, mostly) goes in
multiturns.tsv, the way each segment between is driven being from the
connector it is entered at to the one it is left at. A rule through a
segment not kept, through a connector not kept or not on the segments either
side of it, or along a segment between that passes one of its connectors
twice or enters and leaves at one place, is left out. Where a connector's
one-step bans leave a car coming in by one segment no way on but back the
way it came, they are dropped for that way in: Overture has such sets, and a
car may not turn round at a junction. (A way on that leads straight back to
the vertex it came from, and longer rules, are not counted: a heuristic.)

Lines: the points of a segment's line between two of its connectors are
those whose place along it (on a sphere, as a fraction of its length) is
more than POINT_METRES past the one and short of the other: a connector
sits on a point of the line, and the spheroid's fractions are not quite the
sphere's. A route covers a piece by its `between` as a rule does.

Level: 0 motorways and trunk roads, 1 primary and secondary, 2 the rest; a
link has its road's. A piece of 100 m or less with both ends on roads of a
higher level is lifted to that level, in one pass (two short pieces in a row
are not): mostly a cross street between the carriageways of a divided road,
or a short link. A lifted piece keeps its motorway flag, and its vertices
may lose their level-2 key, and with it being a place a drive may start.
Parking aisles and driveways are left out.

Off motorways: a piece has bit 2 (motorroad) or 4 (toll) where an OSM way
of motorroads.tsv (motorroads.py) that its segment came from (fetch.py's
`osm_ways`) and that has the tag overlaps it by more than OVERLAP of the
segment, as a rule does, whatever its class. The drive off motorways keeps
off bit 1 and weighs 2 and 4 (the package's OFF_MOTORWAYS), so
小田原厚木道路, a trunk road (2 and 4), is kept off where an ordinary road
is near as quick, and 関門トンネル (4) taken where it is the only way; the
bits apart let a hierarchy treat some of them alone. Without motorroads.tsv
in the directory, only bit 1 is set.
"""

import hashlib
import json
import math
import os
import struct
import sys

import duckdb

# For all of Japan, the ids are joined in DuckDB (spilling to disk under
# <dir>/duckdb.tmp) rather than held in Python: 関東 peaks at 2.8 GB.

# km/h, what a car averages on a class in Japan, junctions and lights included.
SPEED = {
    "motorway": 80, "trunk": 40, "primary": 35, "secondary": 30, "tertiary": 25,
    "unclassified": 20, "residential": 15, "living_street": 10, "service": 10,
}
LEVEL = {"motorway": 0, "trunk": 0, "primary": 1, "secondary": 1}
LIFT_METRES = 100  # the longest piece lifted to the level of the roads at both its ends
MOTOR = {"motor_vehicle", "car", "vehicle"}
OVERLAP = 1e-6
POINT_METRES = 1.0  # a point of the line this close to a connector is the connector's


def line_of(wkb):
    """A LineString's points from WKB, as [(lon, lat)]."""
    order = "<" if wkb[0] == 1 else ">"
    (kind,) = struct.unpack_from(order + "I", wkb, 1)
    if kind & 0xFF != 2 or kind > 0xFFFF:
        raise ValueError(f"not a 2D LineString: type {kind}")
    (n,) = struct.unpack_from(order + "I", wkb, 5)
    xy = struct.unpack_from(order + f"{2 * n}d", wkb, 9)
    return list(zip(xy[0::2], xy[1::2]))


def fractions(pts):
    """Each point's place along the line, as a fraction of its length on a sphere."""
    acc = [0.0]
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        p1, p2 = math.radians(y1), math.radians(y2)
        h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(x2 - x1) / 2) ** 2
        acc.append(acc[-1] + 2 * 6371008.8 * math.asin(math.sqrt(min(1.0, h))))
    total = acc[-1] or 1.0
    return [a / total for a in acc], acc[-1]


def for_cars(w):
    mode = w.get("mode")
    return mode is None or bool(MOTOR & set(mode))


def closes(rule):
    w = rule["when"] or {}
    if rule["access_type"] != "denied" or w.get("during") or w.get("using") or w.get("recognized") or w.get("vehicle"):
        return False
    return for_cars(w)


def opens(rule):
    """An exception for cars to a denial: allowed by mode, or to drive to a place there.

    Not one for some drivers only (`recognized`, such as as_private) or for a
    purpose other than reaching a place there (`using` as_customer, to_deliver).
    """
    w = rule["when"] or {}
    if rule["access_type"] != "allowed" or w.get("during") or w.get("vehicle") or w.get("recognized"):
        return False
    using = w.get("using")
    if using:
        return set(using) == {"at_destination"} and for_cars(w)
    mode = w.get("mode")
    return bool(mode and MOTOR & set(mode))


def headings(rule):
    h = (rule.get("when") or {}).get("heading")
    return {"forward", "backward"} if h is None else {h}


def overlaps(between, lo, hi):
    if between is None:
        return True
    return between[0] < hi - OVERLAP and between[1] > lo + OVERLAP


def kmh(limit):
    v = limit["max_speed"]
    if not v or v.get("value") is None:
        return None
    return v["value"] * (1.609344 if v.get("unit") == "mph" else 1)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    d = sys.argv[1]
    con = duckdb.connect()
    # Japan does not fit in memory as Python dictionaries: DuckDB joins the ids,
    # spilling to disk, and Python sees one segment at a time.
    con.execute(f"SET memory_limit = '6GB'; SET temp_directory = '{d}/duckdb.tmp'; SET preserve_insertion_order = false;")
    kept = f"FROM '{d}/segments.parquet' WHERE coalesce(subclass, '') NOT IN ('parking_aisle', 'driveway')"
    motorroads = os.path.exists(f"{d}/motorroads.tsv")
    if motorroads and "osm_ways" not in [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM '{d}/segments.parquet'").fetchall()]:
        sys.exit("segments.parquet has no osm_ways to join motorroads.tsv by: fetch it again with fetch.py")
    # Segments are numbered in id order; a vertex is a connector in the
    # connectors file that a kept segment has, numbered in id order.
    con.execute(f"CREATE TEMP TABLE seg AS SELECT row_number() OVER (ORDER BY id) - 1 AS n, id, class, access_restrictions, speed_limits, length, prohibited_transitions, connectors, geometry, name, routes{', osm_ways' if motorroads else ''} {kept}")
    con.execute(f"""CREATE TEMP TABLE sc AS
        SELECT x.n, x.at, x.connector_id AS cid
        FROM (SELECT n, unnest(connectors, recursive := true) FROM seg) x
        SEMI JOIN '{d}/connectors.parquet' c ON c.id = x.connector_id""")
    con.execute("CREATE TEMP TABLE v AS SELECT cid, row_number() OVER (ORDER BY cid) - 1 AS vid FROM (SELECT DISTINCT cid FROM sc)")
    con.execute("CREATE TEMP TABLE segc AS SELECT n, list(struct_pack(at := sc.at, vid := v.vid) ORDER BY sc.at, v.vid) AS cs FROM sc JOIN v USING (cid) GROUP BY n")
    # Where along each segment its OSM ways are motorroads or toll roads (a
    # way with no `between` is all of the segment).
    if motorroads:
        con.execute(f"""CREATE TEMP TABLE keepoff AS
            SELECT x.n, list([coalesce(x.w."between"[1], 0.0), coalesce(x.w."between"[2], 1.0), 2 * m.motorroad + 4 * m.toll]) AS ranges
            FROM (SELECT n, unnest(osm_ways) AS w FROM seg) x
            JOIN read_csv('{d}/motorroads.tsv', delim = '\t', header = false,
                               columns = {{'way': 'BIGINT', 'motorroad': 'INTEGER', 'toll': 'INTEGER'}}) m ON m.way = x.w.way
            GROUP BY x.n""")
    else:
        print("no motorroads.tsv: off motorways, only class motorway is left out", file=sys.stderr)
        con.execute("CREATE TEMP TABLE keepoff (n BIGINT, ranges DOUBLE[][])")

    turns = []
    pieces = 0
    kept_off = [0, 0.0]  # pieces flagged by motorroads.tsv alone, and their metres
    rows = con.execute("""
        SELECT seg.n, class, access_restrictions, speed_limits, length, segc.cs, geometry, name, routes, keepoff.ranges
        FROM seg JOIN segc USING (n) LEFT JOIN keepoff USING (n) ORDER BY seg.n
    """)
    roads = {}  # (name, ((route name, network, ref), ...)) → its line in roads.tsv
    with open(f"{d}/edges.tsv", "w") as out, open(f"{d}/shapes.tsv", "w") as shapes:
        while True:
            batch = rows.fetchmany(100_000)
            if not batch:
                break
            for seg, cls, rules, limits, length, cs, wkb, name, routes, keepoff in batch:
                level = LEVEL.get(cls, 2)
                pts = line_of(wkb)
                fr, sphere = fractions(pts)
                margin = POINT_METRES / (sphere or 1.0)
                for p, q in zip(cs, cs[1:]):
                    lo, ca, hi, cb = p["at"], p["vid"], q["at"], q["vid"]
                    if ca == cb:
                        continue
                    metres = max(0.0, hi - lo) * length
                    here = [r for r in rules or [] if overlaps(r["between"], lo, hi)]
                    # A denial with a heading makes the street one-way. An
                    # exception reopens only the heading it names; one with
                    # none (motor_vehicle=yes, a destination) says who may
                    # use the road, not which way, and reopens only a
                    # denial that named none either.
                    one_way, shut = set(), set()
                    for r in here:
                        if closes(r):
                            h = (r["when"] or {}).get("heading")
                            if h is None:
                                shut = {"forward", "backward"}
                            else:
                                one_way.add(h)
                    for r in here:
                        if opens(r):
                            h = (r["when"] or {}).get("heading")
                            if h is None:
                                shut = set()
                            else:
                                shut.discard(h)
                                one_way.discard(h)
                    closed = one_way | shut
                    if closed >= {"forward", "backward"}:
                        continue
                    speed = {"forward": SPEED[cls], "backward": SPEED[cls]}
                    for lim in limits or []:
                        w = lim.get("when") or {}
                        if overlaps(lim["between"], lo, hi) and not w.get("during") and not w.get("vehicle") and for_cars(w):
                            v = kmh(lim)
                            if v:
                                for h in headings(lim):
                                    speed[h] = min(speed[h], v)
                    # Rounded up, so that no piece is faster than its speed: A*'s bound is the fastest.
                    tenths = {h: max(1, math.ceil(metres / (v / 3.6) * 10)) for h, v in speed.items()}
                    fwd = -1 if "forward" in closed else tenths["forward"]
                    bwd = -1 if "backward" in closed else tenths["backward"]
                    motorway = int(cls == "motorway")
                    for r in keepoff or []:
                        if overlaps(r, lo, hi):
                            motorway |= int(r[2])
                    if motorway & 6 and not motorway & 1:
                        kept_off[0] += 1
                        kept_off[1] += metres
                    out.write(f"{ca}\t{cb}\t{fwd}\t{bwd}\t{metres:.1f}\t{level}\t{seg}\t{motorway}\n")
                    # A route Overture lists twice on a segment (首都高速1号羽田線, three times) is one.
                    refs = tuple(dict.fromkeys((r["name"], r["network"], r["ref"]) for r in routes or [] if overlaps(r["between"], lo, hi) and (r["name"] or r["ref"])))
                    road = -1
                    if name or refs:
                        road = roads.setdefault((name, refs), len(roads))
                    # Rounded as build.ts rounds the vertices' points (half up, as JavaScript does).
                    inside = [f"{math.floor(x * 1e6 + 0.5)},{math.floor(y * 1e6 + 0.5)}" for (x, y), f in zip(pts, fr) if lo + margin < f < hi - margin]
                    shapes.write(f"{road}\t{','.join(inside)}\n")
                    pieces += 1
    with open(f"{d}/roads.tsv", "w") as out:
        for (name, refs), i in roads.items():
            clean = lambda x: " ".join((x or "").split())
            out.write(f"{i}\t{clean(name)}\t{json.dumps([[clean(a), clean(b), clean(c)] for a, b, c in refs], ensure_ascii=False)}\n")
    print(f"{len(roads)} roads (a name and the routes on it)", file=sys.stderr)
    print(f"{kept_off[0]} pieces, {kept_off[1] / 1000:.0f} km, of motorroads and toll roads not of class motorway: flagged 2 or 4", file=sys.stderr)
    if motorroads and not kept_off[0]:
        # A join that matches nothing (Overture's record ids changed) would
        # ship drives off motorways that take toll roads again.
        sys.exit("motorroads.tsv flagged no piece: are segments.parquet's osm_ways OSM way ids?")

    # A short piece of a minor road between two roads of a higher level (14 m
    # of street joining two trunk roads at 大沼) is that level's too: the
    # levels use minor roads only near the ends, and would go round it.
    (vertices,) = con.execute("SELECT count(*) FROM v").fetchone()
    top = bytearray(b"\x02") * vertices  # vertex → the highest level of its roads (0 highest)
    with open(f"{d}/edges.tsv") as f:
        for line in f:
            a, b, _f, _b, _m, level, _s, _mo = line.split("\t")
            level = int(level)
            for v in (int(a), int(b)):
                if level < top[v]:
                    top[v] = level
    lifted = 0
    with open(f"{d}/edges.tsv") as f, open(f"{d}/edges.tsv.tmp", "w") as out:
        for line in f:
            fields = line.split("\t")
            level = int(fields[5])
            up = max(top[int(fields[0])], top[int(fields[1])])
            if up < level and float(fields[4]) <= LIFT_METRES:
                fields[5] = str(up)
                lifted += 1
            out.write("\t".join(fields))
    os.replace(f"{d}/edges.tsv.tmp", f"{d}/edges.tsv")
    print(f"{pieces} pieces ({lifted} short ones between roads of a higher level lifted to it)", file=sys.stderr)

    # Turn rules, with the segments and connectors they name as numbers, in
    # segment order and each segment's own order: turns.tsv and the rule
    # numbers in multiturns.tsv come out the same on every run.
    rules = con.execute("""
        WITH t AS (
            SELECT n, generate_subscripts(prohibited_transitions, 1) AS k, unnest(prohibited_transitions) AS t
            FROM seg WHERE prohibited_transitions IS NOT NULL
        )
        SELECT t.n, t.t."when", t.t.final_heading,
               list_transform(t.t.sequence, lambda s: s.segment_id) AS segs,
               list_transform(t.t.sequence, lambda s: s.connector_id) AS cids
        FROM t ORDER BY t.n, t.k
    """).fetchall()
    ids = {sid for r in rules for sid in r[3]}
    cids = {c for r in rules for c in r[4]}
    con.execute("CREATE TEMP TABLE want_s (id VARCHAR)")
    con.executemany("INSERT INTO want_s VALUES (?)", [(x,) for x in ids])
    con.execute("CREATE TEMP TABLE want_c (cid VARCHAR)")
    con.executemany("INSERT INTO want_c VALUES (?)", [(x,) for x in cids])
    number = dict(con.execute("SELECT id, n FROM seg SEMI JOIN want_s USING (id)").fetchall())
    vid_of = dict(con.execute("SELECT cid, vid FROM v SEMI JOIN want_c USING (cid)").fetchall())

    multi = []  # (segment number, headings, [segment numbers], [vertices], final_heading)
    for seg, w, final, segs, via in rules:
        w = w or {}
        if w.get("during") or w.get("vehicle") or w.get("using") or w.get("recognized") or not for_cars(w):
            continue
        hs = headings({"when": w})
        if len(segs) > 1:
            multi.append((seg, hs, [number.get(s) for s in segs], [vid_of.get(c) for c in via], final))
            continue
        onto, c = number.get(segs[0]), vid_of.get(via[0])
        if onto is None or c is None:
            continue
        for h in hs:
            for fh in ({"forward", "backward"} if final is None else {final}):
                turns.append((c, seg + 1 if h == "forward" else -(seg + 1), onto + 1 if fh == "forward" else -(onto + 1)))
    # A car may not turn round at a junction, so where the bans leave a car
    # coming in by one segment no way on but back, they cannot all be meant:
    # Overture has such sets (道央道 at 豊浦 bans going straight on and taking
    # the link, coming one way). Those bans are dropped, for that way in.
    at = {c for c, _, _ in turns}
    exits, entries = {}, {}  # vertex → the signed segments a car leaves / comes in by
    with open(f"{d}/edges.tsv") as f:
        for line in f:
            a, b, fwd, bwd, _m, _level, seg, _motor = line.split("\t")
            a, b, s = int(a), int(b), int(seg) + 1
            if int(fwd) >= 0:
                if a in at:
                    exits.setdefault(a, set()).add(s)
                if b in at:
                    entries.setdefault(b, set()).add(s)
            if int(bwd) >= 0:
                if b in at:
                    exits.setdefault(b, set()).add(-s)
                if a in at:
                    entries.setdefault(a, set()).add(-s)
    banned = {}
    for c, a, b in turns:
        banned.setdefault((c, a), set()).add(b)
    trapped = set()
    for (c, a), bs in banned.items():
        ways = exits.get(c, set()) - {-a}
        if a in entries.get(c, ()) and ways and not ways - bs:
            trapped.add((c, a))
    turns = [t for t in turns if (t[0], t[1]) not in trapped]
    with open(f"{d}/turns.tsv", "w") as out:
        for c, a, b in turns:
            out.write(f"{c}\t{a}\t{b}\n")
    print(f"{len(turns)} turns ({len(trapped)} ways in left with no way on but back: their bans dropped)", file=sys.stderr)

    # Where the connectors are on the segments of the longer rules: which way each segment between is driven.
    through = {s for m in multi for s in [m[0], *m[2]] if s is not None}
    con.execute("CREATE TEMP TABLE want_n (n BIGINT)")
    con.executemany("INSERT INTO want_n VALUES (?)", [(x,) for x in through])
    at_on = {}  # segment number → {vertex: [at, ...]}
    for n, at, vid in con.execute("SELECT sc.n, sc.at, v.vid FROM sc SEMI JOIN want_n USING (n) JOIN v USING (cid)").fetchall():
        at_on.setdefault(n, {}).setdefault(vid, []).append(at)
    rules_out = 0
    left_out = 0
    written = 0
    with open(f"{d}/multiturns.tsv", "w") as out:
        for seg, hs, nums, via, final in multi:
            segs = [seg] + nums
            ok = all(s is not None and s in at_on for s in segs) and all(c is not None for c in via)
            ok = ok and all(c in at_on[segs[k]] and c in at_on[segs[k + 1]] for k, c in enumerate(via))
            # A segment between that passes a connector twice (a loop) has no one way to be driven.
            ok = ok and all(len(at_on[segs[k]][c]) == 1 for k in range(1, len(segs) - 1) for c in (via[k - 1], via[k]))
            between = []
            for k in range(1, len(segs) - 1):
                if not ok:
                    break
                lo, hi = at_on[segs[k]][via[k - 1]][0], at_on[segs[k]][via[k]][0]
                if lo == hi:
                    ok = False
                between.append(segs[k] + 1 if lo < hi else -(segs[k] + 1))
            if not ok:
                left_out += 1
                continue
            written += 1
            for h in hs:
                for fh in ({"forward", "backward"} if final is None else {final}):
                    signed = [seg + 1 if h == "forward" else -(seg + 1), *between, segs[-1] + 1 if fh == "forward" else -(segs[-1] + 1)]
                    for k, c in enumerate(via):
                        out.write(f"{rules_out}\t{k}\t{c}\t{signed[k]}\t{signed[k + 1]}\t{int(k == len(via) - 1)}\n")
                    rules_out += 1
    print(f"{len(multi)} rules of more than one step: {written} kept ({rules_out} with no heading taken both ways), {left_out} left out", file=sys.stderr)

    nodes = con.execute(f"SELECT v.vid, c.lon, c.lat FROM v JOIN '{d}/connectors.parquet' c ON c.id = v.cid ORDER BY v.vid")
    count = 0
    with open(f"{d}/nodes.tsv", "w") as out:
        while True:
            batch = nodes.fetchmany(500_000)
            if not batch:
                break
            for i, lon, lat in batch:
                out.write(f"{i}\t{lon:.7f}\t{lat:.7f}\n")
            count += len(batch)
    # Junction names, by the OSM node each connector came from.
    named = 0
    with open(f"{d}/names.tsv", "w") as out:
        if os.path.exists(f"{d}/junctions.tsv"):
            rows = con.execute(f"""
                SELECT v.vid, j.kind, j.name
                FROM v JOIN '{d}/connectors.parquet' c ON c.id = v.cid
                JOIN read_csv('{d}/junctions.tsv', delim = '\t', header = false, quote = '', escape = '',
                              columns = {{'node': 'BIGINT', 'kind': 'INTEGER', 'name': 'VARCHAR'}}) j ON j.node = c.osm_node
                ORDER BY v.vid
            """).fetchall()
            for vid, kind, name in rows:
                out.write(f"{vid}\t{kind}\t{name}\n")
            named = len(rows)
    print(f"{named} vertices with a junction's name", file=sys.stderr)
    h = hashlib.sha256()
    with open(f"{d}/segments.parquet", "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    with open(f"{d}/source.sha256", "w") as f:
        f.write(h.hexdigest() + "\n")
    print(f"{count} vertices, {pieces} edges", file=sys.stderr)


if __name__ == "__main__":
    main()
