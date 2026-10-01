<!-- For a pull request that adds or changes a source. Delete otherwise. -->

## Source

- id:
- License (SPDX), and where the producer states it:
- License family (`permissive` or `odbl`):

## Checklist

- [ ] The license is accepted by the policy in `docs/datasets.md`. If it is not, the source is added to `EXCLUDED.md` instead.
- [ ] `sources/<id>/` has `source.json`, `LICENSE.pdf`, `README.md`, `fetch.py`, `normalize.py` and `sample.ndjson`.
- [ ] `python3 scripts/validate.py` passes.
- [ ] `fetch.py` and `normalize.py` were run locally.

## Run

<!-- The record count and the fetch.lock.json entries (url, sha256, bytes). -->

## Sample records

<!-- Two or three records from normalize, one per line. -->
