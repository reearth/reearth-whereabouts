#!/usr/bin/env python3
"""Writes the inputs of the routing fixtures, as prepare.py writes them for
the routing files' build scripts (pipeline/drive-route/prepare.py,
pipeline/walk-route/prepare.py), from a made-up town rather than Overture or OSM:

    drive/   a grid of streets 34 by 34, 100 m apart (1,156 vertices, about
             3.3 km square, in many geohash-6 cells), two main roads across
             it and one down it, a one-way street, a motorway with an
             interchange at each end, a toll road (a trunk road with
             the bits of a toll road and 自動車専用道路, as prepare.py sets them)
             along its south edge, a toll bridge to a street beyond its
             south-east corner, the only way there, a turn a car may not make, road names
             and numbers, and named junctions
    walk/    a grid of paths 50 by 50, 25 m apart (2,500 vertices, more than
             build.ts's 2,000 for a coarse cell, so in geohash-6 cells), a
             named street and a named slope with a ref, and steps
    walk-other/  the corner of walk/, 5 by 5: another walk file, whose line
             file the tests offer to walk/'s walk file
    drive-other/  drive/ with another release named: another drive file,
             whose line file the tests offer to drive/'s drive file

The snapping in both build scripts keeps to pieces of the network of at
least 1,000 (drive) and 500 (walk) vertices, which sets the grids' sizes.
Every number is computed from the layout below, so the output is the same on
every run.

    python3 test/fixtures/route/make.py
"""

import json
import math
import os
import struct

HERE = os.path.dirname(os.path.abspath(__file__))
R = 6371008.8


def metres(lon1, lat1, lon2, lat2):
    rad = math.pi / 180
    d_lat = (lat2 - lat1) * rad
    d_lon = (lon2 - lon1) * rad
    h = math.sin(d_lat / 2) ** 2 + math.cos(lat1 * rad) * math.cos(lat2 * rad) * math.sin(d_lon / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def line_metres(points):
    return sum(metres(*points[i], *points[i + 1]) for i in range(len(points) - 1))


def up_to_dm(m):
    """Rounded up to the decimetre, so never shorter than the chord."""
    return math.ceil(m * 10 + 1e-9) / 10


def write(path, lines):
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.writelines(line + "\n" for line in lines)


# --- drive --------------------------------------------------------------

W = H = 34
D_LON0, D_LAT0 = 139.60, 35.60
D_DLAT = round(100 / 111320, 6)
D_DLON = round(100 / (111320 * math.cos(math.radians(35.6))), 6)
SPEED = {"motorway": 80, "link": 40, "toll": 40, "bridge": 40, "primary": 35, "residential": 15}  # km/h
LEVEL = {"motorway": 0, "link": 0, "toll": 0, "bridge": 0, "primary": 1, "residential": 2}
# edges.tsv's motorway bits, which a drive off motorways keeps off: 1 motorway, 2
# 自動車専用道路, 4 toll road (the toll road here is both, as 小田原厚木道路 is)
BITS = {"motorway": 1, "link": 1, "toll": 6, "bridge": 4}


def drive(name="drive", release="fixture"):
    out = os.path.join(HERE, name)
    os.makedirs(out, exist_ok=True)
    nodes = []  # (lon, lat)

    def node(lon, lat):
        nodes.append((round(lon, 6), round(lat, 6)))
        return len(nodes) - 1

    grid = [[node(D_LON0 + c * D_DLON, D_LAT0 + r * D_DLAT) for c in range(W)] for r in range(H)]
    # The motorway runs between rows 16 and 17, above the streets, joined to
    # them only at its two interchanges, at columns 4 and 28.
    motor = [node(D_LON0 + c * D_DLON, D_LAT0 + 16.5 * D_DLAT) for c in range(4, 29, 4)]
    # The toll road (a trunk road, not a motorway) runs half a block south of
    # row 0, joined to it at columns 4 and 28.
    toll = [node(D_LON0 + c * D_DLON, D_LAT0 - 0.5 * D_DLAT) for c in range(4, 29, 4)]
    # The toll bridge (a trunk road with the bit of a toll road) from row 0's
    # east end, column 33, to column 35, and a street on from it to 37.
    beyond = [node(D_LON0 + c * D_DLON, D_LAT0) for c in (35, 36, 37)]

    roads = []  # (name, routes)

    def road(name, routes):
        roads.append((name, routes))
        return len(roads) - 1

    sakura = road("桜通り", [[None, "JP:national", "20"]])
    keyaki = road("けやき通り", [[None, "JP:prefectural:13", "413"]])
    route1 = road(None, [["国道1号", "JP:national", "1"]])
    expressway = road("テスト高速道路", [[None, "JP:expressway", "C1"]])
    tollway = road("テスト有料道路", [[None, "JP:national", "999"]])
    bridge = road("テスト有料橋", [])

    edges = []  # (a, b, cls, road, inner points, oneway)

    def edge(a, b, cls, road=-1, inner=(), oneway=False):
        edges.append((a, b, cls, road, list(inner), oneway))
        return len(edges) - 1

    def bend(a, b):
        """A main road's piece bends a little, half way."""
        (x1, y1), (x2, y2) = nodes[a], nodes[b]
        return [(round((x1 + x2) / 2 + 0.00002, 6), round((y1 + y2) / 2 + 0.00002, 6))]

    for r in range(H):
        for c in range(W - 1):
            a, b = grid[r][c], grid[r][c + 1]
            if r == 5:
                edge(a, b, "primary", sakura, bend(a, b))
            elif r == 28:
                edge(a, b, "primary", route1, bend(a, b))
            elif r == 20:
                edge(a, b, "residential", oneway=True)  # eastbound only
            else:
                edge(a, b, "residential")
    for c in range(W):
        for r in range(H - 1):
            a, b = grid[r][c], grid[r + 1][c]
            if c == 10:
                edge(a, b, "primary", keyaki, bend(a, b))
            else:
                edge(a, b, "residential")
    for i in range(len(motor) - 1):
        a, b = motor[i], motor[i + 1]
        (x1, y1), (x2, y2) = nodes[a], nodes[b]
        inner = [(round(x1 + (x2 - x1) * f, 6), round(y1 + (y2 - y1) * f + 0.00005, 6)) for f in (1 / 3, 2 / 3)]
        edge(a, b, "motorway", expressway, inner)
    for m, c in ((motor[0], 4), (motor[-1], 28)):
        edge(m, grid[16][c], "link")
        edge(m, grid[17][c], "link")
    for i in range(len(toll) - 1):
        edge(toll[i], toll[i + 1], "toll", tollway)
    edge(toll[0], grid[0][4], "toll", tollway)
    edge(toll[-1], grid[0][28], "toll", tollway)
    edge(grid[0][33], beyond[0], "bridge", bridge)
    edge(beyond[0], beyond[1], "residential")
    edge(beyond[1], beyond[2], "residential")

    names = {
        grid[5][10]: (0, "桜通り交差点"),
        grid[28][10]: (0, "一丁目"),
        motor[0]: (1, "西IC"),
        motor[-1]: (1, "東IC"),
    }
    # A car on 桜通り driving east may not turn left (north) onto けやき通り at
    # 桜通り交差点: from the piece into it, along its own way (+), onto the
    # piece north of it, along its own way (+). Segments are the edges' rows,
    # numbered from 0, so +(n + 1).
    into = next(k for k, e in enumerate(edges) if e[0] == grid[5][9] and e[1] == grid[5][10])
    north = next(k for k, e in enumerate(edges) if e[0] == grid[5][10] and e[1] == grid[6][10])
    turns = [f"{grid[5][10]}\t{into + 1}\t{north + 1}"]

    edge_lines, shape_lines = [], []
    for k, (a, b, cls, rd, inner, oneway) in enumerate(edges):
        pts = [nodes[a], *inner, nodes[b]]
        m = up_to_dm(line_metres(pts))
        tenths = math.ceil(m / (SPEED[cls] / 3.6) * 10)
        motorway = BITS.get(cls, 0)
        edge_lines.append(f"{a}\t{b}\t{tenths}\t{-1 if oneway else tenths}\t{m:.1f}\t{LEVEL[cls]}\t{k}\t{motorway}")
        shape_lines.append(f"{rd}\t" + ",".join(f"{round(x * 1e6)},{round(y * 1e6)}" for x, y in inner))
    write(os.path.join(out, "nodes.tsv"), [f"{i}\t{x:.6f}\t{y:.6f}" for i, (x, y) in enumerate(nodes)])
    write(os.path.join(out, "edges.tsv"), edge_lines)
    write(os.path.join(out, "shapes.tsv"), shape_lines)
    write(os.path.join(out, "roads.tsv"), [f"{i}\t{name or ''}\t{json.dumps(routes, ensure_ascii=False)}" for i, (name, routes) in enumerate(roads)])
    write(os.path.join(out, "names.tsv"), [f"{v}\t{kind}\t{name}" for v, (kind, name) in sorted(names.items())])
    write(os.path.join(out, "turns.tsv"), turns)
    write(os.path.join(out, "multiturns.tsv"), [])
    write(os.path.join(out, "source.sha256"), ["0" * 64])
    write(os.path.join(out, "release.txt"), [release])


# --- walk ---------------------------------------------------------------

WN = 50
W_LON0, W_LAT0 = 139.70, 35.66
W_DLAT = round(25 / 111320, 6)
W_DLON = round(25 / (111320 * math.cos(math.radians(35.66))), 6)
STEPS, NO_WHEELCHAIR = 1, 2


def walk(name, sha, n=WN):
    out = os.path.join(HERE, name)
    os.makedirs(out, exist_ok=True)
    nodes = [(round(W_LON0 + c * W_DLON, 6), round(W_LAT0 + r * W_DLAT, 6)) for r in range(n) for c in range(n)]
    at = lambda r, c: r * n + c  # noqa: E731
    words = ["", "表参道", "けやき坂", "都道413"]
    edges = []  # (a, b, flags, name, ref, inner)
    for r in range(n):
        for c in range(n - 1):
            a, b = at(r, c), at(r, c + 1)
            if r == 25:
                (x1, y1), (x2, y2) = nodes[a], nodes[b]
                edges.append((a, b, 0, 1, 0, [((x1 + x2) / 2, (y1 + y2) / 2 + 0.00001)]))
            else:
                edges.append((a, b, 0, 0, 0, []))
    for c in range(n):
        for r in range(n - 1):
            a, b = at(r, c), at(r + 1, c)
            if c == 25:
                edges.append((a, b, 0, 2, 3, []))
            elif c == 40 and 12 <= r < 14:
                edges.append((a, b, STEPS | NO_WHEELCHAIR, 0, 0, []))
            else:
                edges.append((a, b, 0, 0, 0, []))
    edge_lines = []
    pieces = bytearray()
    points = bytearray()
    for a, b, flags, nm, ref, inner in edges:
        m = up_to_dm(line_metres([nodes[a], *inner, nodes[b]]))
        edge_lines.append(f"{a}\t{b}\t{m:.1f}\t{flags}")
        pieces += struct.pack("<3I", len(inner), nm, ref)
        for x, y in inner:
            points += struct.pack("<2i", round(x * 1e7), round(y * 1e7))
    write(os.path.join(out, "nodes.tsv"), [f"{i}\t{x:.6f}\t{y:.6f}" for i, (x, y) in enumerate(nodes)])
    write(os.path.join(out, "edges.tsv"), edge_lines)
    with open(os.path.join(out, "pieces.u32"), "wb") as f:
        f.write(pieces)
    with open(os.path.join(out, "points.i32"), "wb") as f:
        f.write(points)
    write(os.path.join(out, "names.txt"), words)
    with open(os.path.join(out, "source.json"), "w", encoding="utf-8") as f:
        json.dump({"file": "fixture.osm.pbf", "bytes": 0, "sha256": sha, "bbox": None}, f)


drive()
drive("drive-other", "fixture-other")
walk("walk", "0" * 64)
walk("walk-other", "1" * 64, 5)
