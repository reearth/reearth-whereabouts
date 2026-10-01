"""Continent shards, as v0 cut them: GeoNames' countryInfo.txt assigns every
country one continent (column 9), and a shard's region is its countries in
that file's order (MANIFEST.md §7). A record with no country, or one the table
does not list, is in no shard."""

CONTINENTS = ["AF", "AN", "AS", "EU", "NA", "OC", "SA"]


def continents(country_info):
    out = {c: [] for c in CONTINENTS}
    with open(country_info, encoding="utf-8") as f:
        for line in f:
            if line.startswith("#") or not line.strip():
                continue
            cols = line.rstrip("\n").split("\t")
            if len(cols) > 8 and cols[8] in out:
                out[cols[8]].append(cols[0])
    return out
