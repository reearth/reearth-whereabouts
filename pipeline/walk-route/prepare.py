#!/usr/bin/env python3
"""Turn an OSM extract into the walking graph build.ts writes as cells.

    work/venv/bin/python -I pipeline/walk-route/prepare.py work/osm/japan-latest.osm.pbf work/walk-jp
    work/venv/bin/python -I pipeline/walk-route/prepare.py work/osm/kanto-latest.osm.pbf work/walk-route --bbox=139.56,35.52,139.92,35.82

Keeps the ways a person may walk (with --bbox, those with a node inside it:
lon, lat, lon, lat), splits each at its graph vertices (its ends, and every
node another kept way shares), as scripts/bench/routing/prepare.py does in
kenro, and writes:

    nodes.tsv    id  lon  lat            (dense ids 0..N-1, in the order first met)
    edges.tsv    a  b  metres  flags     (one row per piece, walkable both ways;
                                         metres rounded up to the decimetre, so
                                         never shorter than the chord A* bounds by)
    source.json  the extract's name, size and sha256, for build.ts's metadata

and beside them, for the line and the names of the path a walk takes (read
by build.ts; little-endian, one entry per row of edges.tsv, in its order):

    pieces.u32   three numbers a piece: how many points it has between its
                 two ends, and its way's name and ref (lines of names.txt,
                 0 for none)
    points.i32   those points, piece after piece, in the way's order (from
                 the piece's a to its b): lon and lat in 1e-7°
    names.txt    the names and refs, a line each; line 0 is empty

`flags` is a bit set: 1 steps, 2 not for wheelchairs (wheelchair=no, or steps
without a ramp or wheelchair=yes), 4 indoor or underground (highway=corridor,
indoor=*, tunnel=* other than building_passage, a negative level or layer),
8 a platform.

It reads the extract twice: the ways, keeping their nodes' ids, then those
nodes alone (an id filter), for their points. The nodes are held in flat
arrays, not a dictionary a node, which for all of Japan would not fit in
memory, nor would the points of every node in the extract, buildings and all.
The points between a piece's ends are written straight from those arrays;
names are kept a way, not a node.

Needs pyosmium and numpy (pip install osmium numpy).
"""

import hashlib
import json
import os
import sys
from array import array

import numpy as np
import osmium

# highway values a person walks on. Motorways are left out; trunk roads in
# Japan mostly have pavements, mapped or not.
WALK = {
    "footway", "pedestrian", "steps", "path", "corridor", "living_street", "residential",
    "unclassified", "service", "tertiary", "tertiary_link", "secondary", "secondary_link",
    "primary", "primary_link", "trunk", "trunk_link", "track", "cycleway", "road",
    "platform", "elevator",
}
NO = {"no", "private"}
YES = {"yes", "designated", "permissive", "destination"}

STEPS, NO_WHEELCHAIR, INDOOR, PLATFORM = 1, 2, 4, 8
CHUNK = 4_000_000  # way nodes at a time, where a whole array of temporaries would not fit


def text(s):
    """A tag's value as one line of names.txt."""
    return s.replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()


def walkable(tags):
    hw = tags.get("highway")
    platform = tags.get("railway") == "platform" or tags.get("public_transport") == "platform"
    if hw not in WALK and not platform:
        return False
    foot = tags.get("foot")
    if foot in NO or foot == "use_sidepath":
        return False
    # 自動車専用道路: trunk roads closed to people on foot, often without foot=no.
    if tags.get("motorroad") == "yes" and foot not in YES:
        return False
    if tags.get("access") in NO and foot not in YES:
        return False
    return True


def negative(v):
    try:
        return any(float(p) < 0 for p in v.replace(",", ";").split(";") if p.strip())
    except ValueError:
        return False


def flags_of(tags):
    f = 0
    hw = tags.get("highway")
    if hw == "steps":
        f |= STEPS
        if not (tags.get("ramp:wheelchair") == "yes" or tags.get("wheelchair") == "yes"):
            f |= NO_WHEELCHAIR
    if tags.get("wheelchair") == "no":
        f |= NO_WHEELCHAIR
    if hw == "corridor" or "indoor" in tags and tags.get("indoor") != "no" \
            or tags.get("tunnel", "no") not in ("no", "building_passage") \
            or negative(tags.get("level", "")) or negative(tags.get("layer", "")):
        f |= INDOOR
    if hw == "platform" or tags.get("railway") == "platform" or tags.get("public_transport") == "platform":
        f |= PLATFORM
    return f


def metres(x1, y1, x2, y2):
    """Great-circle metres between points in degrees, as arrays."""
    p1, p2 = np.radians(y1), np.radians(y2)
    h = np.sin((p2 - p1) / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(np.radians(x2 - x1) / 2) ** 2
    return 2 * 6371008.8 * np.arcsin(np.sqrt(h))


def write_rows(path, fmt, columns, chunk=1_000_000):
    with open(path, "w") as f:
        for s in range(0, len(columns[0]), chunk):
            rows = zip(*(c[s:s + chunk].tolist() for c in columns))
            f.write("".join(fmt % r for r in rows))


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    bbox = next((tuple(map(float, a.split("=", 1)[1].split(","))) for a in sys.argv[1:] if a.startswith("--bbox=")), None)
    if len(args) != 2 or any(a.startswith("--") and not a.startswith("--bbox=") for a in sys.argv[1:]):
        sys.exit(__doc__)
    pbf, out = args
    os.makedirs(out, exist_ok=True)

    # The walkable ways' nodes, end to end, and where each way starts in them.
    refs, starts, flags = array("q"), array("q"), array("B")
    # Each way's name and ref, as their line of names.txt.
    names = {"": 0}
    name_of, ref_of = array("I"), array("I")
    ways = osmium.FileProcessor(pbf, osmium.osm.WAY) \
        .with_filter(osmium.filter.KeyFilter("highway", "railway", "public_transport"))
    for w in ways:
        tags = dict(w.tags)
        if not walkable(tags) or len(w.nodes) < 2:
            continue
        starts.append(len(refs))
        flags.append(flags_of(tags))
        for col, key in ((name_of, "name"), (ref_of, "ref")):
            v = text(tags.get(key, ""))
            col.append(names.setdefault(v, len(names)))
        refs.extend(n.ref for n in w.nodes)
    refs = np.frombuffer(refs, dtype=np.int64)
    starts = np.frombuffer(starts, dtype=np.int64)
    way_flags = np.frombuffer(flags, dtype=np.uint8)
    way_name = np.frombuffer(name_of, dtype=np.uint32)
    way_ref = np.frombuffer(ref_of, dtype=np.uint32)
    print(f"{len(starts)} ways, {len(refs)} way nodes", file=sys.stderr)

    # Their points (1e-7°), read for those nodes alone. From here a way node
    # is its node's place among node_ids (`at`, 32 bits), not the 64-bit id:
    # the same node, the same place, at half the memory.
    node_ids = np.unique(refs)
    assert len(node_ids) < 2**31, "more nodes than an int32 place holds"
    at = np.empty(len(refs), dtype=np.int32)
    for s in range(0, len(refs), CHUNK):
        at[s:s + CHUNK] = np.searchsorted(node_ids, refs[s:s + CHUNK])
    del refs
    nx = np.zeros(len(node_ids), dtype=np.int32)
    ny = np.zeros(len(node_ids), dtype=np.int32)
    found = np.zeros(len(node_ids), dtype=bool)
    nodes = osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(map(int, node_ids)))
    got_ids, got_x, got_y = array("q"), array("i"), array("i")
    for n in nodes:
        loc = n.location
        if loc.valid():
            got_ids.append(n.id)
            got_x.append(loc.x)
            got_y.append(loc.y)
    got_ids, got_x, got_y = (np.frombuffer(a, dtype=t) for a, t in ((got_ids, np.int64), (got_x, np.int32), (got_y, np.int32)))
    for s in range(0, len(got_ids), CHUNK):
        i = np.searchsorted(node_ids, got_ids[s:s + CHUNK])
        nx[i], ny[i], found[i] = got_x[s:s + CHUNK], got_y[s:s + CHUNK], True
    del got_ids, got_x, got_y, i, node_ids
    # Nodes the extract does not have (cut off at its edge) are left out of
    # their ways, and so are the ways left with fewer than two.
    ok = found[at]
    del found
    per_way = np.add.reduceat(ok, starts, dtype=np.int64)  # each way's nodes that are there
    at = at[ok]
    del ok
    keep = per_way >= 2
    if bbox:
        way_of = np.repeat(np.arange(len(starts), dtype=np.int32), per_way)
        x, y = nx[at] / 1e7, ny[at] / 1e7
        inside = (x >= bbox[0]) & (x <= bbox[2]) & (y >= bbox[1]) & (y <= bbox[3])
        keep &= np.bincount(way_of, weights=inside, minlength=len(starts)) > 0
        del x, y, inside, way_of
    # The kept ways' nodes stay in order, so each starts where the ones
    # before it end.
    at = at[np.repeat(keep, per_way)]
    way_flags, way_name, way_ref = way_flags[keep], way_name[keep], way_ref[keep]
    starts = np.concatenate(([0], np.cumsum(per_way[keep])[:-1]))
    del per_way, keep
    print(f"{len(starts)} ways kept, {len(at)} way nodes", file=sys.stderr)

    # A node is a vertex where a way ends or where it is used more than once.
    uses = np.zeros(int(at.max()) + 1, dtype=np.int32)
    for s in range(0, len(at), CHUNK):
        uses += np.bincount(at[s:s + CHUNK], minlength=len(uses)).astype(np.int32)
    vertex = (uses > 1)[at]
    del uses
    vertex[starts] = True
    vertex[np.append(starts[1:], len(at)) - 1] = True

    # The pieces: from each vertex to the next in the same way.
    seg = np.empty(len(at) - 1)
    for s in range(0, len(seg), CHUNK):
        e = min(s + CHUNK, len(seg))
        a, b = at[s:e], at[s + 1:e + 1]
        seg[s:e] = metres(nx[a] / 1e7, ny[a] / 1e7, nx[b] / 1e7, ny[b] / 1e7)
    seg[starts[1:] - 1] = 0  # no segment from one way's end to the next's start
    vpos = np.flatnonzero(vertex)
    del vertex
    way_of = np.searchsorted(starts, vpos, side="right") - 1
    same = way_of[:-1] == way_of[1:]
    a_pos, b_pos = vpos[:-1][same], vpos[1:][same]
    length = np.add.reduceat(seg, vpos[:-1])[same]
    del seg
    piece_way = way_of[:-1][same].astype(np.int32)
    del way_of, same
    # The nodes between a piece's ends are the way nodes that are not
    # vertices: every way starts and ends at one.
    interior = np.ones(len(at), dtype=bool)
    interior[vpos] = False
    del vpos
    keep = at[a_pos] != at[b_pos]
    if not keep.all():
        # A piece left out (from a vertex back to it) takes its nodes with it.
        # Pieces do not overlap, so the running sum is 1 inside one, else 0.
        d = np.zeros(len(at) + 1, dtype=np.int8)
        np.add.at(d, a_pos[~keep] + 1, 1)
        np.add.at(d, b_pos[~keep], -1)
        interior &= np.cumsum(d[:-1], dtype=np.int8) == 0
        del d
    a_pos, b_pos, length, piece_way = a_pos[keep], b_pos[keep], length[keep], piece_way[keep]
    del keep
    piece_flags = way_flags[piece_way]

    # The points between each piece's ends, in the order of the pieces.
    inside = b_pos - a_pos - 1
    assert int(inside.sum()) == int(np.count_nonzero(interior))
    with open(os.path.join(out, "points.i32"), "wb") as f:
        for s in range(0, len(at), CHUNK):
            n = at[s:s + CHUNK][interior[s:s + CHUNK]]
            xy = np.empty(2 * len(n), dtype="<i4")
            xy[0::2], xy[1::2] = nx[n], ny[n]
            xy.tofile(f)
    del interior
    pieces = np.empty((len(a_pos), 3), dtype="<u4")
    pieces[:, 0], pieces[:, 1], pieces[:, 2] = inside, way_name[piece_way], way_ref[piece_way]
    pieces.tofile(os.path.join(out, "pieces.u32"))
    del pieces, inside, piece_way, way_name, way_ref
    with open(os.path.join(out, "names.txt"), "w", encoding="utf-8") as f:
        f.write("".join(v + "\n" for v in names))
    print(f"{len(names) - 1} names and refs", file=sys.stderr)
    del names

    # Dense ids in the order the edges first meet them.
    ends = np.empty(2 * len(a_pos), dtype=np.int32)
    ends[0::2], ends[1::2] = at[a_pos], at[b_pos]
    del a_pos, b_pos
    uniq, first, inverse = np.unique(ends, return_index=True, return_inverse=True)
    order = np.argsort(first, kind="stable")
    rank = np.empty(len(uniq), dtype=np.int64)
    rank[order] = np.arange(len(uniq))
    ids = rank[inverse]
    node = uniq[order]
    del ends, uniq, inverse, first, order, rank, at

    decimetres = np.ceil(length * 10)
    write_rows(os.path.join(out, "edges.tsv"), "%d\t%d\t%.1f\t%d\n",
               [ids[0::2], ids[1::2], decimetres / 10, piece_flags])
    write_rows(os.path.join(out, "nodes.tsv"), "%d\t%.7f\t%.7f\n",
               [np.arange(len(node)), nx[node] / 1e7, ny[node] / 1e7])
    h = hashlib.sha256()
    with open(pbf, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    with open(os.path.join(out, "source.json"), "w") as fs:
        json.dump({"file": os.path.basename(pbf), "bytes": os.path.getsize(pbf), "sha256": h.hexdigest(), "bbox": bbox}, fs)
    print(f"{len(node)} vertices, {len(length)} edges", file=sys.stderr)


if __name__ == "__main__":
    main()
