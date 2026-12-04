import { RailGraph } from "/rail-route/route.js";
import { WalkGraph } from "/walk-route/route.js";
import { trip } from "/trip.js";

const $ = (id) => document.getElementById(id);
const COLORS = ["#0d7a68", "#c2571a", "#3b5bdb", "#a61e4d", "#5f3dc4", "#2b8a3e"];
const SAMPLES = [
  ["東大→六本木ヒルズ", [139.762, 35.7126], [139.7292, 35.6604]],
  ["浅草寺→渋谷", [139.7967, 35.7148], [139.7005, 35.6595]],
  ["早稲田→東京タワー", [139.7196, 35.709], [139.7454, 35.6586]],
  ["練馬→葛西臨海公園", [139.6517, 35.7357], [139.862, 35.6431]],
  ["新宿西口→都庁", [139.6989, 35.6915], [139.6917, 35.6896]],
];

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: { papers: { type: "raster", url: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/tilejson.json`, tileSize: 512 } },
    layers: [{ id: "papers", type: "raster", source: "papers" }],
  },
  center: [139.74, 35.69],
  zoom: 11,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
// Drawing needs the style, not every tile: "load" waits for tiles too, and one
// tile left pending holds it back.
const ready = new Promise((resolve) => { map.once("load", resolve); map.once("style.load", resolve); });

// The rail graph is read whole once (387 KB): every station is needed to find those near a point.
const railReady = (async () => {
  const res = await fetch("/rail.mokuji");
  if (!res.ok) throw new Error(`/rail.mokuji: HTTP ${res.status}`);
  const rail = await RailGraph.open(await res.blob());
  return { rail, stations: await rail.stations() };
})();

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
  running++;
  $("result").textContent = "";
  map.getSource("route")?.setData({ type: "FeatureCollection", features: [] });
}
map.on("click", (e) => {
  const p = [e.lngLat.lng, e.lngLat.lat];
  if (!ends.from || ends.to) { pin("from", p); pin("to", null); clear(); }
  else { pin("to", p); run(); }
});
for (const [name, a, b] of SAMPLES) {
  const button = document.createElement("button");
  button.textContent = name;
  button.addEventListener("click", () => { pin("from", a); pin("to", b); run(); });
  $("samples").append(button);
}
$("chair").addEventListener("change", () => ends.from && ends.to && run());

async function run() {
  const mine = ++running;
  $("result").textContent = "探しています…";
  try {
    const t0 = performance.now();
    const { rail, stations } = await railReady;
    // A fresh walking reader each time, so the cost shown is this trip's alone.
    const walk = await WalkGraph.open(new URL("/walk.mokuji", location.href).href);
    const r = await trip(walk, rail, stations, ends.from, ends.to, { wheelchair: $("chair").checked });
    if (mine !== running) return;
    await show(r, performance.now() - t0, mine);
  } catch (e) {
    if (mine === running) $("result").textContent = `うまくいきませんでした: ${e.message}`;
  }
}

async function show(r, ms, mine) {
  const out = $("result");
  out.innerHTML = "";
  if (!r.found) { out.textContent = "経路が見つかりませんでした（23区の外か、近くに駅も歩ける道もないのかもしれません）。"; return; }
  const best = r.best;
  const summary = document.createElement("div");
  summary.className = "summary";
  summary.innerHTML = `約 ${Math.round(best.minutes)} 分 <small></small>`;
  summary.querySelector("small").textContent = best.kind === "walk" ? "全部歩く" : `乗り換え ${best.transfers} 回`;
  out.append(summary);

  const ol = document.createElement("ol");
  ol.className = "legs";
  let ride = 0;
  for (const leg of best.legs) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="st"></div><div class="meta"></div>`;
    if (leg.walk) {
      li.className = "walk";
      li.querySelector(".st").textContent = leg.to ? `歩いて ${leg.to}${leg.between ? "（乗り換え）" : "駅"}へ` : leg.from ? `${leg.from}駅から歩く` : "歩く";
      li.querySelector(".meta").textContent = `約 ${leg.metres} m・${Math.round(leg.metres / 80)} 分`;
    } else {
      li.style.setProperty("--c", COLORS[ride++ % COLORS.length]);
      li.querySelector(".st").textContent = `${leg.stations[0].name} → ${leg.stations[leg.stations.length - 1].name}`;
      li.querySelector(".meta").textContent = `${leg.line.name}（${leg.line.operator}）・${leg.stations.length - 1} 駅`;
    }
    ol.append(li);
  }
  out.append(ol);
  const other = r.options.find((o) => o !== best);
  if (other) {
    const p = document.createElement("div");
    p.className = "other";
    p.textContent = other.kind === "walk" ? `全部歩くと約 ${Math.round(other.minutes)} 分` : `電車を使うと約 ${Math.round(other.minutes)} 分`;
    out.append(p);
  }
  const cost = document.createElement("div");
  cost.className = "cost";
  cost.textContent = `${ms.toFixed(0)} ms・歩く道 range request ${r.reads.walk.requests} 回・${(r.reads.walk.bytes / 1024).toFixed(0)} KB・往復 ${r.reads.walk.rounds} 回・セル ${r.reads.walk.cells} 個`;
  out.append(cost);

  await ready;
  if (mine !== running) return; // another trip was asked for while the map got ready
  ride = 0;
  const features = best.legs.filter((leg) => leg.path.length >= 2).map((leg) => ({
    type: "Feature",
    properties: { color: leg.walk ? "#868e96" : COLORS[ride++ % COLORS.length], walk: leg.walk ? 1 : 0 },
    geometry: { type: "LineString", coordinates: leg.path },
  }));
  const data = { type: "FeatureCollection", features };
  if (map.getSource("route")) map.getSource("route").setData(data);
  else {
    map.addSource("route", { type: "geojson", data });
    map.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": ["get", "color"], "line-width": ["case", ["==", ["get", "walk"], 1], 3, 5], "line-opacity": 0.9 }, layout: { "line-cap": "round", "line-join": "round" } });
  }
  const all = best.legs.flatMap((l) => l.path);
  const lons = all.map((p) => p[0]), lats = all.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, maxZoom: 17, duration: 600 });
}
