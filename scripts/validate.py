#!/usr/bin/env python3
"""Check sources/, indexes/ and pipeline/routing.json against schema/ and the license policy
(docs/datasets.md). What CI runs; needs nothing beyond Python 3.

    python3 scripts/validate.py              everything but the network
    python3 scripts/validate.py --check-urls also that every fetch URL answers

The JSON Schema support here covers the keywords schema/ uses and refuses any
other, so a schema cannot silently ask for more than is checked.
"""

import argparse
import json
import pathlib
import re
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
ANNOTATIONS = {"$schema", "$id", "title", "description", "$defs"}
TYPES = {
    "object": dict,
    "array": list,
    "string": str,
    "boolean": bool,
    "integer": int,
    "number": (int, float),
}


def validate(value, schema, root, path="$"):
    """Errors, as strings; none means valid."""
    errors = []
    for key, rule in schema.items():
        if key in ANNOTATIONS:
            continue
        if key == "$ref":
            target = root
            for part in rule.removeprefix("#/").split("/"):
                target = target[part]
            errors += validate(value, target, root, path)
        elif key == "type":
            ok = isinstance(value, TYPES[rule]) and not (rule in ("integer", "number") and isinstance(value, bool))
            if not ok:
                return [f"{path}: expected {rule}"]
        elif key == "required":
            errors += [f"{path}: missing {k}" for k in rule if isinstance(value, dict) and k not in value]
        elif key == "properties":
            if isinstance(value, dict):
                for k, sub in rule.items():
                    if k in value:
                        errors += validate(value[k], sub, root, f"{path}.{k}")
        elif key == "additionalProperties":
            if isinstance(value, dict):
                extra = [k for k in value if k not in schema.get("properties", {})]
                if rule is False:
                    errors += [f"{path}: unexpected {k}" for k in extra]
                elif isinstance(rule, dict):
                    for k in extra:
                        errors += validate(value[k], rule, root, f"{path}.{k}")
        elif key == "items":
            if isinstance(value, list):
                for i, v in enumerate(value):
                    errors += validate(v, rule, root, f"{path}[{i}]")
        elif key == "enum":
            if value not in rule:
                errors.append(f"{path}: {value!r} is not one of {rule}")
        elif key == "const":
            if value != rule:
                errors.append(f"{path}: must be {rule!r}")
        elif key == "pattern":
            if isinstance(value, str) and not re.search(rule, value):
                errors.append(f"{path}: {value!r} does not match {rule}")
        elif key == "minLength":
            if isinstance(value, str) and len(value) < rule:
                errors.append(f"{path}: shorter than {rule}")
        elif key == "minItems":
            if isinstance(value, list) and len(value) < rule:
                errors.append(f"{path}: fewer than {rule} items")
        elif key == "uniqueItems":
            if rule and isinstance(value, list) and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
                errors.append(f"{path}: items repeat")
        elif key == "minimum":
            if isinstance(value, (int, float)) and value < rule:
                errors.append(f"{path}: below {rule}")
        elif key == "maximum":
            if isinstance(value, (int, float)) and value > rule:
                errors.append(f"{path}: above {rule}")
        elif key == "oneOf":
            if sum(not validate(value, sub, root, path) for sub in rule) != 1:
                errors.append(f"{path}: matches none, or more than one, of oneOf")
        else:
            raise SystemExit(f"schema keyword {key} is not supported by scripts/validate.py")
    return errors


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check-urls", action="store_true")
    args = parser.parse_args()

    schemas = {n: load(ROOT / "schema" / f"{n}.schema.json") for n in ("source", "record", "index")}
    families = load(ROOT / "schema" / "license-families.json")
    problems = []
    sources = {}

    for folder in sorted(p for p in (ROOT / "sources").iterdir() if p.is_dir()):
        where = folder.relative_to(ROOT)
        source = load(folder / "source.json")
        problems += [f"{where}/source.json {e}" for e in validate(source, schemas["source"], schemas["source"])]
        if source.get("id") != folder.name:
            problems.append(f"{where}/source.json: id {source.get('id')!r} is not the folder name")
        if not any(source.get("license") in ids for ids in families.values()):
            problems.append(f"{where}/source.json: license {source.get('license')} is in no accepted family; see EXCLUDED.md")
        for d in source.get("datasets", []):
            if not any(d.get("license") in ids for ids in families.values()):
                problems.append(f"{where}/source.json: dataset {d.get('dataset')} is {d.get('license')}, in no accepted family")
        # A postal or address source writes a corpus for pipeline/jp.py
        # (corpus.py) rather than records, and has no sample of them.
        corpus = set(source.get("kind", [])) <= {"postal", "address", "boundary"}
        # A road or path network is read whole by the routing build
        # (pipeline/routing.py), which writes no records of it.
        network = source.get("kind") == ["network"]
        script = "covering.py" if source.get("kind") == ["boundary"] else "corpus.py" if corpus else "normalize.py"
        for required in ("README.md", "fetch.py") + (() if network else (script,)):
            if not (folder / required).is_file():
                problems.append(f"{where}: {required} is missing")
        pdf = folder / "LICENSE.pdf"
        if not pdf.is_file() or pdf.read_bytes()[:5] != b"%PDF-":
            problems.append(f"{where}: LICENSE.pdf is missing or not a PDF")
        sample = folder / "sample.ndjson"
        # A source of names alone (kind names) writes records with no
        # place, under the ids of the source it names, and has no sample.
        if corpus or network or source.get("kind") == ["names"]:
            pass
        elif not sample.is_file():
            problems.append(f"{where}: sample.ndjson is missing")
        else:
            for n, line in enumerate(sample.read_text(encoding="utf-8").splitlines(), 1):
                record = json.loads(line)
                problems += [f"{where}/sample.ndjson:{n} {e}" for e in validate(record, schemas["record"], schemas["record"])]
                if not str(record.get("id", "")).startswith(f"{folder.name}:"):
                    problems.append(f"{where}/sample.ndjson:{n}: id does not start with {folder.name}:")
        sources[folder.name] = source

    for path in sorted((ROOT / "indexes").glob("*.json")):
        where = path.relative_to(ROOT)
        index = load(path)
        problems += [f"{where} {e}" for e in validate(index, schemas["index"], schemas["index"])]
        if index.get("id") != path.stem:
            problems.append(f"{where}: id {index.get('id')!r} is not the file name")
        allowed = families.get(index.get("license_family"), [])
        for s in index.get("sources", []):
            if s not in sources:
                problems.append(f"{where}: no source {s}")
            elif sources[s]["license"] not in allowed:
                # Sources under different license families never share an index file.
                problems.append(f"{where}: {s} is {sources[s]['license']}, outside the {index.get('license_family')} family")
            else:
                for d in sources[s].get("datasets", []):
                    if d["license"] not in allowed:
                        problems.append(f"{where}: {s} dataset {d['dataset']} is {d['license']}, outside the {index.get('license_family')} family")
        for s in index.get("anchors", []):
            if s not in sources:
                problems.append(f"{where}: no anchor source {s}")
        if index.get("payload") == "poi" and index.get("shard") != "country":
            problems.append(f"{where}: a POI index is built a file per country (\"shard\": \"country\")")
        if index.get("payload") == "poi":
            # The payload names a record's credits by code (pipeline/pois.py),
            # so every source has codes and no code is two sources'.
            owner = {}
            for s in index.get("sources", []):
                if s not in sources:
                    continue
                if not sources[s].get("datasets"):
                    problems.append(f"{where}: {s} lists no datasets with codes, which a POI index needs")
                for d in sources[s].get("datasets", []):
                    if owner.setdefault(d["code"], s) != s:
                        problems.append(f"{where}: code {d['code']} is both {owner[d['code']]}'s and {s}'s")
        if "stations" in index and index["stations"] not in index.get("sources", []):
            problems.append(f"{where}: stations {index['stations']} is not one of its sources")
        sup = index.get("supplements", [])
        if sup and index.get("sources", [])[-len(sup):] != sup:
            problems.append(f"{where}: supplements must be the last of its sources, in the same order")
        for f in index.get("facilities", []):
            if f not in index.get("sources", []):
                problems.append(f"{where}: facilities {f} is not one of its sources")

    # The routing files (pipeline/routing.json) by the same family rule.
    routing = load(ROOT / "pipeline" / "routing.json")
    for kind, d in routing.items():
        where = f"pipeline/routing.json {kind}"
        allowed = families.get(d.get("license_family"), [])
        if not allowed:
            problems.append(f"{where}: no license family {d.get('license_family')!r}")
        for s in d.get("sources", []):
            if s not in sources:
                problems.append(f"{where}: no source {s}")
                continue
            licensed = [(s, sources[s]["license"])]
            licensed += [(f"{s} dataset {x['dataset']}", x["license"]) for x in sources[s].get("datasets", [])]
            for what, lic in licensed:
                if lic not in allowed:
                    problems.append(f"{where}: {what} is {lic}, outside the {d.get('license_family')} family")
        if d.get("watch") not in d.get("sources", []):
            problems.append(f"{where}: watch {d.get('watch')} is not one of its sources")

    if args.check_urls:
        for s in sources.values():
            for url in s.get("fetch", []):
                try:
                    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "reearth-whereabouts-ci"})
                    with urllib.request.urlopen(req, timeout=30) as res:
                        if res.status >= 400:
                            problems.append(f"{s['id']}: {url} answered {res.status}")
                except Exception as e:  # noqa: BLE001 - any failure is the finding
                    problems.append(f"{s['id']}: {url} failed: {e}")

    for p in problems:
        print(p, file=sys.stderr)
    print(f"{len(sources)} source(s), {len(list((ROOT / 'indexes').glob('*.json')))} index definition(s), {len(problems)} problem(s)")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
