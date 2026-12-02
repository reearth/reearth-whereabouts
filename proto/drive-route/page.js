import { DriveGraph } from "/route.js";

const GRAPH = new URL("/drive.mokuji", location.href).href;
const $ = (id) => document.getElementById(id);
const SAMPLES = [
  ["渋谷→六本木", [139.7016, 35.658], [139.731, 35.6628]],
  ["東京→横浜", [139.7671, 35.6812], [139.6223, 35.4658]],
  ["東京→成田空港", [139.7671, 35.6812], [140.386, 35.772]],
  ["東京→宇都宮", [139.7671, 35.6812], [139.8984, 36.5591]],
  ["横浜→水戸", [139.6223, 35.4658], [140.4766, 36.3704]],
];

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: { papers: { type: "raster", url: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/tilejson.json`, tileSize: 512 } },
    layers: [{ id: "papers", type: "raster", source: "papers" }],
  },
  center: [139.75, 35.75],
  zoom: 8,
  attributionControl: { compact: true },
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

let running = 0;
function clear() {
  running++; // a drive still being searched is not shown
  $("result").textContent = "";
  map.getSource("route")?.setData({ type: "FeatureCollection", features: [] });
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

$("local").addEventListener("change", () => { if (ends.from && ends.to) run(); });

async function run() {
  const mine = ++running;
  $("result").textContent = "探しています…";
  try {
    const t0 = performance.now();
    // A fresh reader each time, so the cost shown is this drive's alone.
    const graph = await DriveGraph.open(GRAPH);
    const r = await graph.route(ends.from, ends.to, { motorways: !$("local").checked });
    if (mine !== running) return;
    await show(r, performance.now() - t0);
  } catch (e) {
    if (mine === running) $("result").textContent = `うまくいきませんでした: ${e.message}`;
  }
}

async function show(r, ms) {
  const out = $("result");
  out.innerHTML = "";
  if (!r.found) {
    out.textContent = r.reason === "no road near a point" ? "近くに車で通れる道がありません（関東の外かもしれません）。"
      : r.reason?.startsWith("gave up") ? `遠すぎるか、道でつながっていません（${r.cellsRead} セルを読んだところで止めました）。`
      : r.motorways === false ? "下道だけではつながっていません（高速道路を使えば行けるかもしれません）。"
      : "道でつながっていません。";
    return;
  }
  const summary = document.createElement("div");
  summary.className = "summary";
  summary.innerHTML = `約 ${Math.round(r.seconds / 60)} 分 <small></small>`;
  if (!r.motorways) summary.append(" ", Object.assign(document.createElement("small"), { textContent: "（下道だけ）" }));
  summary.querySelector("small").textContent = `${r.km} km（高速・国道 ${r.kmByLevel[0]} km、主要道 ${r.kmByLevel[1]} km、生活道路 ${r.kmByLevel[2]} km）`;
  out.append(summary);
  const cost = document.createElement("div");
  cost.className = "cost";
  cost.textContent = `${ms.toFixed(0)} ms・range request ${r.stats.requests} 回・${(r.stats.bytes / 1024 / 1024).toFixed(2)} MB・往復 ${r.rounds} 回・セル ${r.cellsRead} 個・${r.expanded} 点を展開${r.retried ? "・範囲を広げて探し直しました" : ""}`;
  out.append(cost);
  // The roads driven for 1 km or more, by name or number, and the credit the file carries.
  const road = (x) => [x.name, ...x.routes.map((t) => t.name ?? t.ref)].filter(Boolean).join("・");
  const named = (r.roads ?? []).filter((x) => x.km >= 1 && road(x));
  if (named.length) out.append(Object.assign(document.createElement("div"), { className: "cost", textContent: named.map((x) => `${road(x)} ${x.km} km`).join(" → ") }));
  if (r.attribution) out.append(Object.assign(document.createElement("div"), { className: "cost", textContent: r.attribution }));

  await ready;
  // The line along the roads, or, from a file without it, the vertices joined straight.
  const coords = r.geometry ?? r.line;
  const data = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } }] };
  if (map.getSource("route")) map.getSource("route").setData(data);
  else {
    map.addSource("route", { type: "geojson", data });
    map.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": "#0d7a68", "line-width": 5, "line-opacity": 0.85 }, layout: { "line-cap": "round", "line-join": "round" } });
  }
  const lons = coords.map((p) => p[0]), lats = coords.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, maxZoom: 16, duration: 600 });
}
