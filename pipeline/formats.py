"""The format of each collection's files, and its version, as a manifest
states them (docs/files.md): `"whereabouts": {"format": …, "version": …}`.

A version is major.minor. The minor goes up for what a reader of the same
major may ignore (an attribute, a manifest key); the major for anything
else, a payload column added included, since readers tell the columns by
how many there are. packages/whereabouts refuses a major until it reads it
(FORMATS in packages/whereabouts/src/open.ts, the majors it reads): deploy
the reader of a new major, which reads the old one too, before the files.
Routing files say their versions in their own attributes (drive-route,
walk-route, …) and are not listed here.
"""

FORMATS = {
    "places": "1.0",
    "pois": "1.0",
    "jp-postal": "1.0",
    "jp-address": "1.0",
    "jp-reverse": "1.0",
}


def stamp(manifest, fmt):
    """The manifest, with the format of its files and that format's version."""
    manifest["whereabouts"] = {"format": fmt, "version": FORMATS[fmt]}
    return manifest
