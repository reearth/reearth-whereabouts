// A file's own metadata (SPEC.md §6) as this package reads it: the `attrs`
// map that the pipeline writes its keys into (near_precisions, id_prefix,
// attribution.<code>, …). Internal; not exported from the package.

import type { CborValue, MokujiIndex } from "mokuji";

/** A CBOR map, as decoded. */
export type CborMap = { [key: string]: CborValue };

function isMap(value: CborValue | undefined): value is CborMap {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

/** The `attrs` of a file's metadata, or an empty map when it has none. */
export function attrsOf(index: MokujiIndex | null | undefined): CborMap {
  const meta = index?.meta;
  const attrs = isMap(meta) ? meta.attrs : undefined;
  return isMap(attrs) ? attrs : {};
}
