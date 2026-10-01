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
import pathlib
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


# The languages a place's name is given in, beside its display name, for a
# reader to show instead (the payload's labels column; docs/datasets.md).
LABEL_LANGS = ("ja", "en", "ko", "zh-Hans", "zh-Hant", "fr", "de", "es")

# Regions whose Chinese is written in one script, for a name that mixes both.
_HANS_REGIONS = {"CN", "SG", "MY"}
_HANT_REGIONS = {"TW", "HK", "MO"}


def _tag(lang):
    """(language, script, region) of a BCP 47 tag, as GeoNames writes them:
    `zh`, `zh-Hant`, `zh-TW`, `de-CH`, `zh-Latn-pinyin`."""
    parts = lang.split("-")
    script = region = None
    for p in parts[1:]:
        if len(p) == 4 and p.isalpha():
            script = p.title()
        elif (len(p) == 2 and p.isalpha()) or (len(p) == 3 and p.isdigit()):
            region = p.upper()
    return parts[0].lower(), script, region


def _load_zh():
    sets = {}
    with open(pathlib.Path(__file__).resolve().parent / "zh_script.txt", encoding="utf-8") as f:
        for line in f:
            if not line.startswith("#") and "\t" in line:
                key, chars = line.rstrip("\n").split("\t")
                sets[key] = frozenset(chars)
    return sets["hans"], sets["hant"]


_HANS, _HANT = _load_zh()


def _han(c):
    return "\u3400" <= c <= "\u4dbf" or "\u4e00" <= c <= "\u9fff" or "\uf900" <= c <= "\ufaff"


def zh_script(name, hint=None):
    """"Hans", "Hant", "both" or None for a Chinese name, by its characters
    (pipeline/zh_script.txt): only simplified-only characters is Hans, only
    traditional-only ones Hant, neither (北京, 巴黎) both, since it is written
    the same in either. A name with both kinds goes by `hint`, the script its
    tag gives (zh-Hans, zh-CN, ...), else by the majority; a tie is None, as
    is a name with no Han character."""
    if not any(_han(c) for c in name):
        return None
    s = sum(c in _HANS for c in name)
    t = sum(c in _HANT for c in name)
    if not s and not t:
        return "both"
    if not t:
        return "Hans"
    if not s:
        return "Hant"
    return hint or ("Hans" if s > t else "Hant" if t > s else None)


def _in_script(s, lang):
    """Whether a name tagged `lang` is written in that language's script.
    GeoNames tags some romanizations `ja` ("Tōkyō Kokusai Kūkō" for Haneda) or
    `ko`, which show nothing the display name does not: a `ja` label has kana
    or kanji, a `ko` one Hangul. A `fr`, `de` or `es` label has Latin letters
    only, so a name in another script tagged so by mistake is not one; a
    romanization in Latin letters cannot be told from a French name, and is
    mostly the display name anyway."""
    if lang == "ja":
        return any("\u3040" <= c <= "\u30ff" or _han(c) for c in s)
    if lang == "ko":
        return any("\uac00" <= c <= "\ud7a3" or "\u1100" <= c <= "\u11ff" or "\u3130" <= c <= "\u318f" for c in s)
    if lang in ("fr", "de", "es", "en"):
        return all(not c.isalpha() or unicodedata.name(c, "").startswith("LATIN") for c in s)
    return True


def label(record, lang):
    """The name to show a place by in `lang`, or None: among its current names
    in that language, leaving out readings, transliterations and
    abbreviations, the preferred one first, then a short one, then one tagged
    with no region (`de` before `de-CH`), then the first. Short wins the tie
    because GeoNames' short name is the one in everyday use: "Tokyo" beside
    "Tokyo Metropolis".

    For `zh-Hans` and `zh-Hant` the names are those tagged `zh` with any
    script or region but Latin, in that script by zh_script, or written the
    same in both; within a rank, one in that very script before one in both."""
    want, want_script, _ = _tag(lang)
    best = None
    for i, n in enumerate(record["names"]):
        if not n.get("lang") or not current(n):
            continue
        if n.get("reading") or n.get("transliterated") or n.get("abbreviation"):
            continue
        base, script, region = _tag(n["lang"])
        if base != want:
            continue
        s = clean(n["name"])
        if not s:
            continue
        either = False
        if want == "zh":
            if script == "Latn":
                continue
            hint = script if script in ("Hans", "Hant") else (
                "Hans" if region in _HANS_REGIONS else "Hant" if region in _HANT_REGIONS else None)
            found = zh_script(s, hint)
            if found not in (want_script, "both"):
                continue
            either = found == "both"
        elif script or not _in_script(s, want):
            continue
        key = (not n.get("preferred"), not n.get("short"), either, region is not None, i)
        if best is None or key < best[0]:
            best = (key, s)
    return best[1] if best else None


def labels(record):
    """The labels column: `lang:name` for every LABEL_LANGS language the place
    has a name in, U+001F separated, and `lang:` alone when that name is the
    display name, so a reader knows the display name is right in `lang`
    without it being written twice. When the zh-Hans and zh-Hant names are the
    same (北京, 巴黎: written alike in both scripts), they are one pair, `zh:`,
    in zh-Hans's place; files before v4 never have a `zh` pair."""
    display = clean(record["name"])
    found = {lang: label(record, lang) for lang in LABEL_LANGS}
    same_zh = found["zh-Hans"] is not None and found["zh-Hans"] == found["zh-Hant"]
    out = []
    for lang in LABEL_LANGS:
        s = found[lang]
        if s is None or (same_zh and lang == "zh-Hant"):
            continue
        key = "zh" if same_zh and lang == "zh-Hans" else lang
        out.append(f"{key}:" + ("" if s == display else s))
    return "\x1f".join(out)
