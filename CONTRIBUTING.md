# Contributing

## Adding a source

The layout and the reasons for it are in [docs/datasets.md](docs/datasets.md).
`sources/geonames/` is a complete example.

1. Check the license against the [policy](docs/datasets.md#license-policy). If
   it is not accepted, add the source to [EXCLUDED.md](EXCLUDED.md) with the
   reason instead.
2. Add `sources/<id>/`:
   - `source.json`, following `schema/source.schema.json`.
   - `LICENSE.pdf`, the license page as it read when you checked it. Headless
     Chrome makes one:
     `chrome --headless --no-pdf-header-footer --print-to-pdf=LICENSE.pdf <url>`.
   - `README.md`: how the data is obtained, what `normalize` drops and why, and
     known gaps.
   - `fetch.py`: downloads into `work/<id>/` and writes `fetch.lock.json` with
     the URL, retrieval time, SHA-256 and size of every file.
   - `normalize.py`: writes `work/<id>/records.ndjson.gz`, one record per
     feature, following `schema/record.schema.json`. Keep a name's flags
     (colloquial, historic, ...) rather than dropping the name; the pipeline
     decides what an index uses.
   - `sample.ndjson`: a few records from `normalize`, which CI checks against
     the schema.
3. Run `python3 scripts/validate.py`, then `fetch.py` and `normalize.py`, and
   put the record count and two or three sample records in the pull request.
4. Optionally add the source to an index definition in `indexes/`. That can be
   a separate pull request by a maintainer.

Use Python 3 and its standard library, and stream: the inputs are gigabytes.

## Building an index

```sh
python3 sources/geonames/fetch.py --out work/geonames
python3 sources/geonames/normalize.py --dir work/geonames --out work/geonames/records.ndjson.gz
python3 pipeline/build.py indexes/places-world.json --out build/v1
```

`pipeline/build.py` downloads the mokuji CLI at the release
`pipeline/tools.json` pins, checked against its hash, or builds the release's
commit where the release has no binary for the platform, from a clone at
`../mokuji` (or `MOKUJI_REPO`), or from GitHub. `work/` and `build/` are not
in git.
