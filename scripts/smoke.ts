#!/usr/bin/env node
// Post-deploy smoke test over the public API. Exits non-zero if a check
// fails, so the Deploy workflow goes red instead of leaving a broken Worker
// in production.
//
// Each endpoint is asked one question whose answer is known, under a URL of
// its own and with `Cache-Control: no-cache`, so that neither the edge's
// copy of an answer nor the Worker's answer cache stands in for the read
// path, and /v1/datasets is followed to every manifest and to the
// first bytes of every segment, so a manifest that names a missing file fails
// here rather than on a user's query.
//
// Usage: node scripts/smoke.ts [--base=https://whereabouts.reearth.land]

// A module, for its top-level awaits: TypeScript reads a file that imports
// and exports nothing as a script.
export {};

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true];
  })
);
// A bare --base is `true`, and asks for "true…", as it always has.
const BASE = String(args.base ?? "https://whereabouts.reearth.land");
// A new version can take a few seconds to reach every data center.
const ATTEMPTS = 5;
const RETRY_MS = 3000;

const failures: string[] = [];
const ok = (label: string) => console.log(`ok      ${label}`);
const fail = (label: string, why: string) => {
  console.error(`FAIL    ${label} — ${why}`);
  failures.push(label);
};

// The edge keeps an answer for as long as its Cache-Control says (five minutes
// for an API answer), whatever a request's own Cache-Control asks, so a
// version just deployed is asked under a URL no one has asked before. The
// Worker ignores the parameter.
const RUN = `smoke-${Date.now()}`;
const bust = (path: string) => `${path}${path.includes("?") ? "&" : "?"}_smoke=${RUN}`;

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      const res = await fetch(BASE + bust(path), { headers: { "Cache-Control": "no-cache", ...headers } });
      if (res.status < 500) return res;
      last = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  throw last;
}

/** What a check makes of an answer: why it fails, or null. */
type Test = (res: Response) => Promise<string | null> | string | null;

async function check(label: string, path: string, test: Test, headers?: Record<string, string>) {
  try {
    const res = await get(path, headers);
    const why = await test(res);
    if (why) fail(label, why);
    else ok(label);
  } catch (e) {
    fail(label, String((typeof e === "object" && e !== null && "message" in e ? e.message : undefined) ?? e));
  }
}

// Answers are JSON from the network, so each test reads them as unknown, by
// these: an answer's rows under `key`, or an object's own fields. A shape
// that is not there fails the check, as reading into it always did.
type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null;
const fields = (v: unknown): Row => (isRow(v) ? v : {});
const rows = (v: unknown, key = "results"): Row[] => {
  const list = fields(v)[key];
  if (!Array.isArray(list) || !list.every(isRow)) throw new Error(`no ${key} in ${JSON.stringify(v)?.slice(0, 200)}`);
  return list;
};

const json = (want: (body: unknown) => string | null) => async (res: Response) => {
  if (res.status !== 200) return `HTTP ${res.status}`;
  return want(await res.json());
};
const q = (s: string) => encodeURIComponent(s);

// The site (site/, as static assets): the page and the shared nav bar.
await check("page", "/", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes('<html lang="en"') ? null : "not the English page"
);
await check("page, Japanese", "/ja/", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes('<html lang="ja"') ? null : "not the Japanese page"
);
await check("attribution", "/attribution", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes('id="jp-pois"') ? null : "no jp-pois"
);
await check("attribution, as text", "/attribution/jp-pois.txt", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes("Credits / 出典") ? null : "no credits"
);
await check("nav bar", "/reearth-nav.js", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes('"whereabouts"') ? null : "no Whereabouts in it"
);
await check("autocomplete, planet", `/v1/autocomplete?q=tokyo&lang=en`, json((b) =>
  rows(b)[0]?.name === "Tokyo" ? null : `first result ${JSON.stringify(rows(b)[0]?.name)}`
));
await check("autocomplete, a country", `/v1/autocomplete?q=${q("東京タ")}&countries=JP&lang=ja`, json((b) =>
  rows(b).some((r) => r.name === "東京タワー") ? null : "no 東京タワー"
));
await check("autocomplete, POIs near a point", `/v1/autocomplete?q=${q("東京タワー")}&types=poi&near=35.6586,139.7454`, json((b) =>
  rows(b).length && Number(rows(b)[0].distance_m) < 1000 ? null : `first result ${rows(b)[0]?.distance_m} m away`
));
await check("jp-postal, code", `/v1/jp-postal?q=100-0001`, json((b) =>
  rows(b)[0]?.address === "東京都千代田区千代田" ? null : `first result ${JSON.stringify(rows(b)[0])}`
));
await check("jp-postal, address", `/v1/jp-postal?q=${q("北海道札幌市中央区大通西")}`, json((b) =>
  rows(b).length === 2 ? null : `${rows(b).length} results`
));
await check("jp-address, within", `/v1/jp-address?q=${q("東京都千代田区丸の内1-9-1")}`, json((b) =>
  rows(b)[0]?.address === "東京都千代田区丸の内1丁目" && rows(b)[0].match === "within" ? null : JSON.stringify(rows(b)[0])
));
await check("jp-address, fuzzy", `/v1/jp-address?q=${q("和光市")}`, json((b) =>
  rows(b)[0]?.address === "埼玉県和光市" && rows(b)[0].match === "fuzzy" ? null : JSON.stringify(rows(b)[0])
));
await check("jp-reverse, Tokyo Tower", `/v1/jp-reverse?lat=35.658581&lon=139.745433`, json((b) =>
  rows(b).map((r) => r.address).join() === "東京都港区芝公園4丁目" && rows(b)[0].municipality_code === "13103"
    ? null : JSON.stringify(rows(b))
));
await check("places, its own endpoint", `/v1/places?q=tokyo&lang=en`, json((b) =>
  rows(b)[0]?.name === "Tokyo" ? null : `first result ${JSON.stringify(rows(b)[0]?.name)}`
));
await check("places, near a point", `/v1/places/near?lat=25.7907&lon=-80.13&limit=3`, json((b) =>
  rows(b)[0]?.name === "Miami Beach" ? null : `first result ${JSON.stringify(rows(b)[0]?.name)}`
));
await check("places, near nothing", `/v1/places/near?lat=30&lon=-40`, json((b) =>
  rows(b).length === 0 ? null : `results ${JSON.stringify(rows(b).map((r) => r.name))}`
));
await check("jp-pois, its own endpoint", `/v1/jp-pois?q=${q("羽田空港")}`, json((b) =>
  rows(b)[0]?.name === "東京国際空港" ? null : `first result ${JSON.stringify(rows(b)[0]?.name)}`
));
await check("search, several at once", `/v1/search?q=${q("東京")}&limit=2`, json((b) =>
  ["places", "jp-pois", "jp-address"].every((id) => fields(fields(fields(b).sections)[id]).status === 200)
    ? null : JSON.stringify(Object.keys(fields(fields(b).sections)))
));
await check("download.sh", "/download.sh", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes("SHA256SUMS") ? null : "not the downloader"
);
await check("SHA256SUMS", "/files/jp-postal/SHA256SUMS", async (res) => {
  if (res.status !== 200) return `HTTP ${res.status}`;
  const lines = (await res.text()).trimEnd().split("\n");
  return lines.every((l) => /^[0-9a-f]{64}  \S+$/.test(l)) && (lines.at(-1) ?? "").endsWith("  manifest.json") ? null : lines.slice(0, 2).join(" | ");
});
await check("jp-reverse, at sea", `/v1/jp-reverse?lat=35.62&lon=139.83`, json((b) =>
  rows(b).length === 0 ? null : JSON.stringify(rows(b))
));

// Every collection the API serves, its manifest, and every segment and
// listed file's first bytes, at the length the manifest gives.
/** A collection as /v1/datasets lists it, as far as the checks below read
 * it: its manifest's URL and generation, and its files. */
interface Listed {
  id: unknown;
  manifest: string;
  generation: unknown;
  files: { role: unknown; url: string; length: unknown }[];
}
const asListed = (d: Row): Listed => {
  const files = rows(d, "files");
  if (typeof d.manifest !== "string" || !files.every((f) => typeof f.url === "string")) {
    throw new Error(`${JSON.stringify(d.id)} names no manifest or a file without a URL`);
  }
  // Each URL checked above; the rest is only compared and printed.
  return { id: d.id, manifest: d.manifest, generation: d.generation, files: files as Listed["files"] };
};
// The routing files the catalog lists after them (jp-drive, jp-walk) are
// not checked here: a collection's publish runs this and is put back when it
// fails, and the routing files have no smoke test of their own.
const catalog: Listed[] = [];
await check("datasets", "/v1/datasets", json((b) => {
  catalog.push(...rows(b, "datasets").map(asListed).filter((d) => d.id !== "jp-drive" && d.id !== "jp-walk"));
  const ids = catalog.map((d) => d.id).join(",");
  return ids === "places,jp-pois,jp-postal,jp-address,jp-reverse" ? null : `datasets ${ids}`;
}));
for (const d of catalog) {
  await check(`${d.id} manifest`, d.manifest, async (res) => {
    if (res.status !== 200) return `HTTP ${res.status}`;
    if (!res.headers.get("Content-Type")?.startsWith("application/json")) return `Content-Type ${res.headers.get("Content-Type")}`;
    return fields(await res.json()).generation === d.generation ? null : "generation differs from /v1/datasets";
  });
  // Country files are many and opened as a segment is; the first stands for them.
  const files = d.files.filter((f, i, all) => f.role !== "country" || all.findIndex((g) => g.role === "country") === i);
  for (const f of files) {
    await check(`${d.id} ${f.role} ${f.url}`, f.url, async (res) => {
      if (res.status !== 206) return `HTTP ${res.status}`;
      const range = res.headers.get("Content-Range");
      return range === `bytes 0-15/${f.length}` ? null : `Content-Range ${range}, manifest says ${f.length} bytes`;
    }, { Range: "bytes=0-15" });
  }
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
