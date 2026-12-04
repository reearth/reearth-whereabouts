import { WalkGraph } from "/route.js";

const GRAPH = new URL("/walk.mokuji", location.href).href;
const $ = (id) => document.getElementById(id);
const SAMPLES = [
  ["新宿→都庁", [139.6989, 35.6915], [139.6917, 35.6896]],
  ["新宿→渋谷", [139.7006, 35.6896], [139.7016, 35.658]],
  ["東京→浅草寺", [139.765, 35.6812], [139.7967, 35.7148]],
  ["池袋→品川", [139.7109, 35.7295], [139.7387, 35.6285]],
];

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: { papers: { type: "raster", url: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/tilejson.json`, tileSize: 512 } },
    layers: [{ id: "papers", type: "raster", source: "papers" }],
  },
  center: [139.73, 35.68],
  zoom: 12,
  // Open, not behind a button: OSMF's guidelines ask for the credit to be
  // seen without a click. The route's source adds the walk file's.
  attributionControl: { compact: false },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
// Drawing needs the style, not every tile: "load" waits for tiles too, and one
// tile left pending holds it back.
const ready = new Promise((resolve) => { map.once("load", resolve); map.once("style.load", resolve); });

const ends = { from: null, to: null };
const pins = { from: null, to: null };
const fmt = ([lon, lat]) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
function pin(which, p) {
  ends[which] = p;
  $(which).textContent = p ? fmt(p) : which === "from" ? "地図をクリック" : "—";
  pins[which]?.remove();
  pins[which] = null;
  if (!p) return;
  const el = document.createElement("div");
  el.style.cssText = `width:16px;height:16px;border-radius:50%;background:${which === "from" ? "#0d7a68" : "#c2571a"};border:3px solid #fff;box-shadow:0 1px 4px #0006`;
  pins[which] = new maplibregl.Marker({ element: el }).setLngLat(p).addTo(map);
}

map.on("click", (e) => {
  const p = [e.lngLat.lng, e.lngLat.lat];
  if (!ends.from || ends.to) {
    pin("from", p);
    pin("to", null);
    clear();
  } else {
    pin("to", p);
    run();
  }
});
for (const [name, a, b] of SAMPLES) {
  const button = document.createElement("button");
  button.textContent = name;
  button.addEventListener("click", () => { pin("from", a); pin("to", b); run(); });
  $("samples").append(button);
}
$("avoid").addEventListener("change", () => ends.from && ends.to && run());
$("read").addEventListener("change", () => ends.from && ends.to && run());

let blob = null, lineBlob = null;
let running = 0;
async function run() {
  const mine = ++running;
  const mode = $("read").value;
  $("result").textContent = "探しています…";
  try {
    const t0 = performance.now();
    let fetched = 0;
    let source = GRAPH;
    if (mode === "blob") {
      if (!blob) {
        const res = await fetch(GRAPH);
        if (!res.ok) throw new Error(`${GRAPH}: HTTP ${res.status}`);
        // The line file too, whole; where there is none, the line joins the vertices.
        const lines = await fetch(GRAPH.replace(/\.mokuji$/, "-lines.mokuji"));
        if (!lines.ok && lines.status !== 404) throw new Error(`line file: HTTP ${lines.status}`);
        const [walkBlob, linesBlob] = await Promise.all([res.blob(), lines.ok ? lines.blob() : null]);
        blob = walkBlob;
        lineBlob = linesBlob;
        fetched = blob.size + (lineBlob?.size ?? 0);
      }
      source = blob;
    }
    // A fresh reader each time, so the cost shown is this walk's alone.
    const graph = await WalkGraph.open(source, mode === "blob" ? { lines: lineBlob } : {});
    const r = await graph.route(ends.from, ends.to, { wheelchair: $("avoid").checked, prefetch: mode === "none" ? "none" : "ring" });
    if (mine !== running) return;
    show(r, performance.now() - t0, mode, fetched);
  } catch (e) {
    if (mine === running) $("result").textContent = `うまくいきませんでした: ${e.message}`;
  }
}

/** The ways walked, each run of edges of the same name and ref as one. */
function names(edges) {
  const runs = [];
  for (const e of edges) {
    const label = [e.name, e.ref && `(${e.ref})`].filter(Boolean).join(" ");
    const last = runs[runs.length - 1];
    if (last && last.label === label) last.metres += e.metres;
    else runs.push({ label, metres: e.metres });
  }
  const list = document.createElement("ol");
  list.className = "ways";
  for (const run of runs) {
    const li = document.createElement("li");
    li.textContent = `${run.label || "名前のない道"} ${Math.round(run.metres)} m`;
    if (!run.label) li.className = "unnamed";
    list.append(li);
  }
  return list;
}

function clear() {
  running++; // a walk still being searched is not shown
  $("result").textContent = "";
  map.getSource("route")?.setData({ type: "FeatureCollection", features: [] });
}

async function show(r, ms, mode, fetched) {
  const out = $("result");
  out.innerHTML = "";
  if (!r.found) {
    out.textContent = r.reason === "no path near a point" ? "近くに歩ける道がありません（23区の外かもしれません）。"
      : r.reason?.startsWith("gave up") ? `遠すぎるか、道でつながっていません（${r.cellsRead} セルを読んだところで止めました）。`
      : "道でつながっていません。";
    return;
  }
  const summary = document.createElement("div");
  summary.className = "summary";
  const minutes = Math.round(r.metres / 80);
  summary.innerHTML = `${(r.metres / 1000).toFixed(2)} km <small></small>`;
  summary.querySelector("small").textContent = `徒歩 約 ${minutes} 分・階段 ${r.steps} か所・屋内や地下 ${r.indoorMetres} m`;
  out.append(summary);
  const cost = document.createElement("div");
  cost.className = "cost";
  const how = mode === "blob"
    ? `ファイル全体 ${fetched ? `${(fetched / 1024 / 1024).toFixed(1)} MB を取得` : "は取得済み"}`
    : `range request ${r.stats.requests} 回・${(r.stats.bytes / 1024).toFixed(0)} KB・往復 ${r.rounds} 回`;
  cost.textContent = `${ms.toFixed(0)} ms・${how}・セル ${r.cellsRead} 個・${r.expanded} 点を展開`;
  out.append(cost);
  if (r.edges) out.append(names(r.edges));
  if (r.attribution) $("credit").textContent = `道と経路: ${r.attribution}${r.license ? `（${r.license}）` : ""}`;

  await ready;
  const data = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: r.line } }] };
  if (map.getSource("route")) map.getSource("route").setData(data);
  else {
    map.addSource("route", { type: "geojson", data, attribution: r.attribution ?? undefined });
    map.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": "#0d7a68", "line-width": 5, "line-opacity": 0.85 }, layout: { "line-cap": "round", "line-join": "round" } });
  }
  const lons = r.line.map((p) => p[0]), lats = r.line.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, maxZoom: 17, duration: 600 });
}
