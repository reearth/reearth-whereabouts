import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker, { acceptLanguage, langOf, mergeTypes } from "../src/index.ts";
import { forgetIsolate, parsePlace, poiCredits, resolveKey } from "../src/dataset.ts";
import { expandId, nearCovers, nearKeys, spreadStations } from "@reearth/whereabouts/internal/complete";
import { cellSize, cellsAround, encode } from "@reearth/whereabouts/internal/geohash";
import { DATASETS } from "../src/catalog.ts";
import { recordDemand, recordedPrefix } from "../src/demand.ts";
import { als, CHUNK, newStats, parseRange, readRange, remember } from "../src/read.ts";
import { chomeReading, postalDigits } from "@reearth/whereabouts/internal/jp";
import { nearby, nearbyFile } from "@reearth/whereabouts/internal/nearby";
import { checkFormat } from "@reearth/whereabouts/internal/open";
import type { Dataset } from "@reearth/whereabouts/internal/complete";
import operations from "./operations.snapshot.tsv?raw";
import openapiText from "../docs/openapi.json?raw";
import { MokujiIndex } from "mokuji";
import { routeService, settleRoutes, uploadRouting } from "./route-files.ts";

// An answer as the tests read it: field by field, as a client would, each
// endpoint's own shape (src/index.ts, src/jp.ts, src/catalog.ts). The
// assertions check the shape; typing each answer here would only restate it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = any;

// The bindings vitest.config.ts adds for the tests: the fixtures' bytes, and
// the warm secret.
interface Fixtures {
  FIXTURE_MANIFEST: ArrayBuffer;
  FIXTURE_EAST: ArrayBuffer;
  FIXTURE_WEST: ArrayBuffer;
  FIXTURE_IATA: ArrayBuffer;
  FIXTURE_PLANET: ArrayBuffer;
  FIXTURE_NEAR: ArrayBuffer;
  FIXTURE_COUNTRY_JP: ArrayBuffer;
  FIXTURE_POIS_MANIFEST: ArrayBuffer;
  FIXTURE_POIS_JP: ArrayBuffer;
  FIXTURE_POIS_JP_NEAR: ArrayBuffer;
  FIXTURE_JP_POSTAL_MANIFEST: ArrayBuffer;
  FIXTURE_JP_POSTAL: ArrayBuffer;
  FIXTURE_JP_ADDRESS_MANIFEST: ArrayBuffer;
  FIXTURE_JP_ADDRESS: ArrayBuffer;
  FIXTURE_JP_ADDRESS_FUZZY: ArrayBuffer;
  FIXTURE_JP_REVERSE_MANIFEST: ArrayBuffer;
  FIXTURE_JP_REVERSE: ArrayBuffer;
  FIXTURE_JP_MUNICIPALITY: ArrayBuffer;
  FIXTURE_LEGACY_EAST: ArrayBuffer;
  WARM_SECRET: string;
}
// ROUTE is the route Worker run here (route-files.ts), not vitest.config.ts's stand-in.
const env = { ...workerEnv, ROUTE: routeService() } as Env & Fixtures;

/** The Worker's bindings with other values, as the tests point it at other
 * manifests or a fake demand dataset (Env types each manifest variable as
 * the one wrangler.jsonc gives). */
const envWith = (changes: Record<string, unknown>) => ({ ...env, ...changes }) as Env;

// Three chunks and a bit, with every byte telling where it is.
const BLOB_SIZE = 3 * CHUNK + 1234;
const blob = Uint8Array.from({ length: BLOB_SIZE }, (_, i) => (i * 7 + (i >> 8)) & 0xff);

beforeAll(async () => {
  await env.reearth_places.put("fixtures/manifest.json", env.FIXTURE_MANIFEST);
  await env.reearth_places.put("fixtures/east.mokuji", env.FIXTURE_EAST);
  await env.reearth_places.put("fixtures/west.mokuji", env.FIXTURE_WEST);
  await env.reearth_places.put("fixtures/iata.mokuji", env.FIXTURE_IATA);
  await env.reearth_places.put("fixtures/planet.mokuji", env.FIXTURE_PLANET);
  await env.reearth_places.put("fixtures/countries/JP.mokuji", env.FIXTURE_COUNTRY_JP);
  await env.reearth_places.put("fixtures/near.mokuji", env.FIXTURE_NEAR);
  await env.reearth_places.put("fixtures/pois/manifest.json", env.FIXTURE_POIS_MANIFEST);
  await env.reearth_places.put("fixtures/pois/JP.mokuji", env.FIXTURE_POIS_JP);
  await env.reearth_places.put("fixtures/pois/JP.near.mokuji", env.FIXTURE_POIS_JP_NEAR);
  await env.reearth_places.put("fixtures/jp/postal.manifest.json", env.FIXTURE_JP_POSTAL_MANIFEST);
  await env.reearth_places.put("fixtures/jp/postal.mokuji", env.FIXTURE_JP_POSTAL);
  await env.reearth_places.put("fixtures/jp/address.manifest.json", env.FIXTURE_JP_ADDRESS_MANIFEST);
  await env.reearth_places.put("fixtures/jp/address.mokuji", env.FIXTURE_JP_ADDRESS);
  await env.reearth_places.put("fixtures/jp/fuzzy.mokuji", env.FIXTURE_JP_ADDRESS_FUZZY);
  await env.reearth_places.put("fixtures/jp/reverse.manifest.json", env.FIXTURE_JP_REVERSE_MANIFEST);
  await env.reearth_places.put("fixtures/jp/reverse.mokuji", env.FIXTURE_JP_REVERSE);
  await env.reearth_places.put("fixtures/jp/municipality.mokuji", env.FIXTURE_JP_MUNICIPALITY);
  await env.reearth_places.put("fixtures/blob.bin", blob);
  // /v1/jp-route's probe below walks over them, and the catalog lists them.
  await uploadRouting("drive");
  await uploadRouting("walk");
});

/** A request as the edge hands it to the Worker. */
const request = (url: string, init?: RequestInit<IncomingRequestCfProperties>) => new Request<unknown, IncomingRequestCfProperties>(url, init);

async function call(path: string, init?: RequestInit<IncomingRequestCfProperties>) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request(`https://whereabouts.test${path}`, init), env, ctx);
  // Let the chunk cache writes land before the next request.
  await waitOnExecutionContext(ctx);
  await settleRoutes();
  return res;
}

function timing(res: Response, name: string) {
  const m = new RegExp(`${name};desc="(\\w+)"`).exec(res.headers.get("Server-Timing") ?? "");
  return m ? (/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]) : null;
}

const NO_CACHE = { headers: { "Cache-Control": "no-cache" } };

// What a published copy exports (packages/whereabouts/src/index.ts and
// route.ts): a name added or taken away here is a change to the package's API.
describe("the package's exports", () => {
  it("are these, and no others", async () => {
    expect(Object.keys(await import("@reearth/whereabouts")).sort()).toEqual([
      "FORMATS", "address", "checkFormat", "complete", "connect", "credits", "nearby", "openManifest", "poiCredits", "postal", "reverse",
      "reverseArea", "withFile",
    ]);
    expect(Object.keys(await import("@reearth/whereabouts/route")).sort()).toEqual([
      "driveOver", "instructions", "openDrive", "openHierarchy", "openWalk", "readCore", "walkOver",
    ]);
  });
});

describe("checkFormat", () => {
  it("reads a manifest of a format it knows, of its major version, or of none stated", () => {
    expect(() => checkFormat({ whereabouts: { format: "pois", version: "1.0" } })).not.toThrow();
    expect(() => checkFormat({ whereabouts: { format: "jp-reverse", version: "1.7" } })).not.toThrow();
    expect(() => checkFormat({})).not.toThrow();
  });
  it("refuses another major version, a format it does not know, and a version that is not major.minor", () => {
    expect(() => checkFormat({ whereabouts: { format: "pois", version: "2.0" } })).toThrow("this package reads pois 1.x");
    expect(() => checkFormat({ whereabouts: { format: "us-address", version: "1.0" } })).toThrow("does not read");
    expect(() => checkFormat({ whereabouts: { format: "pois", version: "1" } })).toThrow("major.minor");
    expect(() => checkFormat({ whereabouts: "pois" })).toThrow("major.minor");
    expect(() => checkFormat({ whereabouts: { format: "constructor", version: "1.0" } })).toThrow("does not read");
  });
});

describe("a file from the CLI before 0.1.0", () => {
  // Production serves files the old CLI wrote until each is rebuilt, and
  // rolling back serves them again: the reader has to keep reading them.
  it("answers as the same file rebuilt does", async () => {
    const legacy = await MokujiIndex.open(new Blob([env.FIXTURE_LEGACY_EAST]));
    const rebuilt = await MokujiIndex.open(new Blob([env.FIXTURE_EAST]));
    expect(legacy.numDocs).toBe(rebuilt.numDocs);
    for (const typed of ["tokyo", "honsh", "akashi"]) {
      const [a, b] = await Promise.all([legacy.complete(typed, 10), rebuilt.complete(typed, 10)]);
      expect(a.payloads.length).toBeGreaterThan(0);
      // east.tsv has had v4's wikidata column, after the seven the old
      // file has, since that file was written.
      expect(a.payloads).toEqual(b.payloads.map((p) => p.split("\t").slice(0, 7).join("\t")));
    }
  });
});

describe("parseRange", () => {
  it("reads the three forms", () => {
    expect(parseRange("bytes=0-9", 100)).toEqual([0, 9]);
    expect(parseRange("bytes=90-", 100)).toEqual([90, 99]);
    expect(parseRange("bytes=-10", 100)).toEqual([90, 99]);
    expect(parseRange("bytes=-500", 100)).toEqual([0, 99]);
    expect(parseRange("bytes=50-500", 100)).toEqual([50, 99]);
  });
  it("says null when nothing can be served", () => {
    expect(parseRange("bytes=100-", 100)).toBeNull();
    expect(parseRange("bytes=20-10", 100)).toBeNull();
    expect(parseRange("bytes=-0", 100)).toBeNull();
  });
  it("ignores what it does not understand", () => {
    expect(parseRange("bytes=0-1,5-6", 100)).toBeUndefined();
    expect(parseRange("items=0-1", 100)).toBeUndefined();
    expect(parseRange("bytes=-", 100)).toBeUndefined();
  });
});

describe("remember", () => {
  it("shares a settled promise between requests, and never a pending one", async () => {
    const map = new Map();
    const a = { stats: newStats(), ctx: createExecutionContext() };
    const b = { stats: newStats(), ctx: createExecutionContext() };
    // A's promise never settles, as when A ends first and the runtime drops it.
    const stuck = als.run(a, () => remember(map, "k", () => new Promise(() => {})));
    expect(als.run(a, () => remember(map, "k", () => Promise.resolve("again")))).toBe(stuck);
    const mine = als.run(b, () => remember(map, "k", () => Promise.resolve("b")));
    expect(mine).not.toBe(stuck);
    expect(await mine).toBe("b");
    await Promise.resolve();
    // Settled, B's is everyone's.
    expect(als.run(a, () => remember(map, "k", () => Promise.resolve("x")))).toBe(mine);
  });
});

describe("readRange", () => {
  // An object of 24 chunks, each byte of its chunk's number and place, and a
  // bucket that notes the chunks each R2 GET is asked for.
  const size = 24 * CHUNK;
  const object = (chunks: number) => Uint8Array.from({ length: chunks * CHUNK }, (_, i) => (Math.floor(i / CHUNK) * 7 + i) & 0xff);
  const bytes = object(24);
  const slice = (start: number, end: number) => bytes.slice(start, end + 1);
  async function bucket(key: string, chunks = 24) {
    await env.reearth_places.put(key, object(chunks));
    const asked: [number, number][] = [];
    const get = (k: string, o?: R2GetOptions) => {
      const r = o?.range as { offset: number; length: number } | undefined;
      if (r) asked.push([r.offset / CHUNK, (r.offset + r.length) / CHUNK - 1]);
      return env.reearth_places.get(k, o);
    };
    return { asked, env: { reearth_places: { get } as unknown as R2Bucket } };
  }
  const request = () => ({ stats: newStats(), ctx: createExecutionContext() });

  it("reads the chunks a request's reads miss in one turn in runs, one R2 GET each, across a few chunks no read wants", async () => {
    const key = `fixtures/read/${crypto.randomUUID()}`;
    const { asked, env: e } = await bucket(key);
    const meta = { size, etag: "v1" };
    const a = request();
    const got = await als.run(a, () =>
      Promise.all([
        readRange(e, key, meta, 10, 2 * CHUNK + 5),
        readRange(e, key, meta, 5 * CHUNK + 1, 5 * CHUNK + 9),
        readRange(e, key, meta, 2 * CHUNK + 3, 2 * CHUNK + 4),
        readRange(e, key, meta, 20 * CHUNK, size - 1),
      ])
    );
    expect(got).toEqual([slice(10, 2 * CHUNK + 5), slice(5 * CHUNK + 1, 5 * CHUNK + 9), slice(2 * CHUNK + 3, 2 * CHUNK + 4), slice(20 * CHUNK, size - 1)]);
    // Chunks 0 to 2 and 5, across 3 and 4; and 20 to 23, apart.
    expect(asked).toEqual([[0, 5], [20, 23]]);
    expect(a.stats).toMatchObject({ misses: 8, hits: 1, r2reads: 2 });
    // A chunk read across, wanted later in the request, is not read again.
    expect(await als.run(a, () => readRange(e, key, meta, 4 * CHUNK, 4 * CHUNK + 1))).toEqual(slice(4 * CHUNK, 4 * CHUNK + 1));
    expect(asked).toHaveLength(2);
    await waitOnExecutionContext(a.ctx);

    // Another request finds in the cache the chunks read for a read, the one
    // read across and asked for later among them, and reads the other from R2.
    const b = request();
    expect(await als.run(b, () => readRange(e, key, meta, 2 * CHUNK, 4 * CHUNK))).toEqual(slice(2 * CHUNK, 4 * CHUNK));
    expect(asked.slice(2)).toEqual([[3, 3]]);
    expect(b.stats).toMatchObject({ misses: 1, hits: 2, r2reads: 1 });
  });

  it("reads across 8 chunks no read wants at most, and 64 chunks in one GET at most", async () => {
    const key = `fixtures/read/${crypto.randomUUID()}`;
    const { asked, env: e } = await bucket(key, 70);
    const meta = { size: 70 * CHUNK, etag: "v1" };
    const a = request();
    const got = await als.run(a, () =>
      Promise.all([readRange(e, key, meta, 0, 0), readRange(e, key, meta, 10 * CHUNK, 10 * CHUNK), readRange(e, key, meta, 19 * CHUNK, 19 * CHUNK)])
    );
    expect(got.map((g) => g.length)).toEqual([1, 1, 1]);
    // Nine chunks between 0 and 10, eight between 10 and 19.
    expect(asked).toEqual([[0, 0], [10, 19]]);
    await waitOnExecutionContext(a.ctx);
    const b = request();
    const whole = await als.run(b, () => readRange(e, key, meta, 0, 70 * CHUNK - 1));
    const want = object(70);
    expect(whole.length === want.length && whole.every((x, i) => x === want[i])).toBe(true);
    // Chunks 0, 10 and 19 are cached, and read across: 64 chunks in a GET at most.
    expect(asked.slice(2)).toEqual([[1, 64], [65, 69]]);
    await waitOnExecutionContext(b.ctx);
  });
});

describe("/files, JSON", () => {
  it("serves a manifest whole, as JSON, cached briefly, and answers If-None-Match", async () => {
    const res = await call("/files/fixtures/jp/address.manifest.json", { headers: { Range: "bytes=0-9" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = await res.json<Answer>();
    expect(body.jp_address_fuzzy.path).toBe("fuzzy.mokuji");
    const etag = res.headers.get("ETag");
    expect(etag).toMatch(/^"/);
    const again = await call("/files/fixtures/jp/address.manifest.json", { headers: { "If-None-Match": etag ?? "" } });
    expect(again.status).toBe(304);
    // As a browser sends it back from a compressed response.
    const weak = await call("/files/fixtures/jp/address.manifest.json", { headers: { "If-None-Match": `W/${etag}` } });
    expect(weak.status).toBe(304);
  });

  it("answers 404 for a missing one", async () => {
    expect((await call("/files/fixtures/none.json")).status).toBe(404);
  });
});

describe("/v1/datasets", () => {
  it("lists each collection with its manifest, files and credits", async () => {
    const res = await call("/v1/datasets");
    expect(res.status).toBe(200);
    const { datasets } = await res.json<Answer>();
    expect(datasets.map((d: Answer) => d.id)).toEqual(["places", "jp-pois", "jp-postal", "jp-address", "jp-reverse", "jp-drive", "jp-walk"]);
    expect(datasets.map((d: Answer) => d.endpoint)).toEqual([
      "/v1/places", "/v1/jp-pois", "/v1/jp-postal", "/v1/jp-address", "/v1/jp-reverse", "/v1/jp-route", "/v1/jp-route",
    ]);
    const places = datasets[0];
    expect(places).toMatchObject({ coverage: "world", sources: ["geonames"], updates: "by hand", built: null });
    // No lock beside the fixtures: a place is two documents, so no count;
    // a town is one, so the address file's documents.
    expect(places.count).toBe(null);
    expect(datasets[3].count).toBeGreaterThan(0);
    expect(places.about).toMatch(/^Place names of the world/);
    expect(datasets[1].sources).toContain("jp-mhlw-food");
    expect(places.manifest).toBe("/files/fixtures/manifest.json");
    expect(places.attribution).toEqual(["GeoNames (geonames.org), CC BY 4.0"]);
    expect(places.licenses).toEqual([{ id: "CC-BY-4.0", name: "CC BY 4.0", name_ja: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" }]);
    expect(places.about_ja).toMatch(/^世界の地名/);
    expect(places.files.filter((f: Answer) => f.role === "segment").map((f: Answer) => f.url)).toEqual([
      "/files/fixtures/east.mokuji", "/files/fixtures/west.mokuji",
    ]);
    expect(places.files.find((f: Answer) => f.role === "planet").url).toBe("/files/fixtures/planet.mokuji");
    expect(places.files.find((f: Answer) => f.role === "country")).toMatchObject({ country: "JP", url: "/files/fixtures/countries/JP.mokuji" });
    expect(datasets[1].files.find((f: Answer) => f.role === "near")).toMatchObject({ country: "JP" });
    const address = datasets[3];
    expect(address.tokenizer).toBe("ja-address");
    expect(address.query).toMatchObject({ method: "prefix", fallback: "longest-prefix" });
    expect(address.files.find((f: Answer) => f.role === "fuzzy").search).toEqual({ any: true, probe: 6, lengthNorm: 0.75, boost: "municipality" });
    expect(datasets.find((d: Answer) => d.id === "jp-reverse").query.method).toBe("reverse-geohash");
    expect(datasets.find((d: Answer) => d.id === "jp-reverse").files.map((f: Answer) => f.role)).toEqual(["segment", "municipalities"]);
    expect(address.files.map((f: Answer) => [f.role, f.url])).toEqual([
      ["segment", "/files/fixtures/jp/address.mokuji"], ["fuzzy", "/files/fixtures/jp/fuzzy.mokuji"],
    ]);
    // Every file listed is there, at the length the manifest says.
    for (const f of datasets.flatMap((d: Answer) => d.files)) {
      const head = await call(f.url, { method: "HEAD" });
      expect(head.headers.get("Content-Length")).toBe(String(f.length));
    }
  });
});

describe("/files", () => {
  it("answers 200 with the whole object when no range is asked", async () => {
    const res = await call("/files/fixtures/blob.bin");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(BLOB_SIZE));
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(blob);
  });

  it("answers 206 with a range across chunk boundaries, then from the cache", async () => {
    const start = CHUNK - 10;
    const end = 2 * CHUNK + 20; // three chunks
    const first = await call("/files/fixtures/blob.bin", { headers: { Range: `bytes=${start}-${end}` } });
    expect(first.status).toBe(206);
    expect(first.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${BLOB_SIZE}`);
    expect(first.headers.get("Content-Length")).toBe(String(end - start + 1));
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(blob.subarray(start, end + 1));
    expect(timing(first, "chunk_miss")).toBe(3);

    const again = await call("/files/fixtures/blob.bin", { headers: { Range: `bytes=${start}-${end}` } });
    expect(new Uint8Array(await again.arrayBuffer())).toEqual(blob.subarray(start, end + 1));
    expect(timing(again, "chunk_hit")).toBe(3);
    expect(timing(again, "chunk_miss")).toBe(0);
  });

  it("serves the short last chunk and a suffix range", async () => {
    const res = await call("/files/fixtures/blob.bin", { headers: { Range: "bytes=-100" } });
    expect(res.status).toBe(206);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(blob.subarray(BLOB_SIZE - 100));
  });

  it("answers 416 when the range is past the end", async () => {
    const res = await call("/files/fixtures/blob.bin", { headers: { Range: `bytes=${BLOB_SIZE}-` } });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${BLOB_SIZE}`);
  });

  it("answers 404 for a missing key", async () => {
    expect((await call("/files/fixtures/nope.bin")).status).toBe(404);
  });

  it("never serves a key under _private/", async () => {
    await env.reearth_places.put("_private/tools/secret.bin", blob);
    expect((await call("/files/_private/tools/secret.bin")).status).toBe(404);
    expect((await call("/files/%5Fprivate/tools/secret.bin")).status).toBe(404);
  });

  it("never opens a key under _private/ as an index through autocomplete file=", async () => {
    await env.reearth_places.put("_private/tools/east.mokuji", env.FIXTURE_EAST);
    await env.reearth_places.put("_private/tools/secret.bin", blob);
    const open = await call("/v1/autocomplete?q=na&file=_private/tools/east.mokuji", NO_CACHE);
    expect(open.status).toBe(404);
    expect(open.headers.get("ETag")).toBeNull();
    const real = await call("/v1/autocomplete?q=na&file=_private/tools/secret.bin", NO_CACHE);
    const missing = await call("/v1/autocomplete?q=na&file=_private/tools/none.bin", NO_CACHE);
    expect([real.status, await real.json<Answer>()]).toEqual([missing.status, await missing.json<Answer>()]);
    expect((await call("/v1/autocomplete?q=na&file=fixtures/east.mokuji&limit=1", NO_CACHE)).status).toBe(200);
  });
});

describe("a file rewritten under its key", () => {
  const KEY = "fixtures/rw/manifest.json";
  const manifestOf = (segment: string) => {
    const { region, ...listed } = JSON.parse(new TextDecoder().decode(env.FIXTURE_MANIFEST)).segments.find((s: Answer) => s.path === segment);
    return JSON.stringify({ mokuji_manifest: "0.1", generation: 1, segments: [{ ...listed, path: "one.mokuji" }] });
  };
  const ask = async (q: string) => {
    const ctx = createExecutionContext();
    const req = request(`https://whereabouts.test/v1/autocomplete?q=${q}&limit=1`, NO_CACHE);
    const res = await worker.fetch(req, envWith({ PLACES_MANIFEST: KEY }), ctx);
    await waitOnExecutionContext(ctx);
    return (await res.json<Answer>()).results.map((r: Answer) => r.name);
  };

  it("is read as the new manifest lists it, not from the old one's chunks", async () => {
    await env.reearth_places.put("fixtures/rw/one.mokuji", env.FIXTURE_EAST);
    await env.reearth_places.put(KEY, manifestOf("east.mokuji"));
    expect(await ask("Narita")).toEqual(["Narita International Airport"]);

    // West's bytes under the same key, then a manifest with their hash, as a
    // rebuild uploaded in place: files first, the manifest last.
    await env.reearth_places.put("fixtures/rw/one.mokuji", env.FIXTURE_WEST);
    await env.reearth_places.put(KEY, manifestOf("west.mokuji"));
    // As once the manifest's minute is up: a new isolate, the edge's copy gone.
    forgetIsolate();
    await caches.default.delete(`https://whereabouts.reearth.land/__manifest/${encodeURIComponent(KEY)}`);
    expect(await ask("London")).toEqual(["London"]);
    expect(await ask("Narita")).toEqual([]);
  });

  it("fails a read rather than caching another file's bytes", async () => {
    // A manifest listing west's hash and length, read before its file is
    // up: east's bytes are there, another size, and none is kept.
    const key = "fixtures/rw/two.json";
    await env.reearth_places.put("fixtures/rw/two.mokuji", env.FIXTURE_EAST);
    await env.reearth_places.put(key, manifestOf("west.mokuji").replace("one.mokuji", "two.mokuji"));
    const once = async () => {
      const ctx = createExecutionContext();
      const req = request("https://whereabouts.test/v1/autocomplete?q=London&limit=1", NO_CACHE);
      const res = await worker.fetch(req, envWith({ PLACES_MANIFEST: key }), ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    expect((await once()).status).toBeGreaterThanOrEqual(500);
    // Once west's bytes are up, they are what is read.
    await env.reearth_places.put("fixtures/rw/two.mokuji", env.FIXTURE_WEST);
    forgetIsolate();
    const res = await once();
    expect((await res.json<Answer>()).results.map((r: Answer) => r.name)).toEqual(["London"]);
  });
});

describe("/v1/<dataset> and /v1/search", () => {
  it("answers each collection at its own endpoint, as /v1/autocomplete does for its type", async () => {
    const places = await (await call("/v1/places?q=Iw&countries=jp&limit=2")).json<Answer>();
    const before = await (await call("/v1/autocomplete?q=Iw&countries=jp&limit=2")).json<Answer>();
    expect(places.results.map((r: Answer) => r.name)).toEqual(before.results.map((r: Answer) => r.name));
    const pois = await (await call("/v1/jp-pois?q=%E6%9D%B1%E4%BA%AC&limit=3&types=place")).json<Answer>();
    // types= is the endpoint's, whatever is asked.
    expect(pois.results.length).toBeGreaterThan(0);
    expect(pois.results.every((r: Answer) => r.type === undefined || r.type === "poi")).toBe(true);
    const postal = await call("/v1/jp-postal?q=1000005");
    expect(postal.status).toBe(200);
  });

  it("asks several collections at once, a section each", async () => {
    const res = await call("/v1/search?q=%E6%9D%B1%E4%BA%AC&limit=2");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(Object.keys(body.sections)).toEqual(["places", "jp-pois", "jp-address"]);
    for (const s of Object.values<Answer>(body.sections)) expect(s.status).toBe(200);
    const digits = await (await call("/v1/search?q=100-0005")).json<Answer>();
    expect(Object.keys(digits.sections)).toContain("jp-postal");
    expect((await call("/v1/search?q=a&datasets=jp-reverse")).status).toBe(400);
    expect((await call("/v1/search")).status).toBe(400);
  });

  it("gives a place's Wikidata id when it has one, and no wikidata key when it has none", async () => {
    const files = { planet: "", shard: "&countries=JP", countryFile: "&prefer=JP" };
    for (const extra of Object.values(files)) {
      const body = await (await call(`/v1/places?q=Tokyo%20Tower${extra}`)).json<Answer>();
      expect(body.results[0]).toMatchObject({ source: "geonames:8030107", wikidata: "Q183536" });
    }
    const tokyo = await (await call("/v1/places?q=tokyo&limit=5")).json<Answer>();
    const unlinked = tokyo.results.filter((r: Answer) => r.source !== "geonames:8030107");
    expect(unlinked.length).toBeGreaterThan(0);
    for (const r of unlinked) expect(r).not.toHaveProperty("wikidata");

    const search = await (await call(`/v1/search?q=${encodeURIComponent("東京タワー")}`)).json<Answer>();
    expect(search.sections.places.results[0]).toMatchObject({ source: "geonames:8030107", wikidata: "Q183536" });
    expect(search.sections["jp-pois"].results.length).toBeGreaterThan(0);
    for (const r of search.sections["jp-pois"].results) expect(r).not.toHaveProperty("wikidata");

    const haneda = await (await call(`/v1/jp-pois?q=${encodeURIComponent("羽田空港")}`)).json<Answer>();
    const geonames = haneda.results.filter((r: Answer) => r.source === "geonames:6300412");
    expect(geonames).toHaveLength(1);
    expect(geonames[0]).toMatchObject({ name: "東京国際空港", category: "airport", wikidata: "Q204853" });
    expect(haneda.attribution).toContain("GeoNames (geonames.org), CC BY 4.0");
    const overture = haneda.results.filter((r: Answer) => r.source.startsWith("overture-places:"));
    expect(overture.length).toBeGreaterThan(0);
    for (const r of overture) expect(r).not.toHaveProperty("wikidata");
  });

  it("answers a repeated dataset once, and refuses a datasets= longer than the collections there are", async () => {
    const twice = await call("/v1/search?q=a&datasets=jp-address,jp-address");
    expect(twice.status).toBe(200);
    expect(Object.keys((await twice.json<Answer>()).sections)).toEqual(["jp-address"]);
    const many = await call(`/v1/search?q=a&datasets=${Array(300).fill("jp-address").join(",")}`);
    expect(many.status).toBe(400);
  });

  it("records one demand point for a collection listed five times", async () => {
    const points: unknown[] = [];
    const ctx = createExecutionContext();
    const res = await worker.fetch(request("https://whereabouts.test/v1/search?q=na&datasets=places,places,places,places,places"), envWith({
      query_demand: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => points.push(p) },
    }), ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(points).toHaveLength(1);
  });

  it("takes a datasets= as long as the collections there are, and refuses one entry more", async () => {
    const ids = Array(DATASETS.length).fill("places").join(",");
    expect((await call(`/v1/search?q=na&datasets=${ids}`)).status).toBe(200);
    expect((await call(`/v1/search?q=na&datasets=${ids},places`)).status).toBe(400);
  });

  it("lists the routing files in /v1/datasets, by their manifests, credited as their graph files are", async () => {
    const { datasets }: Answer = await (await call("/v1/datasets")).json();
    const drive = datasets.find((d: Answer) => d.id === "jp-drive");
    const walk = datasets.find((d: Answer) => d.id === "jp-walk");
    expect(drive).toMatchObject({
      endpoint: "/v1/jp-route", coverage: "JP", sources: ["overture-transportation", "osm-japan"], built: "2026-12-03", count: null,
      manifest: "/files/fixtures/route/jp-drive-latest.json", license: ["ODbL-1.0"],
    });
    expect(drive.licenses.map((l: Answer) => l.name_ja)).toEqual(["ODbL 1.0"]);
    // The drive file's own credit, as a route's (route-api.test.ts), not the manifest's.
    const route: Answer = await (await call("/v1/jp-route?mode=drive&points=139.6,35.614368;139.636465,35.614368")).json();
    expect(route.found).toBe(true);
    expect(drive.attribution).toEqual([route.attribution]);
    expect(drive.files.map((f: Answer) => f.role)).toEqual(["graph", "lines", "hierarchy", "hierarchy", "hierarchy", "hierarchy"]);
    expect(drive.files[0]).toMatchObject({ url: `/files/fixtures/route/2026-12-03/jp-drive/drive.mokuji` });
    expect(drive.files[0].content_hash).toMatch(/^sha2-256:[0-9a-f]{64}$/);
    expect(walk.files.map((f: Answer) => f.role)).toEqual(["graph", "lines"]);
    expect(walk.updates_ja).toMatch(/^毎週/);
  });

  it("leaves out a routing upload it cannot read, and lists the rest", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(request("https://whereabouts.test/v1/datasets"), envWith({ ROUTE_WALK_MANIFEST: "fixtures/route/none.json" }), ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const { datasets }: Answer = await res.json();
    expect(datasets.map((d: Answer) => d.id)).toEqual(["places", "jp-pois", "jp-postal", "jp-address", "jp-reverse", "jp-drive"]);
  });
});

describe("/attribution", () => {
  it("lists each dataset's credits and licenses, in English and Japanese", async () => {
    const en = await call("/attribution");
    expect(en.status).toBe(200);
    expect(en.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    const page = await en.text();
    for (const id of ["places", "jp-pois", "jp-postal", "jp-address", "jp-reverse"]) expect(page).toContain(`id="${id}"`);
    expect(page).toContain("GeoNames (geonames.org), CC BY 4.0");
    expect(page).toContain('<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>');
    // The routing files, from the catalog too, after what a route shown credits.
    expect(page.indexOf('id="route"')).toBeGreaterThan(page.indexOf('id="jp-reverse"'));
    expect(page.indexOf('id="jp-drive"')).toBeGreaterThan(page.indexOf('id="route"'));
    expect(page).toContain('id="jp-walk"');
    expect(page).toContain("Overture Maps Foundation");
    expect(page).toContain('<a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</a>');
    const ja = await (await call("/ja/attribution")).text();
    expect(ja).toContain('<html lang="ja"');
    expect(ja).toContain("世界の地名");
    expect(ja).toContain("日本の徒歩の経路");
  });

  it("gives a dataset's credits as text, and 404 for none", async () => {
    const res = await call("/attribution/places.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    const text = await res.text();
    expect(text).toMatch(/^Re:Earth Whereabouts — places\n/);
    expect(text).toContain("CC BY 4.0 — https://creativecommons.org/licenses/by/4.0/");
    expect(text).toContain("  GeoNames (geonames.org), CC BY 4.0");
    expect((await call("/attribution/none.txt")).status).toBe(404);
  });
});

describe("/files/<dir>/SHA256SUMS", () => {
  const sha256 = async (buffer: ArrayBuffer) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))].map((b) => b.toString(16).padStart(2, "0")).join("");

  it("lists the manifest and each file it names, as sha256sum -c reads them, matching what /files serves", async () => {
    const res = await call("/files/fixtures/SHA256SUMS");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const matched = (await res.text()).trimEnd().split("\n").map((l) => /^([0-9a-f]{64})  (\S+)$/.exec(l));
    expect(matched.every(Boolean)).toBe(true);
    const lines = matched.filter((m) => m !== null);
    const paths = lines.map((m) => m[2]);
    expect(paths.at(-1)).toBe("manifest.json");
    expect(paths).toContain("east.mokuji");
    expect(new Set(paths).size).toBe(paths.length);
    for (const [, sum, path] of lines) {
      const file = await call(`/files/fixtures/${path}`);
      expect(file.status).toBe(200);
      expect(await sha256(await file.arrayBuffer())).toBe(sum);
    }
  });

  it("lists a kind of routing file's, at its id beside the manifest, relative to the manifest's folder", async () => {
    for (const [id, count] of [["jp-walk", 2], ["jp-drive", 6]] as const) {
      const res = await call(`/files/fixtures/route/${id}/SHA256SUMS`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      const manifest = await call(`/files/fixtures/route/${id}-latest.json`);
      expect(res.headers.get("ETag")).toBe(manifest.headers.get("ETag"));
      const lines = (await res.text()).trimEnd().split("\n").map((l) => /^([0-9a-f]{64})  (\S+)$/.exec(l)!);
      expect(lines.every(Boolean)).toBe(true);
      const paths = lines.map((m) => m[2]);
      expect(paths).toHaveLength(count + 1);
      expect(paths.at(-1)).toBe(`${id}-latest.json`);
      expect(paths[0]).toBe(`2026-12-03/${id}/${id.slice(3)}.mokuji`);
      // Each path is under the manifest's folder, as the manifest names it.
      for (const [, sum, path] of lines) {
        const file = await call(`/files/fixtures/route/${path}`);
        expect(file.status).toBe(200);
        expect(await sha256(await file.arrayBuffer())).toBe(sum);
      }
    }
  });

  it("answers 404 for a routing kind that is not served, or not beside its manifest", async () => {
    expect((await call("/files/fixtures/route/jp-fly/SHA256SUMS")).status).toBe(404);
    // The test's manifests are in fixtures/route/, not routing/.
    expect((await call("/files/routing/jp-walk/SHA256SUMS")).status).toBe(404);
  });

  it("answers 500 for a routing manifest listing a file without its SHA-256", async () => {
    const key = "fixtures/route/bad/jp-walk-latest.json";
    const files = [{ path: "2026-12-03/jp-walk/walk.mokuji", length: 1, sha256: "not-a-hash" }];
    await env.reearth_places.put(key, JSON.stringify({ routing: "jp-walk", license: "ODbL-1.0", attribution: "x", files }));
    const ctx = createExecutionContext();
    const res = await worker.fetch(request("https://whereabouts.test/files/fixtures/route/bad/jp-walk/SHA256SUMS"), envWith({ ROUTE_WALK_MANIFEST: key }), ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
  });

  // download.sh takes a routing row's id from its manifest's name
  // (<folder>/<id>-latest.json), and asks /files/<folder>/<id>/SHA256SUMS.
  it("names each routing manifest after its catalog id, as download.sh reads it", async () => {
    const { datasets }: Answer = await (await call("/v1/datasets")).json();
    const routing = datasets.filter((d: Answer) => d.endpoint === "/v1/jp-route");
    expect(routing.length).toBe(2);
    for (const d of routing) expect(d.manifest).toMatch(new RegExp(`^/files/[^"]+/${d.id}-latest\\.json$`));
  });

  it("answers 404 where there is no manifest, and not under _private/", async () => {
    expect((await call("/files/fixtures/none/SHA256SUMS")).status).toBe(404);
    expect((await call("/files/_private/SHA256SUMS")).status).toBe(404);
  });
});

describe("CORS", () => {
  it("answers a preflight", async () => {
    const res = await call("/files/fixtures/blob.bin", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Range");
  });

  it("exposes the headers a reader needs", async () => {
    const res = await call("/files/fixtures/blob.bin", { headers: { Range: "bytes=0-9" } });
    const exposed = res.headers.get("Access-Control-Expose-Headers");
    for (const h of ["Content-Range", "Content-Length", "Server-Timing", "ETag"]) expect(exposed).toContain(h);
    const api = await call("/v1/autocomplete?q=na");
    expect(api.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("/v1/autocomplete", () => {
  it("completes within a country from its shard alone", async () => {
    const res = await call("/v1/autocomplete?q=Na&countries=jp&limit=3");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.normalized).toBe("na");
    expect(body.results.map((r: Answer) => r.name)).toEqual([
      "Narita International Airport",
      "Tokyo National Museum",
      "Iwo Jima",
    ]);
    expect(body.results[0]).toMatchObject({
      source: "geonames:6300307",
      lat: 35.76472,
      lon: 140.38639,
      segment: "east.mokuji",
    });
    expect(body.dataset).toEqual({ name: "fixtures/manifest.json", version: "3", segments: ["east.mokuji"] });
    expect(body.attribution).toEqual(["GeoNames (geonames.org), CC BY 4.0"]);
    expect(body.license).toEqual(["CC-BY-4.0"]);
    expect(body.cost.range_reads).toBeGreaterThan(0);
    expect(res.headers.get("Server-Timing")).toMatch(/reads;desc="\d+"/);
  });

  it("ranks across shards by the rank in the payload", async () => {
    const body = await (await call("/v1/autocomplete?q=lo&limit=5")).json<Answer>();
    expect(body.dataset.segments).toEqual(["east.mokuji", "west.mokuji"]);
    expect(body.results[0]).toMatchObject({ name: "London", segment: "west.mokuji" });
    expect(body.results).toHaveLength(5);
    // west.mokuji has v0's payload, which carries no id.
    expect(body.results[0].source).toBeNull();
  });

  it("answers a query about no place from the planet, as the shards would", async () => {
    // countries=GB,JP opens both shards and never the planet. It also keeps
    // airports elsewhere out of code matches, so no query here is a code.
    for (const q of ["lo", "l", "mo", "Moscow", "red", "b", "tokyo", "tok", "Tokyo Tower", "東京", "とうきょう", "zzz"]) {
      for (const limit of [1, 3, 10]) {
        const qs = `q=${encodeURIComponent(q)}&limit=${limit}`;
        const fromPlanet = await (await call(`/v1/autocomplete?${qs}`)).json<Answer>();
        const fromShards = await (await call(`/v1/autocomplete?${qs}&countries=GB,JP`)).json<Answer>();
        expect(fromPlanet.results, qs).toEqual(fromShards.results);
        expect(fromPlanet.dataset.planet).toBe("planet.mokuji");
        expect(fromShards.dataset.planet).toBeUndefined();
      }
    }
  });

  it("reads less from the planet", async () => {
    const reads: Record<string, number> = {};
    for (const q of ["lo", "tokyo", "zzz"]) {
      for (const [how, extra] of [["planet", ""], ["shards", "&countries=GB,JP"]]) {
        await call(`/v1/autocomplete?q=${q}&limit=3${extra}`); // opened and cached
        // Past the answer cache, to count what the read path reads.
        const body = await (await call(`/v1/autocomplete?q=${q}&limit=3${extra}`, NO_CACHE)).json<Answer>();
        reads[how] = (reads[how] ?? 0) + body.cost.range_reads;
      }
    }
    expect(reads.planet).toBeLessThan(reads.shards);
  });

  it("ranks places in a preferred country higher, and still lists the rest", async () => {
    const plain = await (await call("/v1/autocomplete?q=lo&limit=5")).json<Answer>();
    const jp = await (await call("/v1/autocomplete?q=lo&limit=5&prefer=jp")).json<Answer>();
    expect(plain.results[0].name).toBe("London");
    expect(jp.prefer).toEqual(["JP"]);
    // Kinkaku-ji ranks 44 to London's 113: three times higher, it goes first.
    expect(jp.results[0]).toMatchObject({ name: "Kinkaku-ji", segment: "east.mokuji" });
    expect(jp.results.map((r: Answer) => r.name)).toContain("London");
  });

  it("finds a preferred country's places that the others do not reach", async () => {
    // No Japanese place is among the first five for "b"; the country file has them.
    const plain = await (await call("/v1/autocomplete?q=b&limit=5")).json<Answer>();
    expect(plain.results.every((r: Answer) => r.segment === "west.mokuji")).toBe(true);
    const jp = await (await call("/v1/autocomplete?q=b&limit=5&prefer=JP")).json<Answer>();
    expect(jp.results[0]).toMatchObject({ name: "Tokyo International Airport", segment: "east.mokuji" });
  });

  it("prefers the same with the planet and with the shards", async () => {
    for (const q of ["lo", "b", "na", "tokyo", "Tokyo Tower", "東京", "zzz"]) {
      const fromPlanet = await (await call(`/v1/autocomplete?q=${encodeURIComponent(q)}&prefer=JP`)).json<Answer>();
      const fromShards = await (await call(`/v1/autocomplete?q=${encodeURIComponent(q)}&prefer=JP&countries=GB,JP`)).json<Answer>();
      expect(fromPlanet.results, q).toEqual(fromShards.results);
    }
  });

  it("applies no bias without a country file, nor without prefer", async () => {
    const plain = await (await call("/v1/autocomplete?q=lo&limit=5")).json<Answer>();
    const gb = await (await call("/v1/autocomplete?q=lo&limit=5&prefer=GB")).json<Answer>();
    expect(plain.prefer).toEqual([]);
    expect(gb.prefer).toEqual([]);
    expect(gb.results).toEqual(plain.results);
    // A preferred country outside a countries= filter stays out.
    const filtered = await (await call("/v1/autocomplete?q=lo&limit=5&countries=GB&prefer=JP")).json<Answer>();
    expect(filtered.prefer).toEqual([]);
    expect(filtered.results.every((r: Answer) => r.segment === "west.mokuji")).toBe(true);
  });

  it("puts a place with exactly the name typed above longer names", async () => {
    // Sheremetyevo has more names and one beginning "moscow", but Moscow is
    // called exactly that.
    const body = await (await call("/v1/autocomplete?q=Moscow&limit=3")).json<Answer>();
    expect(body.results[0]).toMatchObject({ name: "Moscow", match: "exact", segment: "west.mokuji" });
    expect(body.results[1]).toMatchObject({ name: "Sheremetyevo International Airport", match: "prefix" });
  });

  it("promotes an exact match only with half the names of the best prefix match", async () => {
    // Tōkyō (52 names) and Tokyo (46) are both called "tokyo"; the airport,
    // a prefix match, has 97. Tōkyō goes first, Tokyo keeps its rank.
    const body = await (await call("/v1/autocomplete?q=tokyo&limit=5")).json<Answer>();
    expect(body.results[0]).toMatchObject({ name: "Tōkyō", match: "exact" });
    expect(body.results[1]).toMatchObject({ name: "Tokyo International Airport", match: "prefix" });
    expect(body.results[4]).toMatchObject({ name: "Tokyo", match: "exact" });
  });

  it("lists a place found by both its documents once, at the better rank", async () => {
    // east.tsv has Tokyo Tower as a v2 build writes it: "Tokyo Tower" at rank
    // 60, and its other names ("Tokyo Touer", "東京タワー") at 15.
    const both = await (await call("/v1/autocomplete?q=tokyo%20to&countries=JP")).json<Answer>();
    const towers = both.results.filter((r: Answer) => r.source === "geonames:8030107");
    expect(towers).toHaveLength(1);
    expect(both.results[0]).toMatchObject({ name: "Tokyo Tower", match: "prefix" });
    // Found by another name only, it is still found, and exactly.
    const other = await (await call(`/v1/autocomplete?q=${encodeURIComponent("東京タワー")}&countries=JP`)).json<Answer>();
    expect(other.results[0]).toMatchObject({ name: "Tokyo Tower", match: "exact", source: "geonames:8030107" });
  });

  it("puts the airport a three-letter code names first when it outranks the rest", async () => {
    const body = await (await call("/v1/autocomplete?q=HND&limit=3")).json<Answer>();
    expect(body.results[0]).toMatchObject({
      source: "geonames:6300412",
      name: "Tokyo International Airport",
      match: "code",
      segment: "iata.mokuji",
    });
    expect(body.results.filter((r: Answer) => r.match === "code")).toHaveLength(1);
    // Found by code, so not listed again from the shard that also has it.
    expect(body.results.filter((r: Answer) => r.name === "Tokyo International Airport")).toHaveLength(1);
  });

  it("puts it directly below the first result otherwise", async () => {
    // Moses Point Airport (2 names) is MOS; Sheremetyevo (110) completes "mos".
    const body = await (await call("/v1/autocomplete?q=mos&limit=3")).json<Answer>();
    expect(body.results.map((r: Answer) => [r.name, r.match])).toEqual([
      ["Sheremetyevo International Airport", "prefix"],
      ["Moses Point Airport", "code"],
      ["Akashi Kaikyō Bridge", "prefix"],
    ]);
  });

  it("filters code matches by country, and leaves other queries alone", async () => {
    const gb = await (await call("/v1/autocomplete?q=nrt&countries=GB")).json<Answer>();
    expect(gb.results.some((r: Answer) => r.match === "code")).toBe(false);
    for (const q of ["ha", "hndx", "h n"]) {
      const body = await (await call(`/v1/autocomplete?q=${encodeURIComponent(q)}`)).json<Answer>();
      expect(body.results.some((r: Answer) => r.match === "code"), q).toBe(false);
    }
  });

  it("costs a payload read and a dictionary block, at once, for a table prefix", async () => {
    await call("/v1/autocomplete?q=lo&countries=GB");
    const body = await (await call("/v1/autocomplete?q=lo&countries=GB&limit=2", NO_CACHE)).json<Answer>();
    expect(body.results[0].name).toBe("London");
    // The payload block the table points at, and the dictionary block that
    // says no place is called exactly "lo", read side by side.
    expect(body.cost.range_reads).toBe(2);
  });

  it("returns nothing for countries no shard covers", async () => {
    const body = await (await call("/v1/autocomplete?q=lo&countries=BR")).json<Answer>();
    expect(body.results).toEqual([]);
    expect(body.dataset.segments).toEqual([]);
  });

  it("still takes a single file for measurement", async () => {
    const body = await (await call("/v1/autocomplete?q=na&file=fixtures/east.mokuji&limit=1")).json<Answer>();
    expect(body.results[0].name).toBe("Narita International Airport");
    expect(body.dataset.name).toBe("file:fixtures/east.mokuji");
  });

  it("shows a place by its name in the language asked for", async () => {
    const ja = await (await call(`/v1/autocomplete?q=${encodeURIComponent("東京タ")}&countries=JP&lang=ja`)).json<Answer>();
    expect(ja.lang).toBe("ja");
    expect(ja.results[0]).toMatchObject({ name: "東京タワー", name_default: "Tokyo Tower", name_lang: "ja" });
    // A region subtag is dropped; en-GB asks for en.
    const en = await (await call("/v1/autocomplete?q=kyu&countries=JP&lang=en-GB")).json<Answer>();
    expect(en.results[0]).toMatchObject({ name: "Kyūshū", name_default: "Kyushu", name_lang: "en" });
    // "en:" alone says the display name is the English name.
    const same = await (await call("/v1/autocomplete?q=tokyo%20to&countries=JP&lang=en")).json<Answer>();
    expect(same.results[0]).toMatchObject({ name: "Tokyo Tower", name_default: "Tokyo Tower", name_lang: "en" });
  });

  it("has names in Korean, Chinese by script, French, German and Spanish", async () => {
    const q = "/v1/autocomplete?q=tokyo%20to&countries=JP&lang=";
    const names: Record<string, unknown[]> = {};
    for (const lang of ["ko", "zh-CN", "zh", "fr", "de", "es"]) {
      const body = await (await call(q + lang)).json<Answer>();
      names[lang] = [body.lang, body.results[0].name, body.results[0].name_lang];
    }
    expect(names).toEqual({
      ko: ["ko", "도쿄 타워", "ko"],
      "zh-CN": ["zh-Hans", "东京铁塔", "zh-Hans"],
      zh: ["zh-Hans", "东京铁塔", "zh-Hans"],
      fr: ["fr", "Tour de Tokyo", "fr"],
      de: ["de", "Tokyo Tower", "de"],
      es: ["es", "Torre de Tokio", "es"],
    });
  });

  it("falls back to the display name", async () => {
    // A language the files have no names in.
    const it_ = await (await call("/v1/autocomplete?q=tokyo%20to&countries=JP&lang=it")).json<Answer>();
    expect(it_.results[0]).toMatchObject({ name: "Tokyo Tower", name_default: "Tokyo Tower", name_lang: null });
    // A language the files have, but this place has no name in: Tokyo Tower
    // is 东京铁塔 in Simplified Chinese and has no Traditional name.
    const hant = await (await call("/v1/autocomplete?q=tokyo%20to&countries=JP&lang=zh-TW")).json<Answer>();
    expect(hant.lang).toBe("zh-Hant");
    expect(hant.results[0]).toMatchObject({ name: "Tokyo Tower", name_lang: null });
    // west.mokuji has v0's payload, which has no names in any language.
    const v0 = await (await call("/v1/autocomplete?q=lo&countries=GB&lang=ja")).json<Answer>();
    expect(v0.results[0]).toMatchObject({ name: "London", name_default: "London", name_lang: null });
    // Nor does the code file, in v1's layout.
    const code = await (await call("/v1/autocomplete?q=HND&lang=ja")).json<Answer>();
    expect(code.results[0]).toMatchObject({ match: "code", name_default: "Tokyo International Airport", name_lang: null });
  });

  it("takes the language from Accept-Language when lang= is absent", async () => {
    const q = `/v1/autocomplete?q=${encodeURIComponent("東京タ")}&countries=JP`;
    const header = await call(q, { headers: { "Accept-Language": "it-IT, ja;q=0.8, en;q=0.5" } });
    expect(header.headers.get("Vary")).toBe("Accept-Language");
    expect((await header.json<Answer>()).results[0]).toMatchObject({ name: "東京タワー", name_lang: "ja" });
    const given = await (await call(`${q}&lang=en`, { headers: { "Accept-Language": "ja" } })).json<Answer>();
    expect(given.results[0]).toMatchObject({ name: "Tokyo Tower", name_lang: "en" });
    const none = await (await call(q)).json<Answer>();
    expect(none.lang).toBeNull();
    expect(none.results[0]).toMatchObject({ name: "Tokyo Tower", name_lang: null });
  });

  it("rejects bad input", async () => {
    for (const qs of [
      "",
      "q=",
      `q=${"a".repeat(101)}`,
      "q=a&limit=0",
      "q=a&limit=51",
      "q=a&limit=2.5",
      "q=a&limit=x",
      "q=a&countries=JPN",
      "q=a&countries=J1",
      "q=a&lang=1x",
      "q=a&lang=ja_JP",
      "q=a&prefer=JPN",
      "q=a&prefer=JP,US,GB,FR",
      "q=a&types=shop",
      "q=a&types=,",
      "q=a&near=91,0",
      "q=a&near=35.6,181",
      "q=a&near=35.6",
      "q=a&near=35.6,139.7,1",
      "q=a&near=x,y",
      "q=a&near=1e1,2",
    ]) {
      expect((await call(`/v1/autocomplete?${qs}`)).status, qs).toBe(400);
    }
    expect((await call("/v1/autocomplete?q=a&file=fixtures/nope.mokuji")).status).toBe(404);
  });
});

describe("/v1/autocomplete?types=poi", () => {
  const poi = (q: string, extra = "") => call(`/v1/autocomplete?q=${encodeURIComponent(q)}&types=poi${extra}`, NO_CACHE);

  it("completes POIs from their own file, with category and city", async () => {
    const res = await poi("東京タワ", "&limit=3");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.types).toEqual(["poi"]);
    expect(body.results[0]).toMatchObject({
      type: "poi",
      name: "東京タワー",
      category: "observatory",
      city: "港区",
      segment: "JP.mokuji",
    });
    // The file's compact id, written out as the record's GERS id.
    expect(body.results[0].source).toBe("overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288");
    expect(body.results.every((r: Answer) => /^overture-places:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.source))).toBe(true);
    expect(body.results[0]).not.toHaveProperty("population");
    expect(body.pois_dataset.name).toBe("fixtures/pois/manifest.json");
    expect(body).not.toHaveProperty("dataset");
    expect(body.cost.range_reads).toBeGreaterThan(0);
  });

  it("leaves place names alone without types=", async () => {
    const body = await (await call(`/v1/autocomplete?q=${encodeURIComponent("スターバックス")}`, NO_CACHE)).json<Answer>();
    expect(body.results.every((r: Answer) => !r.source?.startsWith("overture-places:"))).toBe(true);
    expect(body).not.toHaveProperty("types");
    expect(body.results[0]?.type).toBeUndefined();
  });

  it("credits the datasets of the POIs returned, and no others", async () => {
    // The Microsoft record alone: Overture and Microsoft.
    const tower = await (await poi("東京タワ", "&limit=1")).json<Answer>();
    expect(tower.attribution).toEqual([
      "Overture Maps Foundation, overturemaps.org",
      "Data from Microsoft. Available under CDLA Permissive 2.0.",
    ]);
    expect(tower.license).toEqual(["CDLA-Permissive-2.0"]);
    // Foursquare's records: its copyright line and NOTICE, under Apache-2.0.
    const fsq = await (await poi("Starbucks", "&limit=3")).json<Answer>();
    expect(fsq.results.length).toBe(3);
    expect(fsq.attribution[0]).toBe("Overture Maps Foundation, overturemaps.org");
    expect(fsq.attribution[1]).toMatch(/^Data from Foursquare\. Copyright 2024 Foursquare Labs.*NOTICE/);
    expect(fsq.attribution).toHaveLength(2);
    expect(fsq.license).toEqual(["CDLA-Permissive-2.0", "Apache-2.0"]);
    // AllThePlaces: CC0.
    const atp = await (await poi("マクドナルド 倉敷")).json<Answer>();
    expect(atp.results[0].name).toBe("マクドナルド 倉敷エス・パーク店");
    expect(atp.attribution).toContain("Data from AllThePlaces. Available under CC0 1.0.");
    expect(atp.license).toContain("CC0-1.0");
  });

  it("ranks a landmark above shops of the same name, and a chain above a shop", async () => {
    const tower = await (await poi("東京タワー")).json<Answer>();
    expect(tower.results.map((r: Answer) => r.category).slice(0, 2)).toEqual(["observatory", "historic_site"]);
    const famima = await (await poi("ファミマ")).json<Answer>();
    // AllThePlaces' FamilyMart has a brand Wikidata knows; the others none.
    expect(famima.results[0].name).toBe("ファミマ!!");
    expect(famima.results[0].name_default).toBe("ファミマ!!");
  });

  it("shows a POI by its name in the language asked for", async () => {
    const body = await (await poi("ファミマ!", "&lang=en")).json<Answer>();
    expect(body.results[0]).toMatchObject({ name: "Famima!!", name_default: "ファミマ!!", name_lang: "en" });
  });

  it("returns no POIs outside the countries asked for", async () => {
    const body = await (await poi("東京タワ", "&countries=GB")).json<Answer>();
    expect(body.results).toEqual([]);
  });

  it("merges places and POIs, exact matches first, then one of each in turn", async () => {
    const body = await (await call(`/v1/autocomplete?q=${encodeURIComponent("東京タワー")}&types=poi,place&lang=ja`, NO_CACHE)).json<Answer>();
    expect(body.types).toEqual(["place", "poi"]);
    const kinds = body.results.map((r: Answer) => `${r.type}:${r.match}`);
    // Every leading exact place, then every leading exact POI.
    const firstPoi = kinds.findIndex((k: Answer) => k.startsWith("poi"));
    expect(kinds.slice(0, firstPoi).every((k: Answer) => k === "place:exact")).toBe(true);
    expect(body.results[0]).toMatchObject({ type: "place", name: "東京タワー", source: "geonames:8030107" });
    expect(body.results.some((r: Answer) => "experimental" in r)).toBe(false);
    expect(body.results.find((r: Answer) => r.type === "poi")).toMatchObject({ name: "東京タワー", category: "observatory" });
    expect(body.attribution).toContain("GeoNames (geonames.org), CC BY 4.0");
    expect(body.attribution).toContain("Overture Maps Foundation, overturemaps.org");
    expect(body.dataset.name).toBe("fixtures/manifest.json");
    expect(body.pois_dataset.name).toBe("fixtures/pois/manifest.json");
  });

  // Ikebukuro: the fixture's マクドナルド in 豊島区 is 1.6 km away; without a
  // point, the best-ranked of those named so is in Yokosuka.
  const IKEBUKURO = "35.7295,139.7109";

  it("ranks POIs near a point first, and says how far each is", async () => {
    const anywhere = await (await poi("マクドナルド")).json<Answer>();
    expect(anywhere.results[0]).toMatchObject({ name: "マクドナルド", city: "横須賀市" });
    expect(anywhere.results[0]).not.toHaveProperty("distance_m");
    expect(anywhere).not.toHaveProperty("near");
    const res = await poi("マクドナルド", `&near=${IKEBUKURO}`);
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.results[0]).toMatchObject({ name: "マクドナルド", city: "豊島区" });
    expect(body.results[0].distance_m).toBeGreaterThan(1500);
    expect(body.results[0].distance_m).toBeLessThan(1700);
    const d = body.results.map((r: Answer) => r.distance_m);
    expect(d.every((x: Answer) => Number.isInteger(x))).toBe(true);
    // The rest by rank and distance: 葛飾区 (13 km) before Yokosuka and Kurashiki.
    expect(body.results[1].city).toBe("葛飾区");
    // The point as quantized: the centre of its geohash cell of 7 characters.
    expect(body.near.lat).toBeCloseTo(35.7295, 3);
    expect(body.near.lon).toBeCloseTo(139.7109, 3);
  });

  it("still gives a famous place from far away", async () => {
    const body = await (await poi("東京タワ", "&near=34.6664,135.5010")).json<Answer>();
    expect(body.results[0]).toMatchObject({ name: "東京タワー", category: "observatory" });
    expect(body.results[0].distance_m).toBeGreaterThan(390000);
  });

  it("does not read the near index far from every POI it has", async () => {
    const reads = async (extra: string) => {
      await poi("マクドナルド", extra); // opened and cached
      return (await (await poi("マクドナルド", extra)).json<Answer>());
    };
    const plain = await reads("");
    // Seoul: no cell around it is in the area pois_near lists (`cover`).
    const seoul = await reads("&near=37.5665,126.978");
    expect(seoul.cost.range_reads).toBe(plain.cost.range_reads);
    // The nationwide candidates, reordered by distance.
    expect(seoul.results.map((r: Answer) => r.source).sort()).toEqual(plain.results.map((r: Answer) => r.source).sort());
    expect(seoul.results.every((r: Answer) => Number.isInteger(r.distance_m))).toBe(true);
    // In Japan the near index is read as before.
    const ikebukuro = await reads(`&near=${IKEBUKURO}`);
    expect(ikebukuro.cost.range_reads).toBeGreaterThan(plain.cost.range_reads);
  });

  it("gives place names their distance, ranked as before", async () => {
    const plain = await (await call(`/v1/autocomplete?q=${encodeURIComponent("東京")}`, NO_CACHE)).json<Answer>();
    const near = await (await call(`/v1/autocomplete?q=${encodeURIComponent("東京")}&near=${IKEBUKURO}`, NO_CACHE)).json<Answer>();
    expect(near.results.map((r: Answer) => r.source)).toEqual(plain.results.map((r: Answer) => r.source));
    expect(near.results.every((r: Answer) => Number.isInteger(r.distance_m))).toBe(true);
  });

  it("keys near answers by the point's cell in the answer cache", async () => {
    const q = `/v1/autocomplete?q=${encodeURIComponent("マクド")}&types=poi&lang=ja`;
    expect(timing(await call(`${q}&near=${IKEBUKURO}`), "answer")).toBe("miss");
    // A few metres off, in the same cell: the same answer.
    const same = await call(`${q}&near=35.72952,139.71092`);
    expect(timing(same, "answer")).toBe("hit");
    expect((await same.json<Answer>()).results[0].city).toBe("豊島区");
    expect(timing(await call(`${q}&near=34.6664,135.5010`), "answer")).toBe("miss");
    expect(timing(await call(q), "answer")).toBe("miss");
  });

  it("keeps POI answers apart in the answer cache", async () => {
    const q = `/v1/autocomplete?q=${encodeURIComponent("東京タ")}&lang=ja`;
    const places = await call(q);
    const pois = await call(`${q}&types=poi`);
    expect(timing(pois, "answer")).toBe("miss");
    const again = await call(`${q}&types=poi`);
    expect(timing(again, "answer")).toBe("hit");
    expect((await again.json<Answer>()).results[0].type).toBe("poi");
    expect((await places.json<Answer>()).results[0].type).toBeUndefined();
    const both = await call(`${q}&types=place,poi`);
    expect(timing(both, "answer")).toBe("miss");
  });
});

describe("answer cache", () => {
  // Demand points, from an env whose dataset only collects them.
  async function counted(path: string, init?: RequestInit<IncomingRequestCfProperties>) {
    const points: Answer[] = [];
    const ctx = createExecutionContext();
    const res = await worker.fetch(request(`https://whereabouts.test${path}`, init), envWith({
      query_demand: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => points.push(p) },
    }), ctx);
    await waitOnExecutionContext(ctx);
    return { res, body: await res.json<Answer>(), point: points[0] };
  }

  it("answers a repeated request from the edge cache, read nothing, and still counts it", async () => {
    const path = "/v1/autocomplete?q=Kyo&limit=4&countries=JP,GB&prefer=JP&lang=ja";
    const first = await counted(path);
    expect(timing(first.res, "answer")).toBe("miss");
    expect(first.body.cost.range_reads).toBeGreaterThan(0);
    expect(first.point.blobs[5]).not.toBe("answer");

    const again = await counted(path);
    expect(timing(again.res, "answer")).toBe("hit");
    expect(timing(again.res, "reads")).toBe(0);
    expect(again.body.cost.range_reads).toBe(0);
    expect(again.body.results).toEqual(first.body.results);
    expect({ ...again.body, cost: null }).toEqual({ ...first.body, cost: null });
    // Recorded as the request it answered, marked as answered from the cache.
    expect(again.point.blobs.slice(0, 5)).toEqual(first.point.blobs.slice(0, 5));
    expect(again.point.blobs[5]).toBe("answer");
    expect(again.point.doubles[7]).toBe(first.point.doubles[7]);
  });

  it("lets browsers keep an answer for a while, by language when it came from Accept-Language", async () => {
    const res = await call("/v1/autocomplete?q=osa", { headers: { "Accept-Language": "ja" } });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(res.headers.get("Vary")).toBe("Accept-Language");
    const given = await call("/v1/autocomplete?q=osa&lang=ja");
    expect(given.headers.get("Vary")).toBeNull();
  });

  it("keys by the language resolved, so Accept-Language and lang= share an answer and others do not", async () => {
    const q = `/v1/autocomplete?q=${encodeURIComponent("東京タワ")}&countries=JP`;
    const ja = await call(q, { headers: { "Accept-Language": "ja-JP, en;q=0.5" } });
    expect(timing(ja, "answer")).toBe("miss");
    const sameLang = await call(`${q}&lang=ja`);
    expect(timing(sameLang, "answer")).toBe("hit");
    expect((await sameLang.json<Answer>()).results[0].name).toBe("東京タワー");
    const en = await call(q, { headers: { "Accept-Language": "en" } });
    expect(timing(en, "answer")).toBe("miss");
    expect((await en.json<Answer>()).results[0].name).toBe("Tokyo Tower");
  });

  it("opens a dataset in a new isolate without asking R2 for anything but chunks", async () => {
    await call("/v1/autocomplete?q=Shib&countries=JP,GB&prefer=JP", NO_CACHE);
    forgetIsolate();
    const res = await call("/v1/autocomplete?q=Shibu&countries=JP,GB&prefer=JP", NO_CACHE);
    expect(res.status).toBe(200);
    // Manifest and heads came from the edge cache; the open was this request's.
    expect(res.headers.get("Server-Timing")).toMatch(/r2_meta;desc="0"/);
    expect(res.headers.get("Server-Timing")).toMatch(/open;dur=\d+/);
    expect(timing(res, "chunk_miss")).toBe(0);
  });

  it("is passed by no-cache, and not used for file=", async () => {
    const path = "/v1/autocomplete?q=Narit&countries=JP";
    await call(path);
    const fresh = await call(path, NO_CACHE);
    expect(timing(fresh, "answer")).toBe("miss");
    expect((await fresh.json<Answer>()).cost.range_reads).toBeGreaterThan(0);
    const file = "/v1/autocomplete?q=Narit&file=fixtures/east.mokuji";
    await call(file);
    const again = await call(file);
    expect(timing(again, "answer")).toBeNull();
    expect(again.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("/v1/_warm", () => {
  const auth = { Authorization: "Bearer test-secret" };

  it("refuses without the secret", async () => {
    expect((await call("/v1/_warm", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call("/v1/_warm", { method: "POST", body: "{}", headers: { Authorization: "Bearer no" } })).status).toBe(401);
  });

  it("walks the structural set in pages", async () => {
    let cursor = 0;
    let pages = 0;
    let total = null;
    while (cursor !== null) {
      const res = await call("/v1/_warm", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ structural: true, cursor, budget: 2 }),
      });
      expect(res.status).toBe(200);
      const body = await res.json<Answer>();
      total ??= body.total;
      expect(body.total).toBe(total);
      cursor = body.next;
      pages += 1;
    }
    expect(total).toBeGreaterThan(0);
    expect(pages).toBe(Math.ceil(total / 2));
  });

  it("warms prefixes through the autocomplete path", async () => {
    const res = await call("/v1/_warm", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ prefixes: ["tok", "par", "zzz"] }),
    });
    const body = await res.json<Answer>();
    expect(body.prefixes).toBe(3);
    // Everything the prefixes read is now cached.
    const after = await call("/v1/autocomplete?q=tok&limit=20");
    expect(timing(after, "chunk_miss")).toBe(0);
  });
});

describe("helpers", () => {
  it("names a point's geohash cell and the cells around it", () => {
    // Tokyo Station, as pipeline/geohash.py and every geohash library put it.
    expect(encode(35.681236, 139.767125, 7)).toBe("xn76urx");
    expect(encode(35.681236, 139.767125, 5)).toBe("xn76u");
    const around = cellsAround(35.681236, 139.767125, 6);
    expect(around).toHaveLength(9);
    expect(around[0]).toBe("xn76ur");
    expect(new Set(around).size).toBe(9);
    expect(around.every((c) => c.length === 6 && c.startsWith("xn7"))).toBe(true);
    // Its quarter of the cell: its own and the three beside that quarter.
    const quarter = cellsAround(35.681236, 139.767125, 6, 2);
    expect(quarter).toHaveLength(4);
    expect(quarter.every((c) => around.includes(c))).toBe(true);
    expect(nearKeys("セブン", { lat: 35.681236, lon: 139.767125 }, [5])).toContain("xn76u:セブン");
  });

  it("tells a point near a near file's area from one far from it", () => {
    // pois-v5's cover of Japan at the edges: 与那国, 南鳥島, 父島, 稚内, and
    // Tokyo's cell.
    const entry = { precisions: [5, 6], cover: { precision: 3, cells: ["wsr", "xkm", "xhv", "z0h", "xn7"] } };
    for (const [lat, lon] of [[24.4676, 123.0042], [24.2867, 153.9806], [27.0945, 142.1916], [45.4156, 141.6731], [35.6812, 139.7671]]) {
      expect(nearCovers(entry, { lat, lon }), `${lat},${lon}`).toBe(true);
    }
    for (const [lat, lon] of [[37.5665, 126.978], [48.8566, 2.3522], [25.033, 121.5654]]) {
      expect(nearCovers(entry, { lat, lon }), `${lat},${lon}`).toBe(false);
    }
    // A point just outside a cover cell whose quarter reaches into it: the
    // cells looked up at 5 cross the boundary, so the file is read.
    const [h] = cellSize(3);
    const south = Math.floor((24.4676 + 90) / h) * h - 90; // wsr's southern edge
    expect(encode(south - 0.001, 123.0042, 3)).not.toBe("wsr");
    expect(nearCovers(entry, { lat: south - 0.001, lon: 123.0042 })).toBe(true);
    expect(nearCovers(entry, { lat: south - 0.1, lon: 123.0042 })).toBe(false);
    // Without a cover (pois-v4), or with no precisions, the file is read.
    expect(nearCovers({ precisions: [5, 6] }, { lat: 37.5665, lon: 126.978 })).toBe(true);
    expect(nearCovers({ cover: entry.cover }, { lat: 37.5665, lon: 126.978 })).toBe(true);
    // Coarser lookups than the cover: a cell holding a cover cell counts.
    expect(nearCovers(entry, { lat: 24.4676, lon: 123.0042 }, [2])).toBe(true);
  });

  it("reads v0's five-column payload and the pipeline's six", () => {
    expect(parsePlace("Tokyo Tower\t139.74541\t35.65861\t0\t60")).toEqual({
      name: "Tokyo Tower", lon: 139.74541, lat: 35.65861, population: 0, rank: 60, source: null, labels: {},
    });
    expect(parsePlace("Tokyo Tower\t139.74541\t35.65861\t0\t48\tgeonames:1850144").source).toBe("geonames:1850144");
  });

  it("reads labels from v2 payloads, by column count, in shards and code files", () => {
    const v2 = "Tokyo Tower\t139.74541\t35.65861\t0\t60\tgeonames:8030107";
    expect(parsePlace(`${v2}\tja:東京タワー\x1fen:`).labels).toEqual({ ja: "東京タワー", en: "" });
    expect(parsePlace(`${v2}\t`).labels).toEqual({});
    // A code file before labels: the seventh column is the country.
    expect(parsePlace(`${v2}\tJP`, { code: true })).toMatchObject({ country: "JP", labels: {} });
    expect(parsePlace(`${v2}\tja:東京タワー\tJP`, { code: true })).toMatchObject({ country: "JP", labels: { ja: "東京タワー" } });
  });

  it("reads the Wikidata id from v4 and pois-v7 payloads, and none from older layouts", () => {
    const v0 = "Tokyo Tower\t139.74541\t35.65861\t0\t60";
    const v1 = `${v0}\tgeonames:8030107`;
    const v2 = `${v1}\tja:東京タワー`;
    expect(parsePlace(`${v2}\tQ183536`)).toMatchObject({ wikidata: "Q183536", labels: { ja: "東京タワー" } });
    expect(parsePlace(`${v2}\tQ183536\tJP`, { code: true })).toMatchObject({ wikidata: "Q183536", country: "JP" });
    expect(parsePlace(`${v2}\t`)).not.toHaveProperty("wikidata");
    expect(parsePlace(`${v2}\t\tJP`, { code: true })).not.toHaveProperty("wikidata");
    for (const old of [v0, v1, v2]) expect(parsePlace(old)).not.toHaveProperty("wikidata");
    for (const old of [`${v1}\tJP`, `${v2}\tJP`]) expect(parsePlace(old, { code: true })).not.toHaveProperty("wikidata");
    // A planet or code file before v4 read as a segment (autocomplete file=):
    // its eighth column is the country, not an item id.
    expect(parsePlace(`${v2}\tJP`)).not.toHaveProperty("wikidata");

    const poi = "東京タワー\t139.7454376\t35.6585808\t\t1989\tgeonames:8030107\tja:\tobservatory\t港区\tg";
    const poiV6 = `${poi}\t`;
    expect(parsePlace(`${poiV6}\tQ183536`)).toMatchObject({ wikidata: "Q183536", category: "observatory", lines: null });
    expect(parsePlace(`${poiV6}\t`)).not.toHaveProperty("wikidata");
    for (const old of [poi, poiV6]) expect(parsePlace(old)).not.toHaveProperty("wikidata");
  });

  it("reads a POI payload's category, city and attribution codes, and merges places with POIs", () => {
    const p = parsePlace("ファミマ!!\t139.76\t35.66\t\t1204\toverture-places:x\tja:\x1fen:Famima!!\tconvenience_store\t\tao");
    expect(p).toMatchObject({ rank: 1204, category: "convenience_store", city: null, codes: "ao", labels: { ja: "", en: "Famima!!" } });
    expect(parsePlace("Tokyo Tower\t139.7\t35.6\t0\t60\tgeonames:1\t")).not.toHaveProperty("category");
    // pois-v2's compact id, written out with the file's id_prefix; pois-v1's
    // ids, and a file without the prefix, as they are.
    const tower = "東京タワー\t139.7454376\t35.6585808\t\t1989\tLe2VOunNRaO3_vh8pd_iiA\t\tobservatory\t港区\tos";
    expect(parsePlace(tower, { idPrefix: "overture-places:" }).source).toBe("overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288");
    expect(parsePlace(tower).source).toBe("Le2VOunNRaO3_vh8pd_iiA");
    const v1 = tower.replace("Le2VOunNRaO3_vh8pd_iiA", "overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288");
    expect(parsePlace(v1, { idPrefix: "overture-places:" }).source).toBe("overture-places:2ded953a-e9cd-45a3-b7fe-f87ca5dfe288");
    expect(expandId("AAAAAAAAAAAAAAAAAAAAAA", "x:")).toBe("x:00000000-0000-0000-0000-000000000000");
    expect(expandId("_____________________w", "x:")).toBe("x:ffffffff-ffff-ffff-ffff-ffffffffffff");
    const pl = (m: string, i: number) => ({ type: "place", match: m, i });
    const po = (m: string, i: number) => ({ type: "poi", match: m, i });
    expect(mergeTypes([pl("exact", 1), pl("prefix", 2), pl("prefix", 3)], [po("exact", 1), po("prefix", 2)], 5))
      .toEqual([pl("exact", 1), po("exact", 1), pl("prefix", 2), po("prefix", 2), pl("prefix", 3)]);
  });

  it("reads a station's lines from pois-v6's eleventh column, and credits only the datasets returned", () => {
    const station = "新宿駅\t139.699927\t35.689792\t\t2500\tjp-ksj-n02:003700\tja:\ttrain_station\t\tn\t"
      + "京王線\x1e京王電鉄\x1f山手線\x1e東日本旅客鉄道";
    // An id with a colon is written out already, whatever the file's prefix.
    const p = parsePlace(station, { idPrefix: "overture-places:" });
    expect(p).toMatchObject({ source: "jp-ksj-n02:003700", category: "train_station", codes: "n" });
    expect(p.lines).toEqual([{ name: "京王線", operator: "京王電鉄" }, { name: "山手線", operator: "東日本旅客鉄道" }]);
    // A POI without lines, in pois-v6 (an empty eleventh column) or before.
    expect(parsePlace("ファミマ!!\t139.76\t35.66\t\t1204\tx\t\tconvenience_store\t\tao\t").lines).toBeNull();
    expect(parsePlace("ファミマ!!\t139.76\t35.66\t\t1204\tx\t\tconvenience_store\t\tao").lines).toBeNull();

    const attrs = {
      "attribution.o": "Overture Maps Foundation, overturemaps.org", "license.o": "CDLA-Permissive-2.0",
      "attribution.a": "Data from AllThePlaces. Available under CC0 1.0.", "license.a": "CC0-1.0",
      "attribution.n": "「国土数値情報（鉄道データ）」（国土交通省）を加工して作成", "license.n": "CC-BY-4.0",
    };
    // Only what poiCredits reads of a collection: its segments' metadata.
    const dataset = { collection: { segments: [{ meta: { attrs } }] } } as unknown as Pick<Dataset, "collection">;
    expect(poiCredits(dataset, [{ codes: "n" }])).toEqual({ attribution: [attrs["attribution.n"]], license: ["CC-BY-4.0"] });
    // Overture's own credit first, then in the order the results' codes
    // give them.
    expect(poiCredits(dataset, [{ codes: "n" }, { codes: "ao" }]).attribution)
      .toEqual([attrs["attribution.o"], attrs["attribution.n"], attrs["attribution.a"]]);
  });

  it("spreads 国土数値情報's stations among the other POIs after the first", () => {
    const st = (name: string, match = "prefix") => ({ name, match, source: `jp-ksj-n02:${name}`, category: "train_station" });
    const po = (name: string, match = "prefix", category = "museum") => ({ name, match, source: `overture-places:${name}`, category });
    const names = (list: { name: string; match: string; source: string }[]) => spreadStations(list, "jp-ksj-n02:").map((p) => p.name);
    // 上野: the busy stations all came before the landmarks.
    expect(names([st("上野駅"), st("京成上野駅"), st("上野御徒町駅"), po("上野マルイ"), po("上野城")]))
      .toEqual(["上野駅", "上野マルイ", "京成上野駅", "上野城", "上野御徒町駅"]);
    // Leading exact matches stay where they are, stations or not.
    expect(names([st("A", "exact"), st("B", "exact"), st("C"), st("D"), po("x")])).toEqual(["A", "B", "x", "C", "D"]);
    // Overture's station records are not spread: they compete by rank.
    expect(names([st("渋谷駅"), po("渋谷駅地下", "prefix", "train_station"), po("渋谷マルイ")]))
      .toEqual(["渋谷駅", "渋谷駅地下", "渋谷マルイ"]);
    // A first result that is not a station keeps its place; nothing else
    // to spread among leaves the order as it was.
    expect(names([po("a"), st("S"), po("b")])).toEqual(["a", "S", "b"]);
    expect(names([st("S1"), st("S2")])).toEqual(["S1", "S2"]);
    expect(spreadStations([], "jp-ksj-n02:")).toEqual([]);
  });

  it("reads Chinese by script, then region, and plain zh as Simplified", () => {
    expect(["zh-Hans", "zh-Hant", "zh-CN", "zh-SG", "zh-TW", "zh-HK", "zh-MO", "zh", "zh-Hant-CN", "ZH-hans-tw"].map(langOf)).toEqual([
      "zh-Hans", "zh-Hant", "zh-Hans", "zh-Hans", "zh-Hant", "zh-Hant", "zh-Hant", "zh-Hans", "zh-Hant", "zh-Hans",
    ]);
    expect(["ja-JP", "en-GB", "FR", "ko-KR"].map(langOf)).toEqual(["ja", "en", "fr", "ko"]);
  });

  it("picks the first supported language from Accept-Language, by weight", () => {
    expect(acceptLanguage("ja-JP,ja;q=0.9,en-US;q=0.8")).toBe("ja");
    expect(acceptLanguage("it, en;q=0.8")).toBe("en");
    expect(acceptLanguage("zh-TW, zh;q=0.8, en;q=0.5")).toBe("zh-Hant");
    expect(acceptLanguage("it, fr-CA;q=0.7")).toBe("fr");
    expect(acceptLanguage("en;q=0.5, ja;q=0.9")).toBe("ja");
    expect(acceptLanguage("ja;q=0, en")).toBe("en");
    expect(acceptLanguage("it, *")).toBeNull();
    expect(acceptLanguage(null)).toBeNull();
  });

  it("resolves segment paths against the manifest key and stays in the bucket", () => {
    expect(resolveKey("v0/manifest.json", "AS.mokuji")).toBe("v0/AS.mokuji");
    expect(resolveKey("v0/manifest.json", "../v1/AS.mokuji")).toBe("v1/AS.mokuji");
    expect(() => resolveKey("v0/manifest.json", "https://example.com/AS.mokuji")).toThrow();
  });

  it("caps a recorded prefix at 32 code points", () => {
    expect(recordedPrefix("東".repeat(40))).toBe("東".repeat(32));
    expect(recordedPrefix("tok")).toBe("tok");
  });

  it("records a demand point with only the capped prefix, and nothing about who asked", () => {
    const points: Answer[] = [];
    const fake = { query_demand: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => points.push(p) } };
    const request = new Request<unknown, IncomingRequestCfProperties>("https://whereabouts.test/", { headers: { "User-Agent": "ua", "CF-Connecting-IP": "192.0.2.1" } });
    const stats = { ...newStats(), reads: 3, hits: 2, misses: 1, r2ms: 150 };
    recordDemand(fake, request, {
      dataset: "v0/manifest.json", version: "8", normalized: "x".repeat(50), countries: ["GB", "JP"],
      fromTable: false, limit: 10, results: 4, stats,
    });
    expect(points).toHaveLength(1);
    const [p] = points;
    expect(p.indexes).toEqual(["v0/manifest.json"]);
    expect(p.blobs.slice(0, 6)).toEqual(["v0/manifest.json", "8", "x".repeat(32), "GB,JP", "dictionary", "miss"]);
    expect(p.doubles.slice(0, 5)).toEqual([1, 3, 2, 1, 150]);
    expect(p.doubles.slice(6)).toEqual([10, 4, 50]);
    expect(JSON.stringify(p)).not.toMatch(/192\.0\.2\.1|"ua"/);
  });
});

describe("/v1/jp-postal", () => {
  it("reads a postal code however it is typed", () => {
    expect(postalDigits("100-0001")).toBe("1000001");
    expect(postalDigits("〒１００－０００１")).toBe("1000001");
    expect(postalDigits("100 0001")).toBe("1000001");
    expect(postalDigits("東京都100")).toBeNull();
  });

  it("answers a code with its address, in two reads once open", async () => {
    const res = await call("/v1/jp-postal?q=100-0001");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.by).toBe("code");
    expect(body.normalized).toBe("1000001");
    expect(body.results).toEqual([{ code: "1000001", address: "東京都千代田区千代田", match: "exact" }]);
    expect(body.attribution).toEqual(["郵便番号データ（日本郵便株式会社）"]);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    // Once the file is open: a dictionary block and a payload block.
    const again = await (await call("/v1/jp-postal?q=1000002")).json<Answer>();
    expect(again.cost.range_reads).toBe(2);
  });

  it("lists the codes a prefix of digits begins", async () => {
    const body = await (await call("/v1/jp-postal?q=10000&limit=3")).json<Answer>();
    expect(body.results.map((r: Answer) => r.code)).toEqual(["1000000", "1000001", "1000002"]);
    expect(body.results.every((r: Answer) => r.match === "prefix")).toBe(true);
  });

  it("answers an address with every code it has, notes and all", async () => {
    const body = await (await call("/v1/jp-postal?q=" + encodeURIComponent("北海道 札幌市中央区大通西"))).json<Answer>();
    expect(body.by).toBe("address");
    expect(body.results).toEqual([
      { code: "0600042", address: "北海道札幌市中央区大通西（１〜１９丁目）", match: "exact" },
      { code: "0640820", address: "北海道札幌市中央区大通西（２０〜２８丁目）", match: "exact" },
    ]);
  });

  it("finds the town an address typed past it is in", async () => {
    const body = await (await call("/v1/jp-postal?q=" + encodeURIComponent("北海道札幌市中央区大通西5丁目"))).json<Answer>();
    expect(body.results.map((r: Answer) => [r.code, r.match])).toEqual([["0600042", "within"], ["0640820", "within"]]);
  });

  it("refuses more than seven digits", async () => {
    const res = await call("/v1/jp-postal?q=10000010");
    expect(res.status).toBe(400);
  });
});

describe("/v1/jp-address", () => {
  it("completes a town, normalized as the file is, with its point", async () => {
    const res = await call("/v1/jp-address?q=" + encodeURIComponent("東京都千代田区丸の内"));
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.results.map((r: Answer) => r.address)).toEqual([
      "東京都千代田区丸の内1丁目", "東京都千代田区丸の内2丁目", "東京都千代田区丸の内3丁目",
    ]);
    expect(body.results[0]).toEqual({
      address: "東京都千代田区丸の内1丁目", lat: 35.68156, lon: 139.767201, position_from: "self", match: "prefix",
      level: "town", municipality_code: "13101", area_codes: ["13101001001"],
      bbox: [139.76025, 35.67722, 139.77065, 35.68572], population: 10, households: 10,
    });
    expect(body.attribution).toEqual(["アドレス・ベース・レジストリ（デジタル庁）, CC BY 4.0"]);
    expect(body.license).toEqual(["CC-BY-4.0"]);
    const again = await (await call("/v1/jp-address?q=" + encodeURIComponent("東京都千代田区大手町"))).json<Answer>();
    expect(again.results.length).toBeGreaterThan(0);
    expect(again.cost.range_reads).toBe(2);
  });

  it("finds the town of a street address, written any way", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("東京都千代田区丸の内一丁目９－１"))).json<Answer>();
    expect(body.normalized).toBe("東京都千代田区丸の内1丁目9-1");
    expect(body.results.map((r: Answer) => [r.address, r.match])).toEqual([["東京都千代田区丸の内1丁目", "within"]]);
  });

  it("reads the first number of a hyphenated block address as its chome", async () => {
    expect(chomeReading("東京都千代田区丸の内1-9-1")).toBe("東京都千代田区丸の内1丁目9-1");
    expect(chomeReading("東京都千代田区丸の内1丁目9-1")).toBeNull();
    expect(chomeReading("東京都利島村")).toBeNull();
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("東京都千代田区丸の内１－９－１"))).json<Answer>();
    expect(body.results.map((r: Answer) => [r.address, r.match])).toEqual([["東京都千代田区丸の内1丁目", "within"]]);
  });

  it("says when a point is its municipality's", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("東京都利島村"))).json<Answer>();
    expect(body.results).toEqual([{
      address: "東京都利島村", lat: 34.529354, lon: 139.282584, position_from: "municipality", match: "exact",
      level: "municipality", municipality_code: "13362", area_codes: [],
      bbox: [139.26722, 34.5109, 139.29295, 34.53401], population: 327, households: 193,
    }]);
  });

  it("lists what an address begins by households, most first, when asked", async () => {
    const q = encodeURIComponent("東京都渋谷区");
    const plain = await (await call(`/v1/jp-address?q=${q}&limit=3`)).json<Answer>();
    expect(plain.results.map((r: Answer) => r.address)).toEqual(["東京都渋谷区", "東京都渋谷区上原1丁目", "東京都渋谷区上原2丁目"]);
    const ranked = await (await call(`/v1/jp-address?q=${q}&limit=4&order=households`)).json<Answer>();
    expect(ranked.results.map((r: Answer) => [r.address, r.households])).toEqual([
      ["東京都渋谷区", 149967], ["東京都渋谷区代々木4丁目", 4346], ["東京都渋谷区幡ヶ谷2丁目", 4290], ["東京都渋谷区幡ヶ谷3丁目", 4011],
    ]);
    expect((await call(`/v1/jp-address?q=${q}&order=size`)).status).toBe(400);
  });

  it("gives a fuzzy result its census areas from the exact file", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("千代田区丸の内"))).json<Answer>();
    expect(body.results[0]).toMatchObject({ address: "東京都千代田区丸の内1丁目", match: "fuzzy", area_codes: ["13101001001"], level: "town" });
  });

  it("finds a town by most of its bigrams when it begins no address", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("千代田区丸の内"))).json<Answer>();
    expect(body.results.slice(0, 3).map((r: Answer) => r.address)).toEqual([
      "東京都千代田区丸の内1丁目", "東京都千代田区丸の内3丁目", "東京都千代田区丸の内2丁目",
    ]);
    expect(body.results[0]).toMatchObject({ lat: 35.68156, lon: 139.767201, position_from: "self", match: "fuzzy" });
    expect(body.results[0].score).toBeGreaterThan(body.results[3].score);
  });

  it("puts a municipality typed alone above the towns named after it", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("和光市"))).json<Answer>();
    expect(body.results[0]).toMatchObject({ address: "埼玉県和光市", position_from: "municipality", match: "fuzzy" });
    const fuchu = await (await call("/v1/jp-address?q=" + encodeURIComponent("府中市"))).json<Answer>();
    expect(fuchu.results.slice(0, 2).map((r: Answer) => r.address).sort()).toEqual(["広島県府中市", "東京都府中市"]);
  });

  it("does not guess when the address begins a town", async () => {
    const body = await (await call("/v1/jp-address?q=" + encodeURIComponent("東京都千代田区丸の口"))).json<Answer>();
    expect(body.results.map((r: Answer) => [r.address, r.match])).toEqual([["東京都千代田区", "within"]]);
  });

});

describe("/v1/places/near", () => {
  it("names the places nearest a point, with how far each is, its country and the file's credit", async () => {
    const res = await call("/v1/places/near?lat=35.0&lon=135.76&limit=3");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.results[0]).toMatchObject({ source: "geonames:1857910", name: "Kyoto", name_default: "Kyoto", country: "JP", population: 1463723 });
    expect(body.results[0].distance_m).toBeGreaterThan(2000);
    expect(body.results[0].distance_m).toBeLessThan(3000);
    expect(body.results).toHaveLength(3);
    expect(body.attribution).toEqual(["GeoNames (geonames.org), CC BY 4.0"]);
    expect(body.license).toEqual(["CC-BY-4.0"]);
    expect(body.cost.range_reads).toBeGreaterThan(0);
    for (const r of body.results) expect(r.distance_m).toBeLessThanOrEqual(20_000);
  });

  it("puts a better-known place a little farther above a lesser one a little nearer", async () => {
    // Between Kyoto (rank 60) and Ōtsu (33), nearer Ōtsu.
    const { results }: Answer = await (await call("/v1/places/near?lat=35.00906&lon=135.81816")).json();
    expect(results.slice(0, 2).map((r: Answer) => r.name)).toEqual(["Kyoto", "Ōtsu"]);
    expect(results[1].distance_m).toBeLessThan(results[0].distance_m);
  });

  it("gives names in the language asked for", async () => {
    const body = await (await call("/v1/places/near?lat=35.0&lon=135.76&lang=ja")).json<Answer>();
    expect(body.lang).toBe("ja");
    expect(body.results[0]).toMatchObject({ name: "京都市", name_lang: "ja", name_default: "Kyoto" });
  });

  it("says it varies by Accept-Language only when no lang is given, and gives fewer than limit where there are fewer", async () => {
    const plain = await call("/v1/places/near?lat=24.34&lon=124.16&limit=50");
    expect(plain.headers.get("Vary")).toBe("Accept-Language");
    // Ishigaki: the fixture's only place within 20 km.
    expect((await plain.json<Answer>()).results.map((r: Answer) => r.name)).toEqual(["Ishigaki"]);
    expect((await call("/v1/places/near?lat=24.34&lon=124.16&lang=en")).headers.get("Vary")).toBeNull();
  });

  it("answers nothing at sea, past the cut-off", async () => {
    const res = await call("/v1/places/near?lat=30&lon=150");
    expect(res.status).toBe(200);
    expect((await res.json<Answer>()).results).toEqual([]);
  });

  it("refuses a point it cannot read, and a limit out of range", async () => {
    for (const q of ["", "lat=35", "lat=91&lon=0", "lat=35&lon=east", "lat=35&lon=135&limit=0", "lat=35&lon=135&limit=51", "lat=35&lon=135&lang=%%"]) {
      expect((await call(`/v1/places/near?${q}`)).status, q).toBe(400);
    }
  });

  it("is unavailable when the places manifest lists no near file", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(request("https://whereabouts.test/v1/places/near?lat=35&lon=135"), envWith({ PLACES_MANIFEST: "fixtures/pois/manifest.json" }), ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
  });

  it("lists the near file among the places files of /v1/datasets", async () => {
    const { datasets }: Answer = await (await call("/v1/datasets")).json();
    const places = datasets.find((d: Answer) => d.id === "places");
    expect(places.files.filter((f: Answer) => f.role === "places-near").map((f: Answer) => f.url)).toEqual(["/files/fixtures/near.mokuji"]);
  });
});

describe("nearbyFile", () => {
  it("refuses a file that does not say how its cells are made", async () => {
    const east = await MokujiIndex.open(new Blob([env.FIXTURE_EAST]));
    expect(() => nearbyFile({ path: "east.mokuji" }, east)).toThrow(/near_precisions/);
  });

  it("refuses to look up cells coarser than the file is numbered by", async () => {
    const file = nearbyFile({ path: "near.mokuji" }, await MokujiIndex.open(new Blob([env.FIXTURE_NEAR])));
    expect(file).toMatchObject({ precisions: [5, 4], numberedBy: 4 });
    await expect(nearby(file, { lat: 35, lon: 135.76 }, 3, { precisions: [3] })).rejects.toThrow(/numbered by cells of 4/);
    expect((await nearby(file, { lat: 35, lon: 135.76 }, 3, { precisions: [5] })).length).toBeLessThanOrEqual(3);
  });
});

describe("/v1/jp-reverse", () => {
  it("names the 町丁目 a point is in, from the polygons its cells name", async () => {
    const res = await call("/v1/jp-reverse?lat=35.681236&lon=139.767125");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body.cell).toBe("xn76urx");
    expect(body.results).toEqual([{
      address: "東京都千代田区丸の内1丁目", address_from: "registry", prefecture: "東京都", municipality: "千代田区",
      area: "丸の内1丁目", municipality_code: "13101", area_code: "13101001001", population: 10, households: 10,
      bbox: [139.76025, 35.67722, 139.77064, 35.68572],
    }]);
    expect(body.candidates).toBeGreaterThanOrEqual(1);
    expect(body.attribution[0]).toMatch(/^出典：政府統計の総合窓口/);
  });

  it("settles a boundary cell's candidates by the polygon, and gives it", async () => {
    // Tokyo Tower: its cell names three 町丁目.
    const body = await (await call("/v1/jp-reverse?lat=35.658581&lon=139.745433&geometry=1")).json<Answer>();
    expect(body.results.map((r: Answer) => r.address)).toEqual(["東京都港区芝公園4丁目"]);
    expect(body.candidates).toBeGreaterThan(1);
    const [ring] = body.results[0].rings;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring[0][0]).toBeCloseTo(139.74, 1);
  });

  it("answers far from Tokyo, and nothing at sea", async () => {
    const chichi = await (await call("/v1/jp-reverse?lat=27.094&lon=142.192")).json<Answer>();
    expect(chichi.results.map((r: Answer) => r.address)).toEqual(["東京都小笠原村父島字西町"]);
    expect(chichi.results[0].municipality).toBe("小笠原村");
    const sea = await (await call("/v1/jp-reverse?lat=30&lon=140")).json<Answer>();
    expect(sea.results).toEqual([]);
  });

  it("writes a 郡 as the registry does, and the census's names where the registry has none", async () => {
    const { reverseResult } = await import("@reearth/whereabouts/internal/jp");
    const { jaAddress } = await import("mokuji");
    const fields = ["KEY_CODE", "PREF_NAME", "MUNICIPALITY", "S_NAME", "LINKED_ADDRESS"];
    const matsumae = await (await call("/v1/jp-reverse?lat=41.36237&lon=139.78404")).json<Answer>();
    expect(matsumae.results[0]).toMatchObject({
      address: "北海道松前郡松前町字小島", prefecture: "北海道", municipality: "松前郡松前町", area: "字小島",
      municipality_code: "01331", address_from: "registry",
    });
    // No 町字 of the registry is named so: the census's names, normalized.
    expect(reverseResult("232113070\x1f愛知県\x1f豊田市\x1f小原大倉町\x1f", fields, jaAddress)).toEqual({
      address: "愛知県豊田市小原大倉町", address_from: "census", prefecture: "愛知県", municipality: "豊田市",
      area: "小原大倉町", municipality_code: "23211", area_code: "232113070",
    });
    expect(reverseResult("13103010004\x1f東京都\x1f港区\x1f芝公園四丁目\x1f", fields, jaAddress).address).toBe("東京都港区芝公園4丁目");
    // A file without the fields: its label as it is.
    expect(reverseResult("東京都港区芝公園四丁目", null, jaAddress)).toEqual({ address: "東京都港区芝公園四丁目" });
  });

  it("gives a polygon as GeoJSON, its holes told apart", async () => {
    // 福生市大字福生二宮: an outline with an area inside it that is not it.
    const body = await (await call("/v1/jp-reverse?lat=35.7357&lon=139.3398&geometry=geojson")).json<Answer>();
    expect(body.results.map((r: Answer) => r.area_code)).toEqual(["132180130"]);
    const { geometry, rings } = body.results[0];
    expect(rings).toBeUndefined();
    expect(geometry.type).toBe("Polygon");
    expect(geometry.coordinates.length).toBe(2);
  });

  it("names a ward of Hamamatsu as it is since 2024", async () => {
    const body = await (await call("/v1/jp-reverse?lat=34.7112&lon=137.7265")).json<Answer>();
    expect(body.results[0]).toMatchObject({
      address: "静岡県浜松市中央区元城町", address_from: "registry", municipality: "浜松市中央区",
      municipality_code: "22138", area_code: "221310040",
    });
  });

  it("refuses a point that is not one", async () => {
    expect((await call("/v1/jp-reverse?lat=35.6")).status).toBe(400);
    expect((await call("/v1/jp-reverse?lat=95&lon=139")).status).toBe(400);
    expect((await call("/v1/jp-reverse?lat=35.6&lon=abc")).status).toBe(400);
  });
});

describe("/v1/jp-reverse by address and code", () => {
  const udagawa = {
    address: "東京都渋谷区宇田川町", address_from: "registry", prefecture: "東京都", municipality: "渋谷区", area: "宇田川町",
    municipality_code: "13113", area_code: "131130180", population: 813, households: 590, level: "area",
    bbox: [139.69462, 35.65958, 139.70079, 35.66473],
  };

  it("gives the census areas of a town by its address", async () => {
    const res = await call("/v1/jp-reverse?address=" + encodeURIComponent("東京都渋谷区宇田川町") + "&geometry=1");
    expect(res.status).toBe(200);
    const body = await res.json<Answer>();
    expect(body).toMatchObject({ address: "東京都渋谷区宇田川町", normalized: "東京都渋谷区宇田川町", by: "address", match: "exact", matched: 1 });
    const { rings, ...rest } = body.results[0];
    expect(rest).toEqual(udagawa);
    expect(rings[0][0]).toEqual(rings[0][rings[0].length - 1]);
    expect(body.attribution[0]).toMatch(/^出典：政府統計の総合窓口/);
  });

  it("gives an area by its code, nine digits or padded to eleven", async () => {
    for (const code of ["131130180", "13113018000"]) {
      const body = await (await call(`/v1/jp-reverse?area_code=${code}`)).json<Answer>();
      expect(body).toMatchObject({ area_code: code, by: "code", match: "exact", matched: 1 });
      expect(body.results).toEqual([udagawa]);
    }
  });

  it("finds the town of an address typed past it", async () => {
    const body = await (await call("/v1/jp-reverse?address=" + encodeURIComponent("東京都渋谷区宇田川町２１－１"))).json<Answer>();
    expect(body.match).toBe("within");
    expect(body.results.map((r: Answer) => r.area_code)).toEqual(["131130180"]);
  });

  it("reads a hyphenated block address's first number as its chome, as /v1/jp-address does", async () => {
    const body = await (await call("/v1/jp-reverse?address=" + encodeURIComponent("東京都千代田区丸の内1-9-1"))).json<Answer>();
    expect(body.match).toBe("within");
    expect(body.results.map((r: Answer) => r.area_code)).toEqual(["13101001001"]);
  });

  it("gives several areas at once, as a town's area_codes list them", async () => {
    const body = await (await call("/v1/jp-reverse?area_code=13101001001,13101001002,131130180,99999999999")).json<Answer>();
    expect(body.matched).toBe(3);
    expect(body.results.map((r: Answer) => r.area_code)).toEqual(["13101001001", "13101001002", "131130180"]);
    const mixed = await (await call("/v1/jp-reverse?area_code=13113,131130180")).json<Answer>();
    expect(mixed.results.map((r: Answer) => r.level)).toEqual(["municipality", "area"]);
    expect((await call("/v1/jp-reverse?area_code=" + Array.from({ length: 201 }, (_, i) => String(131130000 + i)).join(","))).status).toBe(400);
  });

  it("gives a municipality and a prefecture, by name or code, as GeoJSON", async () => {
    const shibuya = await (await call("/v1/jp-reverse?address=" + encodeURIComponent("東京都渋谷区") + "&geometry=geojson")).json<Answer>();
    expect(shibuya.match).toBe("exact");
    const { geometry, ...rest } = shibuya.results[0];
    expect(rest).toEqual({
      address: "東京都渋谷区", level: "municipality", prefecture: "東京都", municipality: "渋谷区", municipality_code: "13113",
      population: 243883, households: 149967, bbox: [139.66134, 35.64157, 139.72391, 35.69213],
    });
    expect(geometry.type).toBe("Polygon");
    const tokyo = await (await call("/v1/jp-reverse?area_code=13")).json<Answer>();
    expect(tokyo.results[0]).toMatchObject({ address: "東京都", level: "prefecture", municipality: "", municipality_code: "13" });
    expect(tokyo.results[0].geometry).toBeUndefined();
    const byCode = await (await call("/v1/jp-reverse?area_code=22138")).json<Answer>();
    expect(byCode.results[0]).toMatchObject({ address: "静岡県浜松市中央区", level: "municipality" });
  });

  it("answers nothing for an address it has no area for, and refuses what is not a question", async () => {
    const none = await (await call("/v1/jp-reverse?address=" + encodeURIComponent("北海道"))).json<Answer>();
    expect(none).toMatchObject({ match: null, matched: 0, results: [] });
    expect((await call("/v1/jp-reverse?area_code=1311")).status).toBe(400);
    expect((await call("/v1/jp-reverse?address=x&area_code=13")).status).toBe(400);
    expect((await call("/v1/jp-reverse?address=x&lat=35&lon=139")).status).toBe(400);
    expect((await call("/v1/jp-reverse?address=x&geometry=svg")).status).toBe(400);
  });
});

describe("geojsonOf", () => {
  const square = (x: number, y: number, size: number, clockwise = false): [number, number][] => {
    const ring: [number, number][] = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
    return clockwise ? ring.reverse() : ring;
  };

  it("tells an outline's holes from its islands, and turns each the way GeoJSON has it", async () => {
    const { geojsonOf, bboxOf } = await import("@reearth/whereabouts/internal/jp");
    // A field (0..10) with a pond (2..8), an island in the pond (4..6), and
    // a second field apart (20..22), given in no order and turned every way.
    const island = square(4, 4, 2, true);
    const pond = square(2, 2, 6);
    const field = square(0, 0, 10, true);
    const apart = square(20, 0, 2);
    const g = geojsonOf([island, pond, field, apart]);
    expect(g.type).toBe("MultiPolygon");
    if (g.type !== "MultiPolygon") return;
    expect(g.coordinates.length).toBe(3);
    const [outer, second, third] = g.coordinates;
    // The field first, with the pond as its hole; the island and the field
    // apart, each an outline of its own.
    expect(outer.length).toBe(2);
    expect(bboxOf([outer[0]])).toEqual([0, 0, 10, 10]);
    expect(bboxOf([outer[1]])).toEqual([2, 2, 8, 8]);
    const area = (ring: [number, number][]) => ring.slice(0, -1).reduce((s, [x, y], i) => s + x * ring[i + 1][1] - ring[i + 1][0] * y, 0);
    expect(area(outer[0])).toBeGreaterThan(0);
    expect(area(outer[1])).toBeLessThan(0);
    expect([second, third].map((p) => bboxOf([p[0]])).sort()).toEqual([[20, 0, 22, 2], [4, 4, 6, 6]].sort());
    expect([second, third].every((p) => p.length === 1 && area(p[0]) > 0)).toBe(true);
  });

  it("reads two areas that touch at a corner as two outlines, and one ring as a Polygon", async () => {
    const { geojsonOf } = await import("@reearth/whereabouts/internal/jp");
    const g = geojsonOf([square(0, 0, 1), square(1, 1, 1)]);
    expect(g.type).toBe("MultiPolygon");
    const one = geojsonOf([square(0, 0, 1, true)]);
    expect(one).toEqual({ type: "Polygon", coordinates: [square(0, 0, 1)] });
  });
});

describe("operations.snapshot.tsv", () => {
  const rows = operations.split("\n").slice(1).filter(Boolean).map((line) => line.split("\t"));
  const probes = rows.filter(([op, cls, probe]) => op.startsWith("route ") && cls === "public" && probe !== "-").map(([, , probe]) => probe);
  const withKey = (probe: string, key: string) =>
    probe.includes("{key}") ? probe.replace("{key}", key) : `${probe}${probe.includes("?") ? "&" : "?"}file=${key}`;

  it("lists probes for the public routes", () => {
    expect(probes.length).toBeGreaterThan(10);
  });

  it.each(probes)("answers %s anonymously", async (probe) => {
    const res = await call(withKey(probe, "fixtures/east.mokuji"), NO_CACHE);
    expect([401, 403]).not.toContain(res.status);
    expect(res.status).toBeLessThan(500);
  });

  it.each(probes)("answers %s for a key under _private/ as for a missing key", async (probe) => {
    await env.reearth_places.put("_private/tools/east.mokuji", env.FIXTURE_EAST);
    const hidden = await call(withKey(probe, "_private/tools/east.mokuji"), NO_CACHE);
    const missing = await call(withKey(probe, "_private/tools/none.mokuji"), NO_CACHE);
    expect(hidden.status).toBe(missing.status);
    if (probe.includes("{key}")) expect(await hidden.text()).toBe(await missing.text());
  });
});

// docs/openapi.json, served at /openapi.json (scripts/build-site.py), kept in
// step with the code: it has every public route and every query parameter of
// operations.snapshot.tsv, which check-operations.ts reads from the code, and
// what the Worker answers is what it describes.
describe("docs/openapi.json", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Schema = any;
  const spec: Schema = JSON.parse(openapiText);
  const rows = operations.split("\n").slice(1).filter(Boolean).map((line) => line.split("\t"));
  const publicRows = rows.filter(([, cls]) => cls === "public").map(([op]) => op.split(" "));

  // A route row as the definition's paths, for the rows not written as one.
  const PATHS_OF: Record<string, string[]> = {
    "/files/": ["/files/{key}", "/files/{id}/SHA256SUMS"],
    "/^\\/attribution\\/([a-z0-9-]+)\\.txt$/": ["/attribution/{id}.txt"],
  };
  // The functions whose parameters each path reads (src/index.ts route, ask
  // and search; src/jp.ts; src/places-near.ts; src/route.ts), and the parameters its own
  // function reads that it does not take: /v1/places and /v1/jp-pois set
  // types= and drop file= (ask).
  const READS: Record<string, { own: string[]; also?: string[]; not?: string[] }> = {
    "/v1/autocomplete": { own: ["parseAutocomplete", "parseLang"] },
    "/v1/places": { own: ["parseAutocomplete", "parseLang"], not: ["types", "file"] },
    "/v1/places/near": { own: ["parseNear", "parseLang"] },
    "/v1/jp-pois": { own: ["parseAutocomplete", "parseLang"], not: ["types", "file"] },
    "/v1/search": { own: ["search"], also: ["parseAutocomplete", "parseLang", "parseJp"] },
    "/v1/jp-postal": { own: ["parseJp"] },
    "/v1/jp-address": { own: ["parseJp"] },
    "/v1/jp-reverse": { own: ["parseReverse"] },
    "/v1/jp-route": { own: ["parseRoute"] },
  };
  // A parameter read by a name held in a variable (parseReverse, parseNear).
  const NAMES: Record<string, string[]> = { "(name)": ["lat", "lon"], "(by[0])": ["address", "area_code"] };

  const paramRows = publicRows
    .filter(([kind]) => kind === "param")
    .map(([, fn, name]) => ({ fn, name, names: name.startsWith("(") ? NAMES[name] : [name] }));

  function resolve(s: Schema): Schema {
    while (s?.$ref) {
      const ref: string = s.$ref;
      s = ref.slice(2).split("/").reduce((o: Schema, k: string) => o?.[k], spec);
      if (!s) throw new Error(`unresolved ${ref}`);
    }
    return s;
  }
  const queryParams = (path: string): string[] =>
    (spec.paths[path]?.get?.parameters ?? []).map(resolve).filter((p: Schema) => p.in === "query").map((p: Schema) => p.name);

  it("has a path for every public route, and none other", () => {
    const routes = publicRows.filter(([kind]) => kind === "route").map(([, path]) => path);
    expect(routes.filter((r) => !r.startsWith("/") || (r.includes("^") && !PATHS_OF[r]))).toEqual([]);
    const expected = routes.flatMap((r) => PATHS_OF[r] ?? [r]).sort();
    expect(Object.keys(spec.paths).sort()).toEqual(expected);
  });

  it("knows which parameters each path reads", () => {
    const fns = new Set(Object.values(READS).flatMap((r) => [...r.own, ...(r.also ?? [])]));
    expect(paramRows.filter((r) => !fns.has(r.fn) || !r.names).map((r) => `${r.fn} ${r.name}`)).toEqual([]);
  });

  it.each(Object.keys(READS))("lists the query parameters %s takes, and no others", (path) => {
    const { own, also = [], not = [] } = READS[path];
    const listed = queryParams(path);
    const taken = paramRows.filter((r) => own.includes(r.fn)).flatMap((r) => r.names).filter((n) => !not.includes(n));
    expect(taken.filter((n) => !listed.includes(n))).toEqual([]);
    const known = paramRows.filter((r) => own.includes(r.fn) || also.includes(r.fn)).flatMap((r) => r.names).filter((n) => !not.includes(n));
    expect(listed.filter((n) => !known.includes(n))).toEqual([]);
  });

  /** Where `value` differs from `schema`: its type, enum or const, a
   * required field missing, or a field the schema does not declare (stricter
   * than OpenAPI, so that a field the Worker adds is described too); a oneOf
   * that more than one alternative matches. `extra` are the fields an
   * allOf's other branches declare. */
  function differences(value: unknown, schema: Schema, at: string, extra: Set<string> = new Set()): string[] {
    const s = resolve(schema);
    if (s.allOf) {
      const props = (b: Schema): string[] => {
        const r = resolve(b);
        return [...Object.keys(r.properties ?? {}), ...(r.oneOf ?? r.anyOf ?? []).flatMap(props)];
      };
      return s.allOf.flatMap((b: Schema, i: number) =>
        differences(value, b, at, new Set([...extra, ...s.allOf.filter((_: Schema, j: number) => j !== i).flatMap(props)])),
      );
    }
    const alternatives: Schema[] | undefined = s.oneOf ?? s.anyOf;
    if (alternatives) {
      const each = alternatives.map((b) => differences(value, b, at, extra));
      const matched = each.filter((d) => d.length === 0).length;
      if (s.oneOf && matched > 1) return [`${at}: ${matched} alternatives of oneOf match`];
      return matched ? [] : [`${at}: none of the alternatives (${each.map((d) => d[0]).join("; ")})`];
    }
    if ("const" in s && value !== s.const) return [`${at}: not ${JSON.stringify(s.const)}`];
    if (s.enum && !s.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not in the enum`];
    if (s.type) {
      const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
      const is = (t: string) =>
        t === "null" ? value === null
        : t === "integer" ? Number.isInteger(value)
        : t === "array" ? Array.isArray(value)
        : t === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
        : typeof value === t;
      if (!types.some(is)) return [`${at}: ${JSON.stringify(value)?.slice(0, 40)} is not ${types.join(" or ")}`];
    }
    if (Array.isArray(value)) {
      return value.flatMap((v, i) => {
        const item = s.prefixItems?.[i] ?? s.items;
        return item ? differences(v, item, `${at}[${i}]`) : [];
      });
    }
    if (typeof value === "object" && value !== null) {
      const o = value as Record<string, unknown>;
      const missing = (s.required ?? []).filter((k: string) => !(k in o)).map((k: string) => `${at}.${k}: missing`);
      return [
        ...missing,
        ...Object.entries(o).flatMap(([k, v]) => {
          if (s.properties?.[k]) return differences(v, s.properties[k], `${at}.${k}`);
          if (typeof s.additionalProperties === "object") return differences(v, s.additionalProperties, `${at}.${k}`);
          if (s.additionalProperties === true || extra.has(k) || !s.properties) return [];
          return [`${at}.${k}: not in the definition`];
        }),
      ];
    }
    return [];
  }

  const e = encodeURIComponent;
  const ASKED: [string, number][] = [
    ["/v1/places/near?lat=35.0&lon=135.76", 200],
    ["/v1/places/near?lat=35", 400],
    ["/v1/autocomplete?q=na", 200],
    [`/v1/autocomplete?q=${e("東京")}&types=place,poi&near=35.68,139.76&lang=en`, 200],
    ["/v1/places?q=na&prefer=JP", 200],
    [`/v1/jp-pois?q=${e("東京")}&near=35.68,139.76`, 200],
    ["/v1/jp-postal?q=1000001", 200],
    [`/v1/jp-postal?q=${e("東京都千代田区")}`, 200],
    [`/v1/jp-address?q=${e("東京")}`, 200],
    [`/v1/jp-address?q=${e("東京都千代田区丸の内1-9-1")}&order=households`, 200],
    [`/v1/jp-address?q=${e("千代田区丸の内")}`, 200],
    ["/v1/jp-reverse?lat=35.681236&lon=139.767125&geometry=1", 200],
    ["/v1/jp-reverse?lat=35.681236&lon=139.767125&geometry=geojson", 200],
    [`/v1/jp-reverse?address=${e("東京都渋谷区宇田川町")}&geometry=geojson`, 200],
    ["/v1/jp-reverse?area_code=131130180&geometry=1", 200],
    [`/v1/jp-reverse?address=${e("東京都渋谷区")}`, 200],
    [`/v1/search?q=${e("東京")}`, 200],
    ["/v1/search?q=1000001&datasets=jp-postal,jp-address", 200],
    ["/v1/datasets", 200],
    ["/v1/jp-route?mode=walk&points=139.7,35.66;139.7028,35.6618", 200],
    ["/v1/jp-route?mode=drive&points=139.6,35.614368;139.636465,35.614368", 200],
    ["/v1/jp-route?mode=walk&points=139.7,35.66;139.9,35.9", 200],
    ["/v1/places", 400],
    ["/v1/jp-route?mode=fly&points=0,0;1,1", 400],
    ["/v1/search?q=9999999&datasets=jp-postal,jp-address", 200],
    ["/v1/autocomplete?q=na&file=fixtures/none.mokuji", 404],
    ["/files/fixtures/none.mokuji", 404],
    ["/files/fixtures/SHA256SUMS", 200],
    ["/files/fixtures/route/jp-walk/SHA256SUMS", 200],
    ["/attribution", 200],
    ["/ja/attribution", 200],
    ["/attribution/places.txt", 200],
    ["/attribution/none.txt", 404],
  ];

  // The path a request is answered at: of the templates it fits, the one
  // with the most written out (/files/{id}/SHA256SUMS before /files/{key}).
  const templateOf = (pathname: string) =>
    Object.keys(spec.paths)
      .filter((p) => new RegExp(`^${p.split(/\{[^}]+\}/).map((s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join(".+")}$`).test(pathname))
      .sort((a, b) => b.replace(/\{[^}]+\}/g, "").length - a.replace(/\{[^}]+\}/g, "").length)[0];

  it.each(ASKED)("describes what %s answers (%i)", async (path, status) => {
    const res = await call(path, NO_CACHE);
    expect(res.status).toBe(status);
    const template = templateOf(path.split("?")[0]);
    expect(template).toBeDefined();
    const response = resolve(spec.paths[template].get.responses[String(status)]);
    const [type, { schema }] = Object.entries<Schema>(response.content)[0];
    expect(res.headers.get("Content-Type")).toMatch(new RegExp(`^${type}`));
    if (type === "application/json") expect(differences(await res.json(), schema, "$")).toEqual([]);
  });
});
