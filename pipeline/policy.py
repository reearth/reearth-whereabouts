"""Which of a record's names an index completes, and how it ranks the record.

This first policy indexes current names only. A colloquial name ("Big Apple",
"New York Van Java" for Jakarta) or a historic one ("Bombay", "Edo") would
complete a prefix to a place most people typing it do not mean, and a name
with an end date is historic whether or not it is flagged. Identifiers (IATA,
postal codes, ...) are not names; normalize puts them in `codes`.

Transliterations are indexed like any other name: they are how a place known
only by names in another script is found by typing Latin letters, and v0 had
them. A source that can tell a transliteration of an old name flags it as old
(sources/geonames/normalize.py does, as far as it can).
"""

# Characters that would break the corpus line (tab, newline) or the name-list
# separator (U+001F).
_BREAKS = str.maketrans({"\t": " ", "\n": " ", "\r": " ", "\x1f": " "})


def clean(s):
    return s.translate(_BREAKS).strip()


def current(name):
    return not (name.get("colloquial") or name.get("historic") or "to" in name)


def indexed_names(record):
    """Distinct current names to index, the display name first."""
    out, seen = [], set()
    for n in record["names"]:
        if not current(n):
            continue
        s = clean(n["name"])
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def rank(record, names):
    """The prior documents are numbered by, highest first: how many current
    names the place has (importance.names_count, which normalize counts by
    the same rule)."""
    return record.get("importance", {}).get("names_count", len(names))
