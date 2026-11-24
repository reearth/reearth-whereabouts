#!/usr/bin/env node
// Download Re:Earth Places' collections, to search them offline.
//
//   curl -sO https://places.reearth.land/download.mjs
//   node download.mjs jp-address jp-postal     # some collections
//   node download.mjs all                      # every one (about 2 GB)
//   node download.mjs --out places-data --base https://places.reearth.land jp-reverse
//
// Node 18 or later, nothing to install. For each collection the catalog
// (/v1/datasets) lists, its manifest and every file the manifest names are
// saved as the bucket has them, <out>/<id>/manifest.json beside the dated
// folder it points into, and each file is checked against the length and
// SHA-256 the catalog gives. Run it again to update: a file already there
// with the right hash is kept, and the dated folders the manifest no longer
// points into are removed. <out>/catalog.json is the catalog with each
// manifest's URL made relative to <out>, so the copy describes itself.
//
// The files are read with mokuji (npm `mokuji`), offline as online; each
// collection's `query` in the catalog says how it is asked. The same script
// is in reearth/reearth-places as scripts/download.mjs, and the Worker
// serves that file at /download.mjs.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const base = option("base", "https://places.reearth.land").replace(/\/$/, "");
const out = option("out", "places-data");
if (!args.length || args.includes("--help") || args.includes("-h")) {
  console.log("usage: node download.mjs [--out DIR] [--base URL] <dataset ...|all>");
  process.exit(args.length ? 0 : 2);
}

const catalog = await json(`${base}/v1/datasets`);
const ids = args.includes("all") ? catalog.datasets.map((d) => d.id) : args;
const unknown = ids.filter((id) => !catalog.datasets.some((d) => d.id === id));
if (unknown.length) {
  console.error(`no dataset ${unknown.join(", ")}; the catalog has ${catalog.datasets.map((d) => d.id).join(", ")}`);
  process.exit(2);
}

for (const id of ids) {
  const d = catalog.datasets.find((x) => x.id === id);
  const manifestUrl = new URL(d.manifest, `${base}/`);
  const manifest = await json(manifestUrl);
  const dir = join(out, id);
  const total = d.files.reduce((n, f) => n + f.length, 0);
  console.log(`${id}: ${d.files.length} file(s), ${mb(total)} (built ${d.built ?? "?"})`);
  const kept = new Set();
  for (const f of d.files) {
    // The file's path relative to its manifest, as the manifest names it.
    const path = relative(dirname(manifestUrl.pathname), new URL(f.url, `${base}/`).pathname).split("/").join(sep);
    const target = join(dir, path);
    kept.add(path.split(sep)[0]);
    if (await matches(target, f)) {
      console.log(`  ${path}: up to date`);
      continue;
    }
    await fetchTo(new URL(f.url, `${base}/`), target, f);
    console.log(`  ${path}: ${mb(f.length)}`);
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  // Dated folders this manifest no longer points into: an older build.
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !kept.has(entry.name)) {
      await rm(join(dir, entry.name), { recursive: true, force: true });
      console.log(`  removed ${entry.name}/, no longer served`);
    }
  }
}

// The catalog, its manifests pointing at the copies: these collections'
// entries, and those of the ones a former run kept here.
await mkdir(out, { recursive: true });
let before = [];
try {
  before = JSON.parse(await readFile(join(out, "catalog.json"), "utf8")).datasets ?? [];
} catch {
  // no copy yet
}
const local = {
  ...catalog,
  datasets: catalog.datasets
    .filter((d) => ids.includes(d.id) || before.some((b) => b.id === d.id))
    .map((d) => (ids.includes(d.id) ? { ...d, manifest: `${d.id}/manifest.json` } : before.find((b) => b.id === d.id))),
};
await writeFile(join(out, "catalog.json"), JSON.stringify(local, null, 2) + "\n");
console.log(`done: ${out}/catalog.json`);

async function json(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

function mb(n) {
  return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
}

async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return `sha2-256:${hash.digest("hex")}`;
}

/** Whether `target` is the file the catalog lists, by length and hash. */
async function matches(target, f) {
  try {
    if ((await stat(target)).size !== f.length) return false;
  } catch {
    return false;
  }
  return !f.content_hash || (await sha256(target)) === f.content_hash;
}

/** The file at `url` saved to `target`, through a .part file, and checked. */
async function fetchTo(url, target, f) {
  await mkdir(dirname(target), { recursive: true });
  const part = `${target}.part`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
  const size = (await stat(part)).size;
  if (size !== f.length) throw new Error(`${url}: ${size} bytes, not the ${f.length} the catalog gives`);
  if (f.content_hash && (await sha256(part)) !== f.content_hash) throw new Error(`${url}: its SHA-256 is not the catalog's`);
  await rename(part, target);
}
