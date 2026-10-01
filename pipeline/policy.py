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

A place's names are in two documents (docs/datasets.md, "Ranking"): its main
names, at its own rank, and every other name, at a quarter of it. A completion
list is the first documents of a prefix, so a place found by the name it is
shown and known by outranks one found through a name in some other language
unless that one is four times as important: `ber` is Berlin and Bern before
Mount Everest, which is "Berg Everest" in Afrikaans.
"""

import math
import unicodedata

# Characters that would break the corpus line (tab, newline) or the name-list
# separator (U+001F).
_BREAKS = str.maketrans({"\t": " ", "\n": " ", "\r": " ", "\x1f": " "})

# The rank of a place's other names, as a share of its own.
OTHER_SHARE = 0.25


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


def _fold(s):
    """Case and accents folded, as a name is compared with the display name."""
    s = unicodedata.normalize("NFKD", s.casefold())
    return "".join(c for c in s if not unicodedata.combining(c))


def _lang(name):
    lang = name.get("lang")
    return lang.split("-")[0].lower() if lang else None


def languages(record):
    """The distinct languages a place has a current name in, transliterations
    aside."""
    return {_lang(n) for n in record["names"] if current(n) and n.get("lang") and not n.get("transliterated")}


def split_names(record, local=None):
    """(main, other) of indexed_names: main is the display name and the names
    equal to it once folded (its ASCII form), English names, abbreviations,
    and names in `local`, the first language of the place's country; other
    is the rest. The display name is first in main."""
    keys = {_fold(clean(record["name"]))}
    for n in record["names"]:
        lang = _lang(n)
        if current(n) and (lang == "en" or (local and lang == local) or n.get("abbreviation")):
            keys.add(_fold(clean(n["name"])))
    main, other = [], []
    for s in indexed_names(record):
        (main if _fold(s) in keys else other).append(s)
    return main, other


def rank(record):
    """The prior documents are numbered by, highest first, as an integer.

    The geometric mean of how many languages the place has a name in and how
    many distinct current names it has: languages alone favour villages that
    a bot labelled identically in 150 languages (Moshchena, Ukraine, 581
    people), names alone favour descriptive names that every language
    translates (Dome of the Rock, 112 names, ranked above Paris, 100), while a
    city whose name is the same everywhere has few (Berlin, 54 names in 90
    languages). Then 10 for every factor of ten of population above 10,000.
    The names count breaks ties among places with neither."""
    imp = record.get("importance", {})
    names = imp.get("names_count", 0)
    score = math.sqrt(len(languages(record)) * names)
    score += 10 * max(0.0, math.log10(1 + imp.get("population", 0)) - 4)
    return int(round(1000 * score)) + min(names, 999)


def other_rank(main_rank):
    return int(main_rank * OTHER_SHARE)
