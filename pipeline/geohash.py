"""Geohash cells, as packages/whereabouts/src/geohash.ts computes them.

A cell is a string whose prefixes are the cells that contain it (`xn76u`
holds `xn76ur`), in the base32 alphabet without a, i, l and o. The near
index (pipeline/pois.py, "near") keys a POI's names by the cell it is in, so
the cell has to be the same here and in the Worker, to the last bit: both
encode by halving the interval, longitude first, never by floating-point
division.
"""

ALPHABET = "0123456789bcdefghjkmnpqrstuvwxyz"


def encode(lat, lon, precision):
    """The cell of `precision` characters that holds (lat, lon). A point on a
    boundary is in the cell to its north and east, as the halving puts it."""
    lat_lo, lat_hi = -90.0, 90.0
    lon_lo, lon_hi = -180.0, 180.0
    out = []
    bits = 0
    value = 0
    even = True
    while len(out) < precision:
        if even:
            mid = (lon_lo + lon_hi) / 2
            if lon >= mid:
                value = value * 2 + 1
                lon_lo = mid
            else:
                value *= 2
                lon_hi = mid
        else:
            mid = (lat_lo + lat_hi) / 2
            if lat >= mid:
                value = value * 2 + 1
                lat_lo = mid
            else:
                value *= 2
                lat_hi = mid
        even = not even
        bits += 1
        if bits == 5:
            out.append(ALPHABET[value])
            bits = 0
            value = 0
    return "".join(out)
