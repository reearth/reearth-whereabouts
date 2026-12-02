import { RailGraph } from "/route.js";

const API = "https://whereabouts.reearth.land";
const GRAPH = new URL("/rail.mokuji", location.href).href;
const COLORS = ["#0d7a68", "#c2571a", "#3b5bdb", "#a61e4d", "#5f3dc4", "#2b8a3e", "#e67700"];
const $ = (id) => document.getElementById(id);

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: { papers: { type: "raster", url: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/tilejson.json`, tileSize: 512 } },
    layers: [{ id: "papers", type: "raster", source: "papers" }],
  },
  center: [139.75, 35.68],
  zoom: 10,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
// Drawing needs the style, not every tile: "load" waits for tiles too, and one
// tile left pending holds it back.
const mapReady = new Promise((resolve) => { map.once("load", resolve); map.once("style.load", resolve); });
let markers = [];

// Station pickers, from the live /v1/jp-pois: a station of 国土数値情報 has
// `source` `jp-ksj-n02:<group code>`, the key of the graph file.
const picked = { from: null, to: null };
function picker(name) {
  const input = $(name);
  const list = $(`${name}-list`);
  let timer = 0;
  let items = [];
  let active = -1;
  const render = () => {
    list.innerHTML = "";
    items.forEach((r, i) => {
      const li = document.createElement("li");
      li.setAttribute("aria-selected", String(i === active));
      li.textContent = r.name;
      const small = document.createElement("small");
      small.textContent = [r.city, (r.lines ?? []).map((l) => l.name).slice(0, 4).join("・")].filter(Boolean).join("　");
      li.append(small);
      li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(r); });
      list.append(li);
    });
  };
  const choose = (r) => {
    picked[name] = r;
    input.value = r.name;
    $(`${name}-picked`).textContent = `${r.city ?? ""}　${(r.lines ?? []).map((l) => l.name).join("・")}`;
    items = [];
    render();
    $("go").disabled = !(picked.from && picked.to);
  };
  input.addEventListener("input", () => {
    picked[name] = null;
    $("go").disabled = true;
    $(`${name}-picked`).textContent = "";
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { items = []; render(); return; }
    timer = setTimeout(async () => {
      let body;
      try {
        const res = await fetch(`${API}/v1/jp-pois?q=${encodeURIComponent(q)}&limit=20`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        body = await res.json();
      } catch (e) {
        $(`${name}-picked`).textContent = `駅を探せませんでした: ${e.message}`;
        return;
      }
      if (input.value.trim() !== q) return;
      items = body.results.filter((r) => r.source?.startsWith("jp-ksj-n02:")).slice(0, 8);
      active = items.length ? 0 : -1;
      render();
    }, 120);
  });
  input.addEventListener("keydown", (e) => {
    if (!items.length) return;
    if (e.key === "ArrowDown") { active = (active + 1) % items.length; render(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = (active - 1 + items.length) % items.length; render(); e.preventDefault(); }
    else if (e.key === "Enter" && active >= 0) { choose(items[active]); e.preventDefault(); }
  });
  input.addEventListener("blur", () => { items = []; render(); });
}
picker("from");
picker("to");

let blob = null;
async function openGraph(mode) {
  if (mode === "range") return { graph: await RailGraph.open(GRAPH), fetched: 0 };
  let fetched = 0;
  if (!blob) {
    const res = await fetch(GRAPH);
    if (!res.ok) throw new Error(`${GRAPH}: HTTP ${res.status}`);
    blob = await res.blob();
    fetched = blob.size;
  }
  return { graph: await RailGraph.open(blob), fetched };
}

$("go").addEventListener("click", async () => {
  if (!picked.from || !picked.to) return;
  const code = (r) => r.source.slice("jp-ksj-n02:".length);
  const mode = $("read").value;
  $("go").disabled = true;
  $("result").textContent = "探しています…";
  try {
    const t0 = performance.now();
    const { graph, fetched } = await openGraph(mode);
    const r = await graph.route(code(picked.from), code(picked.to), { transfer: Number($("mode").value) });
    const ms = performance.now() - t0;
    $("credit").textContent = `鉄道: ${graph.attribution}　駅の検索: Re:Earth Whereabouts`;
    show(r, { ms, mode, fetched });
  } catch (e) {
    $("result").textContent = `うまくいきませんでした: ${e.message}`;
  } finally {
    $("go").disabled = !(picked.from && picked.to);
  }
});

function show(r, { ms, mode, fetched }) {
  const out = $("result");
  out.innerHTML = "";
  if (!r) { out.textContent = "この駅はグラフにありません（国土数値情報の版が違うかもしれません）。"; return; }
  if (!r.found) { out.textContent = "線路でつながっていません。"; return; }
  if (!r.legs.length) { out.textContent = "出発駅と到着駅が同じです。"; return; }
  const km = r.legs.reduce((s, l) => s + l.metres, 0) / 1000;
  const summary = document.createElement("div");
  summary.className = "summary";
  summary.innerHTML = `約 ${r.minutes} 分 <small>乗り換え ${Math.max(0, r.transfers)} 回・${km.toFixed(1)} km</small>`;
  out.append(summary);

  const ol = document.createElement("ol");
  ol.className = "legs";
  let ride = 0;
  for (const leg of r.legs) {
    const li = document.createElement("li");
    const first = leg.stations[0], last = leg.stations[leg.stations.length - 1];
    if (leg.walk) {
      li.className = "walk";
      li.innerHTML = `<div class="st"></div><div class="meta"></div>`;
      li.querySelector(".st").textContent = `${first.name} → ${last.name}`;
      li.querySelector(".meta").textContent = `徒歩 約 ${leg.metres} m`;
    } else {
      li.style.setProperty("--c", COLORS[ride++ % COLORS.length]);
      li.innerHTML = `<div class="st"></div><div class="meta"></div>`;
      li.querySelector(".st").textContent = `${first.name} → ${last.name}`;
      li.querySelector(".meta").textContent = `${leg.line.name}（${leg.line.operator}）・${leg.stations.length - 1} 駅・${(leg.metres / 1000).toFixed(1)} km`;
      li.title = leg.stations.map((s) => s.name).join(" → ");
    }
    ol.append(li);
  }
  out.append(ol);

  const cost = document.createElement("div");
  cost.className = "cost";
  const how = mode === "range"
    ? `range request ${r.stats.requests} 回・${(r.stats.bytes / 1024).toFixed(0)} KB`
    : `ファイル全体 ${fetched ? `${(fetched / 1024).toFixed(0)} KB を取得` : "は取得済み"}・Blob から ${r.stats.requests} 回読み出し`;
  cost.textContent = `${ms.toFixed(0)} ms・${how}・${r.expanded} 状態を展開・ペイロード ${r.blocksRead} ブロック`;
  out.append(cost);
  draw(r);
}

async function draw(r) {
  await mapReady;
  for (const m of markers) m.remove();
  markers = [];
  const features = [];
  let ride = 0;
  for (const leg of r.legs) {
    features.push({
      type: "Feature",
      properties: { color: leg.walk ? "#868e96" : COLORS[ride++ % COLORS.length], walk: leg.walk ? 1 : 0 },
      geometry: { type: "LineString", coordinates: leg.stations.map((s) => s.point) },
    });
  }
  const data = { type: "FeatureCollection", features };
  if (map.getSource("route")) map.getSource("route").setData(data);
  else {
    map.addSource("route", { type: "geojson", data });
    map.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": ["get", "color"], "line-width": 5, "line-opacity": 0.9 }, layout: { "line-cap": "round", "line-join": "round" } });
  }
  const stops = [r.legs[0].stations[0], ...r.legs.map((l) => l.stations[l.stations.length - 1])];
  stops.forEach((s, i) => {
    const el = document.createElement("div");
    const end = i === 0 || i === stops.length - 1;
    el.style.cssText = `width:${end ? 14 : 10}px;height:${end ? 14 : 10}px;border-radius:50%;background:#fff;border:3px solid ${end ? "#1d2421" : "#5d6b65"}`;
    el.title = s.name;
    markers.push(new maplibregl.Marker({ element: el }).setLngLat(s.point).addTo(map));
  });
  const all = r.legs.flatMap((l) => l.stations.map((s) => s.point));
  const lons = all.map((p) => p[0]), lats = all.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, maxZoom: 14, duration: 600 });
}
