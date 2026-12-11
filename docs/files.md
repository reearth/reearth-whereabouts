# The files

What the files this repository publishes hold: how each is keyed, what its
documents say, what its metadata says, and what lists them. It is the
contract between the pipeline that writes them (`pipeline/`) and whatever
reads them: [@reearth/whereabouts](../packages/whereabouts/README.md), the
Worker, which runs it, and anything else built on
[mokuji](https://github.com/reearth/mokuji). How the files are made, and
from what, is [datasets.md](datasets.md); what the API answers from them is
[api.md](api.md).

Every file is a mokuji file (mokuji's `SPEC.md`): its terms, the documents
each term finds, each document's payload, and the file's metadata, its
tokenizer, its license, its attribution and its `attrs`. A collection's
files are listed by a manifest (mokuji's `MANIFEST.md`); the routing files
by a JSON of their own.

## Versions

A collection's manifest states the format of its files and its version:

```json
{
  "mokuji_manifest": "0.1",
  "generation": 2,
  "whereabouts": { "format": "jp-postal", "version": "1.0" },
  "segments": [ … ]
}
```

| Format | Collection | Version |
|---|---|---|
| `places` | places | 1.0 |
| `pois` | jp-pois | 1.0 |
| `jp-postal` | jp-postal | 1.0 |
| `jp-address` | jp-address | 1.0 |
| `jp-reverse` | jp-reverse | 1.0 |

A version is `major.minor`. The minor goes up for what a reader of the same
major may ignore: an attribute, or a key of the manifest. The major goes up
for anything else, a payload column added included: the readers tell a
file's columns by how many there are (below), so one more is read as
another layout. A reader refuses a format it does not know and a major
version it does not read (`checkFormat` in @reearth/whereabouts/open), and
ignores the minor. A reader of a new major reads the one before too, so
that it can be deployed before the files are, and the files rolled back
after.

A manifest written before formats were stated has no `whereabouts` key: it
is version 1.0 of its collection's format. A copy downloaded before then,
and a collection not built since, has such a manifest.

The routing files say their versions in their own attributes instead
(`drive-route: 2`, `walk-route: 3`, …, below). A reader refuses a drive
file of another version, and a walk file of an earlier one.

The versions are kept in `pipeline/formats.py`, which writes them, and in
`FORMATS` in `packages/whereabouts/src/open.ts`, which reads them.

## Manifests

A collection's manifest is a mokuji manifest: `mokuji_manifest`,
`generation` (each build writes its manifest anew, so it is the same from
one build to the next: the `label` below tells builds apart), and
`segments`, each with its `path`, relative to the manifest, `content_hash`
(`sha2-256:<hex>`), `length` and `region.countries`, the countries its
documents are in. A collection's documents are its
segments' documents: a query of the collection reads them all, or those of
the countries it is about.

Files read with the segments but not part of the collection are listed
under keys of their own, which other mokuji readers ignore. Each entry is
`{ path, content_hash, length }`, as a segment is:

| Key | Collection | What |
|---|---|---|
| `places_codes` | places | `{ <scheme>: entry }`: the places by a code, `iata` |
| `places_planet` | places | every place in one file |
| `places_countries` | places | `{ <CC>: entry }`: each country's places in a file of their own |
| `places_near` | places | the populated places by where they are |
| `pois_near` | jp-pois | `{ <CC>: entry }`, each also with `precisions` and `cover` (below) |
| `pois_stations` | jp-pois | a source id, not a file: the source whose records are stations |
| `jp_address_fuzzy` | jp-address | the addresses by their characters, for a query not spelt as the registry spells it |
| `jp_reverse_municipalities` | jp-reverse | the municipalities' and prefectures' areas |

A published manifest also has the inputs of its build, `build_inputs`
(`pois_inputs` for jp-pois): what it was built from, the commit and the
`label`, the date of the build, which is the folder its files are in
(`<label>/<path>`).

The routing files are listed by `routing/<id>-latest.json`:

```json
{
  "routing": "jp-walk",
  "license": "ODbL-1.0",
  "attribution": "© OpenStreetMap contributors",
  "files": [{ "path": "2026-12-11/jp-walk/walk.mokuji", "length": 317740028, "sha256": "<hex>" }, …],
  "build_inputs": { "osm-japan": "2026-12-10", "code": "…", "commit": "…", "label": "2026-12-11" }
}
```

A file there is known by its name (`walk.mokuji`, `drive-ch2.mokuji`, …),
and its `sha256` is the bare hex.

## Credits

Every file says its license (an SPDX expression) and its attribution in its
metadata. A collection's credits are its segments' and the files it reads
beside them; a POI file says each source's apart too (below). Each build
also writes `sources.lock.json`, every file read (and, for places and POIs,
the counts kept), and `attribution.json` beside its files.

## places

Place names of the world, from GeoNames.

**Files.** A segment for each continent with places (`AF.mokuji`,
`AS.mokuji`, …, each with its countries as its region), `planet.mokuji`,
`countries/<CC>.mokuji`, `iata.mokuji` and `near.mokuji`, all made with
the tokenizer `name-list`; a query is normalized with it.

**Terms.** A place's names, one term each (`name-list`: NFKC, lowercase,
white space as one space). A place has two documents: one with its main
names, at its rank, and one with its other names, at a quarter of it. A
place without other names has the first only. Documents are in order of
rank, highest first. In `iata.mokuji`, the terms are the airports' IATA
codes. In `near.mokuji`, the only term of a place is its geohash cell at
precision 5.

**Payload.** Columns separated by TAB:

| # | Column | |
|---|---|---|
| 0 | display | the name shown |
| 1 | lon | degrees |
| 2 | lat | degrees |
| 3 | population | or 0 |
| 4 | rank | an integer; higher first |
| 5 | id | `geonames:<id>`, given as `source` |
| 6 | labels | `<lang>:<name>` separated by U+001F; `<lang>:` alone is the display name. Langs: `ja`, `en`, `ko`, `zh-Hans`, `zh-Hant`, `fr`, `de`, `es` |
| 7 | wikidata | `Q<digits>`, or empty |

`planet.mokuji`, `iata.mokuji` and `near.mokuji` add the place's country
(ISO 3166-1 alpha-2) as a last column. A country's file does not: its key
in the manifest is the country.

A reader tells files of earlier builds by their number of columns: 5 (the
first), 6 (with the id), 7 (with the labels), 8 (with Wikidata); one more in
the files that add the country.

**Attributes.** `near.mokuji`: `near_precisions`, the precisions its cells
are looked up at, finest first (`5,4`), and `near_numbered_by`, the
precision its documents are in order of (`4`): the places in one coarse
cell are together, by rank. A reader refuses a near file without them, or
looked up at a cell coarser than it is in order of.

## pois

Points of interest of a country (jp-pois: Japan), from Overture Maps and
others.

**Files.** A segment for each country (`JP.mokuji`, with the country as its
region) and a near file for each (`JP.near.mokuji`, under `pois_near`).
Both are made with `name-list`.

**Terms.** As places': a POI's names, in two documents, the second with its
other names, its brand and the tails of its names from where their script
changes, which a query may start from. In the near
file, the terms are `<cell>:<name>`, for each cell of the POI at each of the
file's precisions and each of its names: `xn76u:東京タワー`. Its documents
are in order of the coarsest cell, then of rank.

`pois_near` gives each near file's `precisions` (`[5, 6]`) and its `cover`:
`{ precision: 3, cells: [...] }`, the cells at that precision it has POIs
in, so that a reader near none of them need not open it.

**Payload.** Columns separated by TAB:

| # | Column | |
|---|---|---|
| 0–6 | as places' | display, lon, lat, population (empty), rank, id, labels |
| 7 | category | as `category` of the API |
| 8 | city | the locality or region of its address |
| 9 | codes | which sources it is from: one character each (below) |
| 10 | lines | a station's lines: each its name and its operator with U+001E between, U+001F between lines |
| 11 | wikidata | `Q<digits>`, or empty |

An id of the first source (`overture-places:<uuid>`) is written as the
UUID's 16 bytes in unpadded base64url, 22 characters; the file's
`id_prefix` attribute is what goes before the UUID written out
(`overture-places:`). Any other id is written whole. A station is a record
of the source `pois_stations` names: its id starts with `<source>:`.

A reader tells files of earlier builds by their number of columns, as
places'; one with at least 10 has the category, the city and the codes.

**Attributes.** Both files: `id_prefix`; and for each source code `c` the
file has records of, `attribution.<c>` and `license.<c>`, and `notice.<c>`
where the source asks for a notice. An answer credits the sources of the
records it gives, by their codes. The near file also has `near_precisions`
(`5,6`) and `near_separator` (`:`).

| Code | Source |
|---|---|
| `o` | Overture Maps (with `m`, `s`, `p`, `k`, `r`, `d`, `b`, `f`, `a` for the datasets it gathers) |
| `n`, `j`, `g`, `e`, `c` | 国土数値情報 N02, S12, N03, P29, P05 |
| `x` | GeoNames |
| `q` | Wikidata |
| `w` | 厚生労働省's food business data |

`sources/<id>/source.json` gives each source's codes.

## jp-postal

Japan's postal codes, from 日本郵便.

**File.** `postal.mokuji`, made with `space-split`.

**Terms.** The code, 7 digits, and the address it is of, prefecture, city
and town run together, without the notes in （）.

**Payload.** `<code>|<address>`, the address with its notes.

## jp-address

Japan's addresses, from アドレス・ベース・レジストリ, with the 町丁目's census
areas.

**Files.** `town.mokuji`, made with `ja-address`, and, under
`jp_address_fuzzy`, `fuzzy.mokuji`, made with `ja-address-bigram`.

**Terms.** In `town.mokuji`, an address as the registry has it, its parts
run together (prefecture, county, city, ward, 大字・町, 丁目, 小字), and each
municipality's own. In `fuzzy.mokuji`, the same addresses, by the bigrams
of their characters.

**Payload.** `town.mokuji`:
`<lon>,<lat>|<level>|<municipality code>|<area codes>|<west>,<south>,<east>,<north>|<population>,<households>`.
`level` is `m` for a municipality's own record and `t` otherwise; the area
codes are the census areas' KEY_CODEs, separated by a space; the bounding
box, the population and the households are theirs. A municipality's own
record has no area codes, and its own box and counts. A field is empty
where nothing is linked: no census area, or, for the municipality code, no
municipality found.
`fuzzy.mokuji`: `<address as the registry spells it>|<lon>,<lat>`. A reader
looks the address up in `town.mokuji` for the rest.

**Attributes.** `town.mokuji`: the document attribute `pos_level`, where its
point is from (0: its own, 1: its 大字・町's, 2: its municipality's), and
`town-payload`, the fields of its payload. `fuzzy.mokuji`: the document
attribute `municipality`, 10 for a municipality and 0 otherwise, which a
search boosts.

## jp-reverse

The 町丁目 of Japan's census, by where they are, with their areas.

**Files.** `chome.mokuji` and, under `jp_reverse_municipalities`,
`municipality.mokuji`, both made with `space-split`.

**Terms.** In `chome.mokuji`, the geohash cells covering an area (at
precision 7 at most, and looked up at 5, 6 and 7), its name (prefecture, municipality and 町丁目 run together),
its addresses in the registry, and its KEY_CODE. In `municipality.mokuji`,
a municipality's or prefecture's name and its code (5 or 2 digits).

**Payload.** `<fields, separated by U+001F>|<rings>`. The rings are
separated by `;`; a ring's values by `,`, each an integer in units of the
file's scale: the first vertex from 0, each after it from the one before.
A ring's last vertex, the same as its first, is not written. The rings are
even-odd, holes included.

**Attributes.** `geometry`: `delta-int-1e5`, the rings' scale (10⁻⁵ degree);
`payload-fields`: the fields' names (`chome.mokuji`:
`KEY_CODE,PREF_NAME,MUNICIPALITY,S_NAME,LINKED_ADDRESS,MUNICIPALITY_CODE,POPULATION,HOUSEHOLDS`;
`municipality.mokuji`: `CODE,LEVEL,PREF_NAME,MUNICIPALITY,POPULATION,HOUSEHOLDS`);
`chome.mokuji` also `geohash-precisions`, `5,6,7`, the precisions a point is
looked up at. mokuji's `locate` reads them. A reader refuses a file without
them.

## jp-drive

Japan's roads for driving, from Overture Maps and OpenStreetMap: a graph,
its lines and its hierarchies, for `mokuji/routing`.

| File | Profile | Version attribute | What |
|---|---|---|---|
| `drive.mokuji` | `graph-cells` | `drive-route: 2` | the roads, in three levels of geohash cells |
| `drive-lines.mokuji` | `graph-lines` | `drive-lines: 2` | each edge's line and its road's names |
| `drive-ch2.mokuji` | `graph-ch` | `drive-ch: 7` | a hierarchy over levels 0 and 1, for drives on motorways |
| `drive-ch2-local.mokuji` | `graph-ch` | `drive-ch: 7` | the same off motorways |
| `drive-ch.mokuji`, `drive-ch-local.mokuji` | `graph-ch` | `drive-ch: 7` | the same over level 0 alone: a reader takes `drive-ch2*` where both are |

The lines and the hierarchies are bound to `drive.mokuji` (its digest and
length), and a reader refuses one bound to another.

**drive.mokuji.** Its roads are in three levels of geohash cells: 0,
motorways and trunk roads (and their links), in cells at precision 4; 1,
primary and secondary roads, at 5; 2, the rest, at 6. Each cell is a
document with the term `<level><cell>` (`0xn7`, `1xn76u`, `2xn76ur`).
A vertex's key is its document × 2²⁰ and its place in it. Its cost is
deciseconds; each edge also has its length in decimetres and its segment
for turn rules. A vertex's third number has its flags: 1, a car may start or
end there; 2, a dead end; 4, a car may start or end there off motorways.
An edge's motorway bits (`h`, `hb`) are 1, a motorway or its link; 2, a
自動車専用道路; 4, a toll road. The attributes: `geohash-precisions`,
`local-bits` (20), `level-starts`, `max-speed-mps-x1000` and
`max-speed-off-motorways-mps-x1000`. How the file is laid out, edge by edge,
is [pipeline/drive-route/README.md](../pipeline/drive-route/README.md).

**drive-lines.mokuji.** Each edge's line between its ends and its road:
`[name, junction at its start, the junction's kind, junction at its end,
its kind, then the name, network and ref of each route it is part of]`,
null for none. A junction's kind is `signals`, `motorway_junction` or
`junction`.

**Hierarchies.** Shortcuts over `drive.mokuji`'s levels; `motorways: false`
in the attributes of one off motorways, with the weights it was made with
(`avoid-bits`, `penalty-bits`, `penalty`), which a search near the ends has
to use too.

## jp-walk

Japan's paths for walking, from OpenStreetMap.

| File | Profile | Version attribute | What |
|---|---|---|---|
| `walk.mokuji` | `graph-cells` | `walk-route: 3` | the paths, in geohash cells |
| `walk-lines.mokuji` | `graph-lines` | `walk-lines: 2` | each edge's line and its path's name |

**walk.mokuji.** A cell is a document: a precision-5 cell where it has few
vertices, its precision-6 cells where it has many, each with the term
`0<cell>`. A vertex's key is its document × 2¹⁶ and its place in it. Its
cost is decimetres, steps weighed at one and a half times their length. A
vertex's third number has its flags: 1, a walk may start or end there; 2,
the same in a wheelchair. An edge's flags: 1, steps; 2, not for a
wheelchair; 4, indoors. The attributes: `geohash-precision` (6) and
`coarse-precision` (5).
[pipeline/walk-route/README.md](../pipeline/walk-route/README.md) has the
rest.

**walk-lines.mokuji.** Each edge's line and its path: `[name, ref]`.
