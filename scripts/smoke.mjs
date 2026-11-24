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
// Usage: node scripts/smoke.mjs [--base=https://places.reearth.land]

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true];
  })
);
const BASE = args.base ?? "https://places.reearth.land";
// A new version can take a few seconds to reach every data center.
const ATTEMPTS = 5;
const RETRY_MS = 3000;

const failures = [];
const ok = (label) => console.log(`ok      ${label}`);
const fail = (label, why) => {
  console.error(`FAIL    ${label} — ${why}`);
  failures.push(label);
};

// The edge keeps an answer for as long as its Cache-Control says (five minutes
// for an API answer), whatever a request's own Cache-Control asks, so a
// version just deployed is asked under a URL no one has asked before. The
// Worker ignores the parameter.
const RUN = `smoke-${Date.now()}`;
const bust = (path) => `${path}${path.includes("?") ? "&" : "?"}_smoke=${RUN}`;

async function get(path, headers = {}) {
  let last;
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

async function check(label, path, test, headers) {
  try {
    const res = await get(path, headers);
    const why = await test(res);
    if (why) fail(label, why);
    else ok(label);
  } catch (e) {
    fail(label, String(e?.message ?? e));
  }
}

const json = (want) => async (res) => {
  if (res.status !== 200) return `HTTP ${res.status}`;
  return want(await res.json());
};
const q = (s) => encodeURIComponent(s);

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
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes('"places"') ? null : "no Places in it"
);
await check("autocomplete, planet", `/v1/autocomplete?q=tokyo&lang=en`, json((b) =>
  b.results[0]?.name === "Tokyo" ? null : `first result ${JSON.stringify(b.results[0]?.name)}`
));
await check("autocomplete, a country", `/v1/autocomplete?q=${q("東京タ")}&countries=JP&lang=ja`, json((b) =>
  b.results.some((r) => r.name === "東京タワー") ? null : "no 東京タワー"
));
await check("autocomplete, POIs near a point", `/v1/autocomplete?q=${q("東京タワー")}&types=poi&near=35.6586,139.7454`, json((b) =>
  b.results.length && b.results[0].distance_m < 1000 ? null : `first result ${b.results[0]?.distance_m} m away`
));
await check("jp-postal, code", `/v1/jp-postal?q=100-0001`, json((b) =>
  b.results[0]?.address === "東京都千代田区千代田" ? null : `first result ${JSON.stringify(b.results[0])}`
));
await check("jp-postal, address", `/v1/jp-postal?q=${q("北海道札幌市中央区大通西")}`, json((b) =>
  b.results.length === 2 ? null : `${b.results.length} results`
));
await check("jp-address, within", `/v1/jp-address?q=${q("東京都千代田区丸の内1-9-1")}`, json((b) =>
  b.results[0]?.address === "東京都千代田区丸の内1丁目" && b.results[0].match === "within" ? null : JSON.stringify(b.results[0])
));
await check("jp-address, fuzzy", `/v1/jp-address?q=${q("和光市")}`, json((b) =>
  b.results[0]?.address === "埼玉県和光市" && b.results[0].match === "fuzzy" ? null : JSON.stringify(b.results[0])
));
await check("jp-reverse, Tokyo Tower", `/v1/jp-reverse?lat=35.658581&lon=139.745433`, json((b) =>
  b.results.map((r) => r.address).join() === "東京都港区芝公園4丁目" && b.results[0].municipality_code === "13103"
    ? null : JSON.stringify(b.results)
));
await check("places, its own endpoint", `/v1/places?q=tokyo&lang=en`, json((b) =>
  b.results[0]?.name === "Tokyo" ? null : `first result ${JSON.stringify(b.results[0]?.name)}`
));
await check("jp-pois, its own endpoint", `/v1/jp-pois?q=${q("羽田空港")}`, json((b) =>
  b.results[0]?.name === "東京国際空港" ? null : `first result ${JSON.stringify(b.results[0]?.name)}`
));
await check("search, several at once", `/v1/search?q=${q("東京")}&limit=2`, json((b) =>
  ["places", "jp-pois", "jp-address"].every((id) => b.sections?.[id]?.status === 200) ? null : JSON.stringify(Object.keys(b.sections ?? {}))
));
await check("download.sh", "/download.sh", async (res) =>
  res.status !== 200 ? `HTTP ${res.status}` : (await res.text()).includes("SHA256SUMS") ? null : "not the downloader"
);
await check("SHA256SUMS", "/files/jp-postal/SHA256SUMS", async (res) => {
  if (res.status !== 200) return `HTTP ${res.status}`;
  const lines = (await res.text()).trimEnd().split("\n");
  return lines.every((l) => /^[0-9a-f]{64}  \S+$/.test(l)) && lines.at(-1).endsWith("  manifest.json") ? null : lines.slice(0, 2).join(" | ");
});
await check("jp-reverse, at sea", `/v1/jp-reverse?lat=35.62&lon=139.83`, json((b) =>
  b.results.length === 0 ? null : JSON.stringify(b.results)
));

// Every collection the API serves, its manifest, and every segment and
// listed file's first bytes, at the length the manifest gives.
let catalog = null;
await check("datasets", "/v1/datasets", json((b) => {
  catalog = b.datasets;
  const ids = b.datasets.map((d) => d.id).join(",");
  return ids === "places,jp-pois,jp-postal,jp-address,jp-reverse" ? null : `datasets ${ids}`;
}));
for (const d of catalog ?? []) {
  await check(`${d.id} manifest`, d.manifest, async (res) => {
    if (res.status !== 200) return `HTTP ${res.status}`;
    if (!res.headers.get("Content-Type")?.startsWith("application/json")) return `Content-Type ${res.headers.get("Content-Type")}`;
    return (await res.json()).generation === d.generation ? null : "generation differs from /v1/datasets";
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
