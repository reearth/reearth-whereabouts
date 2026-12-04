// The landing page's live parts: the search box (/v1/search, and
// /v1/jp-pois?near= where the visitor has brought the map), routes between
// two places (/v1/jp-route, their ends found as the box finds places), the
// map (/v1/jp-reverse on a click), and the datasets and their sources, read
// from the catalog (/v1/datasets) so the page lists what is served, not a copy.

// The API is this site's; a page opened from a local server asks production.
const API = ["localhost", "127.0.0.1"].includes(location.hostname) ? "https://whereabouts.reearth.land" : "";
const html = document.documentElement;
const lang = () => html.dataset.lang;
const t = (en, ja) => (lang() === "ja" ? ja : en);
const $ = (id) => document.getElementById(id);
const escape = (s) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// A visitor's choice of language, which index.html's redirect honours.
for (const a of document.querySelectorAll("[data-set-lang]")) {
  a.addEventListener("click", () => {
    try {
      localStorage.setItem("whereabouts-lang", a.dataset.setLang);
    } catch {}
  });
}

// ---- the map -----------------------------------------------------------

const dark = matchMedia("(prefers-color-scheme: dark)").matches;
let map = null;
let marker = null;
if (window.maplibregl) {
  map = new maplibregl.Map({
    container: "map",
    // Re:Earth Papers' Protomaps basemap, drawn here from its vector tiles.
    style: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/style.json`,
    center: [139.7454, 35.6586],
    zoom: 11,
    attributionControl: { compact: true },
    // Seen from straight above, north up, as the page's dots and lines are
    // meant to be read.
    maxPitch: 0,
    dragRotate: false,
    pitchWithRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.on("load", () => {
    // The page's areas and lines go under the basemap's labels, so that the
    // names stay readable; a route's ends go over them.
    const labels = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
    map.addSource("area", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    const pin = getComputedStyle(html).getPropertyValue("--pin").trim() || "#0d7a68";
    map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": pin, "fill-opacity": 0.15 } }, labels);
    map.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": pin, "line-width": 2 } }, labels);
    // A route (showRoute): the line along the roads, on a casing of the
    // page's surface so it reads over the basemap's own roads; each named
    // road a wider, unseen line of its own, which a hover names.
    const surface = getComputedStyle(html).getPropertyValue("--surface").trim() || "#ffffff";
    map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    // From each point asked for to the road the route starts or ends on, dashed.
    map.addLayer({ id: "route-gap", type: "line", source: "route", filter: ["==", ["get", "part"], "gap"],
      layout: { "line-cap": "round" }, paint: { "line-color": pin, "line-width": 2, "line-dasharray": [1, 2] } }, labels);
    map.addLayer({ id: "route-casing", type: "line", source: "route", filter: ["==", ["get", "part"], "line"],
      layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": surface, "line-width": 8 } }, labels);
    map.addLayer({ id: "route-line", type: "line", source: "route", filter: ["==", ["get", "part"], "line"],
      layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": pin, "line-width": 4.5 } }, labels);
    map.addLayer({ id: "route-hit", type: "line", source: "route", filter: ["==", ["get", "part"], "road"],
      paint: { "line-color": pin, "line-opacity": 0, "line-width": 16 } }, labels);
    // The ends, as a search's dots look (style.css, .candidate), but drawn
    // with the line, so that they never part from it.
    map.addLayer({ id: "route-end", type: "circle", source: "route", filter: ["==", ["get", "part"], "end"],
      paint: { "circle-radius": 7, "circle-color": pin, "circle-stroke-width": 2, "circle-stroke-color": surface } });
    roadTip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "road-tip", offset: 10 });
    map.on("mousemove", "route-hit", (e) => roadTip.setLngLat(e.lngLat).setText(e.features[0].properties.name).addTo(map));
    map.on("mouseleave", "route-hit", () => roadTip.remove());
    if (pendingRoute !== undefined) showRoute(pendingRoute);
  });
  // A click shows the 町丁目 there among places, and sets a route's end among routes.
  map.on("click", (e) => (mode === "routes" ? routeClick(e.lngLat) : reverse(e.lngLat.lat, e.lngLat.lng)));
  // The area a visitor brought the map to themselves (a move with an
  // originalEvent; the page's own flights have none), at NEAR_ZOOM or closer:
  // a search looks there for POIs too (nearby). The page flying elsewhere
  // (a search with nothing there, a result far off) leaves it.
  map.on("moveend", (e) => {
    if (e.originalEvent) {
      lookingAt = map.getZoom() >= NEAR_ZOOM ? { bounds: map.getBounds(), center: map.getCenter() } : null;
    } else if (lookingAt && !lookingAt.bounds.contains(map.getCenter())) {
      lookingAt = null;
    }
  });
  // MapLibre opens a compact credit at first and folds it on the first drag;
  // on a phone it covers too much of the map for that, so it starts folded,
  // its (i) button opening it.
  if (matchMedia("(max-width: 640px)").matches) {
    map.once("idle", () => {
      const credit = map.getContainer().querySelector(".maplibregl-ctrl-attrib.maplibregl-compact");
      credit?.removeAttribute("open");
      credit?.classList.remove("maplibregl-compact-show");
    });
  }
}

// A search's POIs, where the visitor has brought the map in to a city or
// closer, asked of /v1/jp-pois with near= its centre, one request for them
// all: those in the area first (`near`), then the rest of that answer,
// outside the area (branches just off it, and POIs famous far off that near
// ranking keeps): スターバックス over Shibuya is Shibuya's. NEAR_ASK are
// asked for, and 3 of each kept. The page as it opens, and its examples,
// answer as everywhere, from /v1/search's own jp-pois. The answer carries
// its credits; where it fails, the search goes on without POIs.
const NEAR_ZOOM = 12;
const NEAR_ASK = 10;
let lookingAt = null;
async function nearby(q, view) {
  const { lat, lng } = view.center;
  const params = new URLSearchParams({ q, limit: String(NEAR_ASK), near: `${lat.toFixed(5)},${lng.toFixed(5)}` });
  if (lang()) params.set("lang", lang());
  let body;
  try {
    const res = await fetch(`${API}/v1/jp-pois?${params}`);
    if (!res.ok) return { results: [] };
    body = await res.json();
  } catch {
    return { results: [] };
  }
  const all = (body.results ?? []).filter((r) => r.lat != null);
  const inArea = (r) => view.bounds.contains([r.lon, r.lat]);
  const results = [
    ...all.filter(inArea).slice(0, 3).map((r) => ({ ...r, near: true })),
    ...all.filter((r) => !inArea(r)).slice(0, 3),
  ];
  return { results, attribution: body.attribution };
}

function pinAt(lat, lon) {
  if (!map) return;
  if (!marker) {
    marker = new maplibregl.Marker({ color: getComputedStyle(html).getPropertyValue("--pin").trim() || "#0d7a68" });
    // The pin stands on what was chosen, often a dot: a click on it is not a
    // click on the map, which would ask for the block there and drop the dots.
    for (const type of ["click", "dblclick"]) marker.getElement().addEventListener(type, (e) => e.stopPropagation());
  }
  marker.setLngLat([lon, lat]).addTo(map);
}

// The map as a search box left empty has it: no pin, no block, no dots.
function clearMap() {
  marker?.remove();
  showArea(null);
  showCandidates([]);
}

// A town block is a few hundred metres across, a speck under the pin at the
// zoom the page opens at; the map comes in until it is SMALLEST_PX across,
// and stays where it is when it is that already. It is measured where the
// map comes to rest (the catalog's "try" flies there as it asks), and not at
// all once something else was asked (`mine`, as `asked`).
const SMALLEST_PX = 120;
function showArea(geometry, bbox, mine) {
  const source = map?.getSource("area");
  if (!source) return;
  // geometry=geojson: outlines and holes told apart (docs/api.md, "/v1/jp-reverse").
  const features = geometry ? [{ type: "Feature", geometry, properties: {} }] : [];
  source.setData({ type: "FeatureCollection", features });
  if (!bbox) return;
  const [w, s, e, n] = bbox;
  const fit = () => {
    if (mine !== asked) return;
    const sw = map.project([w, s]);
    const ne = map.project([e, n]);
    if (Math.max(Math.abs(ne.x - sw.x), Math.abs(ne.y - sw.y)) < SMALLEST_PX) {
      map.fitBounds([[w, s], [e, n]], { padding: 80, maxZoom: 17, duration: 600 });
    }
  };
  if (map.isMoving()) map.once("moveend", fit);
  else fit();
}

// What a search found, a dot on the map for each, the map moved to show
// them all; a dot clicked is its result clicked, and a result hovered or
// focused marks its dot. The map moves only when the dots are others than
// those shown, so that a word typed on that finds the same leaves it be, and
// only to those in the area looked at when there are some (nearby), so that
// it stays there.
let candidates = [];
let shownPoints = "";
function showCandidates(list) {
  for (const c of candidates) c.remove();
  candidates = [];
  if (!map) return;
  const points = list.map((r, i) => [r, i]).filter(([r]) => r.lat != null);
  for (const [r, i] of points) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "candidate";
    el.dataset.i = i;
    el.title = r.name;
    el.setAttribute("aria-label", [r.name, r.where].filter(Boolean).join(", "));
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      choose(i);
    });
    el.addEventListener("dblclick", (e) => e.stopPropagation());
    candidates.push(new maplibregl.Marker({ element: el }).setLngLat([r.lon, r.lat]).addTo(map));
  }
  const key = points.map(([r]) => `${r.lat},${r.lon}`).join(";");
  if (key === shownPoints) return;
  shownPoints = key;
  if (!points.length) return;
  const near = points.filter(([r]) => r.near);
  const fit = near.length ? near : points;
  // Those in the area are where the visitor is looking already: the map
  // moves only for one out of sight, and never draws back from them.
  const view = map.getBounds();
  if (near.length && near.every(([r]) => view.contains([r.lon, r.lat]))) return;
  const lons = fit.map(([r]) => r.lon);
  const lats = fit.map(([r]) => r.lat);
  map.fitBounds(
    [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
    { padding: 60, maxZoom: near.length ? Math.max(14, map.getZoom()) : 14, duration: 600 },
  );
}

function mark(i, on) {
  for (const c of candidates) {
    const el = c.getElement();
    if (el.dataset.i === String(i)) el.classList.toggle("hot", on);
  }
}

// ---- the search --------------------------------------------------------

const KIND = {
  places: ["Place", "地名"],
  "jp-pois": ["POI", "施設"],
  "jp-address": ["Address", "住所"],
  "jp-postal": ["Postal", "郵便番号"],
  "jp-reverse": ["Block", "町丁目"],
};
// A POI that is a natural feature (jp-pois has GeoNames' mountains, rivers,
// lakes...) is labelled as one, not as a facility.
const NATURAL = new Set(["mountain", "river", "lake", "waterfall", "island", "hot_springs", "beach"]);
const kindLabel = (r) => (r.kind === "jp-pois" && NATURAL.has(r.category) ? t("Nature", "自然") : t(...KIND[r.kind]));
let shown = [];
let asked = 0;

function render(items, empty) {
  const list = $("results");
  shown = items;
  if (!items.length) {
    list.innerHTML = empty ? `<li class="empty">${escape(empty)}</li>` : "";
    return;
  }
  list.innerHTML = items
    .map(
      (r, i) => `<li><button type="button" data-i="${i}">
        <span class="kind">${escape(kindLabel(r))}</span>
        <span class="name">${escape(r.name)}</span>
        <span class="where" data-where="${i}">${escape(r.where)}</span>
      </button></li>`,
    )
    .join("");
}

function credits(sections) {
  const names = new Set();
  for (const s of sections) for (const a of s?.attribution ?? []) names.add(a);
  $("credits").textContent = names.size ? `${t("Sources", "出典")}: ${[...names].join(" / ")}` : "";
}

const at = (lat, lon) => (lat == null ? "" : `${lat.toFixed(4)}, ${lon.toFixed(4)}`);

/** What /v1/search answered, as one list: each dataset's few, in turn. A
 * loosely written address (match "fuzzy") is shown only when nothing else
 * was found: for a name, it is noise. */
// One place found twice is shown once: a name within SAME_KM of a result of
// that name shown already. Each dataset answers /v1/search in its own section,
// and two have the same place (東京タワー is GeoNames' in places and
// Overture's in jp-pois, 10 m apart), as one may have twice (Overture has a
// second 東京タワー 1.5 km off, a page checked in to from nearby). A POI is
// kept over a place, since it says its municipality.
const SAME_KM = 2;
const fold = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const kmBetween = (a, b) => {
  const r = Math.PI / 180;
  const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return 6371 * Math.hypot(x, y);
};
function once(list) {
  const rank = (r) => (r.kind === "jp-pois" ? 0 : 1);
  const kept = [];
  for (const r of [...list].sort((a, b) => rank(a) - rank(b))) {
    // Those found near the map are told apart already: three セブン-イレブン
    // a street apart are three shops.
    const twice = r.lat != null && r.kind !== "jp-address" &&
      kept.some((k) => k.lat != null && k.kind !== "jp-address" && !(k.near && r.near) && fold(k.name) === fold(r.name) && kmBetween(k, r) <= SAME_KM);
    if (!twice) kept.push(r);
  }
  return list.filter((r) => kept.includes(r));
}

function items(sections) {
  const out = [];
  for (const r of sections["jp-postal"]?.results ?? []) out.push({ kind: "jp-postal", name: r.code, where: r.address, q: r.address.replace(/（.*$/, "") });
  for (const r of sections.places?.results ?? []) {
    const other = r.name_default && r.name_default !== r.name ? r.name_default : null;
    out.push({ kind: "places", name: r.name, where: [other, continentOf(r.segment)].filter(Boolean).join(" · ") || at(r.lat, r.lon), lat: r.lat, lon: r.lon });
  }
  for (const r of sections["jp-pois"]?.results ?? []) out.push({ kind: "jp-pois", near: r.near, category: r.category, name: r.name, where: r.city ?? at(r.lat, r.lon), lat: r.lat, lon: r.lon });
  const addresses = sections["jp-address"]?.results ?? [];
  const exact = addresses.filter((r) => r.match !== "fuzzy");
  for (const r of exact.length || out.length ? exact : addresses) {
    out.push({ kind: "jp-address", name: r.address, where: at(r.lat, r.lon), lat: r.lat, lon: r.lon });
  }
  return once(out);
}

// The continent of a place, from the file it was found in (places is split by
// continent: 2026-10-01/EU.mokuji); its answers name no country.
const CONTINENTS = {
  AF: ["Africa", "アフリカ"], AN: ["Antarctica", "南極"], AS: ["Asia", "アジア"], EU: ["Europe", "ヨーロッパ"],
  NA: ["North America", "北アメリカ"], OC: ["Oceania", "オセアニア"], SA: ["South America", "南アメリカ"],
};
function continentOf(segment) {
  const code = /([A-Z]{2})\.mokuji$/.exec(segment ?? "")?.[1];
  return CONTINENTS[code] ? t(...CONTINENTS[code]) : "";
}

// A place found in Japan is told from its namesakes by where it is, which
// jp-reverse says (富士山 in 富士宮市, and hills of the name in 横須賀市 and
// 君津市); a point it has no area for (the sea, Korea inside the box) keeps
// what it had. Its credits join those shown, since its names are shown.
const inJapan = (r) => r.lat >= 20 && r.lat <= 46 && r.lon >= 122 && r.lon <= 154;
async function placeAreas(found, mine, sections) {
  const asks = found.map(async (r, i) => {
    if (r.kind !== "places" || !inJapan(r)) return null;
    const body = await (await fetch(`${API}/v1/jp-reverse?lat=${r.lat}&lon=${r.lon}`)).json();
    const area = body.results?.[0];
    if (!area || mine !== asked) return null;
    r.where = `${area.prefecture ?? ""}${area.municipality ?? ""}` || r.where;
    const span = document.querySelector(`#results [data-where="${i}"]`);
    if (span) span.textContent = r.where;
    return body;
  });
  const reversed = (await Promise.all(asks.map((a) => a.catch(() => null)))).find(Boolean);
  if (reversed && mine === asked) {
    credits([...[...new Set(found.map((r) => r.kind))].map((id) => sections[id]), reversed]);
  }
}

// `near: false` for a query the page offers (the examples, the catalog's
// "try", a postal code's address), which answers as everywhere.
async function search(q, { near: looksNear = true } = {}) {
  const mine = ++asked;
  if (!q.trim()) {
    render([]);
    clearMap();
    $("credits").textContent = "";
    return;
  }
  try {
    const view = looksNear ? lookingAt : null;
    const params = new URLSearchParams({ q, limit: "3" });
    if (lang()) params.set("lang", lang());
    // Near the map, POIs are nearby's, and /v1/search is asked for the rest
    // of what it asks by default (src/index.ts, SEARCH_DEFAULT; postal codes
    // when q is digits, as it tells them).
    if (view) {
      const digits = /^[\d\s〒\-‐‑–—−ー－]+$/.test(q.normalize("NFKC"));
      params.set("datasets", ["places", "jp-address", ...(digits ? ["jp-postal"] : [])].join(","));
    }
    const [body, near] = await Promise.all([
      fetch(`${API}/v1/search?${params}`).then((res) => res.json()),
      view ? nearby(q, view) : null,
    ]);
    if (mine !== asked) return;
    // nearby's answer in /v1/search's place, credits and all.
    const sections = near ? { ...body.sections, "jp-pois": near } : body.sections ?? {};
    const found = items(sections);
    render(found, t("Nothing found.", "見つかりませんでした。"));
    clearMap();
    showCandidates(found);
    // The credits of what is shown, as CC BY asks, not of every dataset asked.
    credits([...new Set(found.map((r) => r.kind))].map((id) => sections[id]));
    placeAreas(found, mine, sections);
  } catch {
    if (mine !== asked) return;
    render([], t("The search could not be reached.", "検索に接続できませんでした。"));
    clearMap();
  }
}

// The `asked` of the block asked for last, which a result chosen before its
// answer outdates (choose).
let reversing = 0;
async function reverse(lat, lon) {
  const mine = ++asked;
  reversing = mine;
  pinAt(lat, lon);
  showArea(null);
  showCandidates([]);
  try {
    const res = await fetch(`${API}/v1/jp-reverse?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&geometry=geojson`);
    const body = await res.json();
    if (mine !== asked) return;
    const found = body.results ?? [];
    showArea(found[0]?.geometry, found[0]?.bbox, mine);
    render(
      found.map((r) => ({ kind: "jp-reverse", name: r.address, where: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lat, lon })),
      t("No town block here: try a point in Japan.", "ここには町丁目がありません。"),
    );
    credits([body]);
  } catch {
    if (mine === asked) render([], t("The search could not be reached.", "検索に接続できませんでした。"));
  }
}

// Queries to try with one click, as Mokuji's page has: one of each kind of
// answer (a place of the world, a POI, a natural feature, a postal code, an
// address), the page's own language first.
// site/brand/og.html, the link preview, shows these with their answers;
// change it with them.
const EXAMPLES = {
  en: ["Paris", "Tokyo Tower", "富士山", "100-0005", "東京都千代田区丸の内1-9-1"],
  ja: ["東京タワー", "富士山", "100-0005", "東京都千代田区丸の内1-9-1", "Paris"],
};
// In routes, ROUTE_EXAMPLES (below) in their place.
function showExamples() {
  $("examples").innerHTML =
    mode === "routes"
      ? ROUTE_EXAMPLES.map(
          (r, i) =>
            `<button type="button" data-route="${i}">${escape(t(...r.from.name))} → ${escape(t(...r.to.name))}<span class="travel-tag">${escape(t(...TRAVEL[r.travel]))}</span></button>`,
        ).join("")
      : EXAMPLES[lang() === "ja" ? "ja" : "en"].map((q) => `<button type="button">${escape(q)}</button>`).join("");
}

let timer = null;
const input = $("q");
input.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(() => search(input.value), 150);
});
$("examples").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  if (button.dataset.route) {
    tryRoute(Number(button.dataset.route));
    return;
  }
  clearTimeout(timer);
  input.value = button.textContent;
  search(input.value, { near: false });
});
$("search").addEventListener("submit", (e) => {
  e.preventDefault();
  search(input.value);
});
// A result chosen, from the list or its dot: a postal code is searched for
// its address; anything with a point is pinned and flown to.
function choose(i) {
  const r = shown[i];
  if (!r) return;
  if (r.q) {
    input.value = r.q;
    search(r.q, { near: false });
    return;
  }
  for (const li of $("results").children) {
    const on = li.querySelector(`[data-i="${i}"]`) != null;
    li.classList.toggle("selected", on);
    const button = li.querySelector("button");
    if (on) button?.setAttribute("aria-current", "true");
    else button?.removeAttribute("aria-current");
  }
  if (r.lat != null && map) {
    // A block clicked and not yet answered is not drawn over what was
    // chosen; a search's own follow-ups (placeAreas) carry on.
    if (reversing === asked) ++asked;
    pinAt(r.lat, r.lon);
    map.flyTo({ center: [r.lon, r.lat], zoom: Math.max(map.getZoom(), 14), duration: 600 });
  }
}
$("results").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-i]");
  if (button) choose(Number(button.dataset.i));
});
for (const [type, on] of [["mouseover", true], ["mouseout", false], ["focusin", true], ["focusout", false]]) {
  $("results").addEventListener(type, (e) => {
    const button = e.target.closest("button[data-i]");
    if (button) mark(button.dataset.i, on);
  });
}

// ---- routes ------------------------------------------------------------

// A drive or a walk between two places, asked of /v1/jp-route (src/route.ts;
// its fields: docs/api.md, "GET /v1/jp-route": found, seconds, metres,
// geometry, roads, instructions, attribution, license, cost, reason). Each
// end is found as the box finds a place (/v1/search, items) and chosen from
// its suggestions; the route is asked once both are. Change this with the
// route API's answer.
const ends = { from: null, to: null };
let travel = "drive";
let routing = 0;
let lastRoute = null;
// A route answered before the map's style loaded, drawn once it has.
let pendingRoute = undefined;
// The hovered road's name (map.on("load")), taken away with its route.
let roadTip = null;

// Routes to try with one click, as EXAMPLES: a drive and a walk. Their ends
// are where /v1/search puts them (jp-pois's 東京駅, 横浜駅, 新宿駅西口 and
// 東京都庁第一本庁舎). The catalog's "try" of jp-drive and jp-walk (TRY) asks these.
const ROUTE_EXAMPLES = [
  {
    travel: "drive",
    from: { name: ["Tokyo Station", "東京駅"], lon: 139.766854, lat: 35.681289 },
    to: { name: ["Yokohama Station", "横浜駅"], lon: 139.622171, lat: 35.465974 },
  },
  {
    travel: "walk",
    from: { name: ["Shinjuku West Exit", "新宿駅西口"], lon: 139.6982563, lat: 35.6908201 },
    to: { name: ["Tokyo City Hall", "東京都庁"], lon: 139.6917283, lat: 35.6897221 },
  },
];
const TRAVEL = { drive: ["Drive", "車"], walk: ["Walk", "徒歩"] };

// Time and distance as a person reads them: 34分, 1時間5分, 33.9 km, 730 m.
function duration(seconds) {
  const m = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(m / 60);
  if (!h) return t(`${m} min`, `${m}分`);
  return t(`${h} h${m % 60 ? ` ${m % 60} min` : ""}`, `${h}時間${m % 60 ? `${m % 60}分` : ""}`);
}
const distance = (metres) =>
  metres < 1000 ? `${Math.round(metres / 10) * 10} m` : `${(metres / 1000).toFixed(metres < 10000 ? 1 : 0)} km`;

// A road's name as the page shows it: the first of several (環状1号;旧東海道),
// and where Overture has it only in another script (Circle 1, Anillo central
// C1), its route's Japanese name (首都高速都心環状線). null for none.
const JAPANESE = /[぀-ヿ㐀-鿿]/;
function roadName(road) {
  const name = road.name?.split(";")[0].trim() || null;
  const numbered = road.routes?.find((r) => JAPANESE.test(r.name ?? ""))?.name ?? null;
  if (name && (JAPANESE.test(name) || !numbered)) return name;
  return numbered;
}

// The roads taken, each once, in order, without the short ones: a name
// whose stretches come to less than SHORT_ROAD_M in all is passed by.
const SHORT_ROAD_M = 250;
function roadNames(roads) {
  const total = new Map();
  for (const r of roads) {
    const name = roadName(r);
    if (name) total.set(name, (total.get(name) ?? 0) + r.metres);
  }
  return [...total].filter(([, m]) => m >= SHORT_ROAD_M).map(([name]) => name);
}

// An instruction in words: what to do, onto which road, at which junction,
// and how far to the next (type, direction, name, routes, junction, metres).
const TURNS = {
  straight: ["Go straight", "直進"], "slight left": ["Bear left", "やや左"], left: ["Turn left", "左折"],
  "sharp left": ["Turn sharp left", "大きく左"], uturn: ["Make a U-turn", "Uターン"],
  "slight right": ["Bear right", "やや右"], right: ["Turn right", "右折"], "sharp right": ["Turn sharp right", "大きく右"],
};
function instruction(step) {
  const side = String(step.direction ?? "").includes("left") ? t("left", "左") : t("right", "右");
  const act = {
    depart: t("Start", "出発"),
    turn: t(...(TURNS[step.direction] ?? TURNS.straight)),
    keep: t(`Keep ${side}`, `${side}寄り`),
    continue: t("Continue", "直進"),
    waypoint: t("Waypoint", "経由地"),
    arrive: t("Arrive", "到着"),
  }[step.type] ?? step.type;
  const road = roadName(step);
  return `<li><span class="act">${escape(act)}</span>${road ? ` <span class="road">${escape(road)}</span>` : ""}${
    step.junction ? ` <span class="at">${escape(step.junction)}</span>` : ""}${
    step.type !== "arrive" && step.metres >= 5 ? ` <span class="m">${escape(distance(step.metres))}</span>` : ""}</li>`;
}

// Why there is no route, plainly (docs/api.md, the reasons of found: false).
const NO_ROUTE = {
  "too-far": ["Walks go up to 100 km apart in a straight line, and these two places are farther.", "徒歩は直線で 100 km までです。この2か所はそれより離れています。"],
  "no-road-near": ["There is no road near one of these places.", "どちらかの場所の近くに道がありません。"],
  "not-connected": ["No road joins these two places.", "この2か所をつなぐ道がありません。"],
  "gave-up": ["These two places are too far apart to search.", "遠すぎて、探しきれませんでした。"],
};
const UNREACHED = ["The route search could not be reached; try again.", "経路の検索に接続できませんでした。もう一度お試しください。"];

// The route's credit, as ODbL asks of a Produced Work: the answer's own
// attribution, under the route without a click, OpenStreetMap's part
// linked to its copyright page and the license to its terms.
function routeCredit(body) {
  const text = escape(body.attribution).replace(
    "© OpenStreetMap contributors",
    '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
  );
  const license = body.license === "ODbL-1.0" ? '<a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</a>' : escape(body.license);
  return `${text} (${license})`;
}

// What the search read (cost): its bytes, and the rounds of reads one after
// another, as a page reading the files itself would read them. An answer
// kept from an earlier search read nothing, and says what that search read
// (searched_cost).
function routeCost(body) {
  const cost = body.searched_cost ?? body.cost;
  if (!cost) return "";
  const rounds = cost.rounds ?? 0;
  const read = cost.bytes == null ? null : size(cost.bytes);
  if (body.searched_cost) {
    return read == null
      ? t(`Kept from an earlier search, which read in ${rounds} rounds`, `前に探した答えです（読み込み ${rounds} 回）`)
      : t(`Kept from an earlier search, which read ${read} in ${rounds} rounds`, `前に探した答えです（読んだのは ${read}・${rounds} 回）`);
  }
  if (read == null) return t(`Read in ${rounds} rounds`, `読み込み ${rounds} 回`);
  return t(`Read ${read} in ${rounds} rounds`, `読んだのは ${read}・${rounds} 回`);
}

function showRouteResult(body) {
  const box = $("route-result");
  if (!body) {
    box.innerHTML = "";
    return;
  }
  if (body.unreached || !body.found) {
    const [en, ja] = body.unreached ? UNREACHED : NO_ROUTE[body.reason] ?? [body.message, body.message];
    box.innerHTML = `<p class="summary empty">${escape(t(en, ja))}</p>`;
    return;
  }
  const head = body.seconds != null ? `${duration(body.seconds)} · ${distance(body.metres)}` : distance(body.metres);
  const names = roadNames(body.roads ?? []);
  const steps = body.instructions ?? [];
  box.innerHTML = `<p class="summary">${escape(head)}</p>
    ${names.length ? `<p class="roads" title="${escape(names.join(" → "))}">${names.map((n) => `<span>${escape(n)}</span>`).join("")}</p>` : ""}
    ${steps.length ? `<details class="steps"><summary>${escape(t("Directions", "道順"))}</summary><ol>${steps.map(instruction).join("")}</ol></details>` : ""}
    <p class="credits">${routeCredit(body)}</p>
    <p class="credits">${escape(routeCost(body))}</p>`;
}

// The route on the map: its line, each named road for a hover, the two ends
// as dots drawn with it (route-end), and the map moved to show it all.
function showRoute(body) {
  roadTip?.remove();
  if (!map) return;
  const source = map.getSource("route");
  if (!source) {
    pendingRoute = body;
    return;
  }
  pendingRoute = undefined;
  const geometry = body?.found ? body.geometry : [];
  const roads = geometry.length ? body.roads ?? [] : [];
  // The ends chosen, one before the other is (a click on the map), among routes only.
  const points = mode === "routes" ? [ends.from, ends.to].filter(Boolean) : [];
  const gaps = geometry.length && body
    ? [[ends.from, geometry[0]], [ends.to, geometry[geometry.length - 1]]].filter(([p]) => p).map(([p, c]) => [[p.lon, p.lat], c])
    : [];
  const features = [
    ...gaps.map((coordinates) => ({ type: "Feature", properties: { part: "gap" }, geometry: { type: "LineString", coordinates } })),
    ...(geometry.length ? [{ type: "Feature", properties: { part: "line" }, geometry: { type: "LineString", coordinates: geometry } }] : []),
    ...roads
      .map((r) => [r, roadName(r)])
      .filter(([r, name]) => name && r.line?.[1] > r.line?.[0])
      .map(([r, name]) => ({
        type: "Feature",
        properties: { part: "road", name },
        geometry: { type: "LineString", coordinates: geometry.slice(r.line[0], r.line[1] + 1) },
      })),
    ...points.map((p) => ({ type: "Feature", properties: { part: "end" }, geometry: { type: "Point", coordinates: [p.lon, p.lat] } })),
  ];
  source.setData({ type: "FeatureCollection", features });
  if (!body) return;
  const all = [...geometry, ...points.map((p) => [p.lon, p.lat])];
  if (!all.length) return;
  const lons = all.map((c) => c[0]);
  const lats = all.map((c) => c[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 60, maxZoom: 16, duration: 600 });
}

async function findRoute() {
  const mine = ++routing;
  const box = $("route-result");
  if (!ends.from || !ends.to) {
    lastRoute = null;
    box.classList.remove("busy");
    showRouteResult(null);
    showRoute(null);
    return;
  }
  // A 町丁目 clicked before is put away: the map shows the route.
  ++asked;
  render([]);
  clearMap();
  $("credits").textContent = "";
  const points = [ends.from, ends.to].map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
  const params = new URLSearchParams({ mode: travel, points });
  if (travel === "drive" && $("avoid").checked) params.set("avoid", "motorways,motorroads,tolls");
  // The ends are on the map at once, the line once found: a click shows
  // where it landed before the search answers.
  showRoute(null);
  // The route shown dims while the next is searched; with none, the wait is said.
  box.classList.add("busy");
  if (!lastRoute?.found) box.innerHTML = `<p class="summary empty">${escape(t("Searching…", "探しています…"))}</p>`;
  let body;
  try {
    let res = await fetch(`${API}/v1/jp-route?${params}`);
    // A 503 with Retry-After is a search that found no room: asked once more.
    if (res.status === 503 && res.headers.get("Retry-After")) {
      await new Promise((r) => setTimeout(r, 1000));
      if (mine !== routing) return;
      res = await fetch(`${API}/v1/jp-route?${params}`);
    }
    body = res.ok ? await res.json() : { unreached: true };
  } catch {
    body = { unreached: true };
  }
  if (mine !== routing || mode !== "routes") return;
  box.classList.remove("busy");
  lastRoute = body;
  showRouteResult(body);
  showRoute(body);
}

// An end's field: what is typed is looked up as the box looks up a place
// (/v1/search, items), and those with a point suggested; one chosen (a
// click, or Enter for the one marked) is the end, and the route is asked.
function endField(which) {
  const field = $(which);
  const list = $(`${which}-list`);
  let found = [];
  // The text `found` answers: Enter chooses only from what was found for it.
  let foundFor = "";
  let marked = 0;
  let timer = null;
  let asking = 0;
  const close = () => {
    list.hidden = true;
    field.setAttribute("aria-expanded", "false");
    field.removeAttribute("aria-activedescendant");
  };
  const draw = () => {
    list.innerHTML = found
      .map((r, i) => `<li role="option" id="${which}-option-${i}" data-i="${i}" aria-selected="${i === marked}"><span class="kind">${escape(kindLabel(r))}</span><span class="name">${escape(r.name)}</span><span class="where">${escape(r.where)}</span></li>`)
      .join("");
    list.hidden = !found.length;
    field.setAttribute("aria-expanded", String(found.length > 0));
    if (found.length) field.setAttribute("aria-activedescendant", `${which}-option-${marked}`);
    else field.removeAttribute("aria-activedescendant");
  };
  const choose = (i) => {
    const r = found[i];
    if (!r) return;
    field.value = r.name;
    ends[which] = { name: r.name, lon: r.lon, lat: r.lat };
    close();
    findRoute();
  };
  const look = async () => {
    const q = field.value.trim();
    const mine = ++asking;
    found = [];
    if (q) {
      const params = new URLSearchParams({ q, limit: "3" });
      if (lang()) params.set("lang", lang());
      try {
        const body = await (await fetch(`${API}/v1/search?${params}`)).json();
        if (mine !== asking) return;
        // Routes are Japan's; a place there is told by its name alone, its
        // continent saying nothing.
        found = items(body.sections ?? {})
          .filter((r) => r.lat != null && inJapan(r))
          .map((r) => (r.kind === "places" ? { ...r, where: "" } : r))
          .slice(0, 6);
      } catch {
        if (mine !== asking) return;
      }
    }
    marked = 0;
    foundFor = q;
    if (document.activeElement === field) draw();
    else close();
  };
  field.addEventListener("input", () => {
    if (ends[which]) {
      ends[which] = null;
      findRoute();
    }
    clearTimeout(timer);
    timer = setTimeout(look, 150);
  });
  field.addEventListener("keydown", (e) => {
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && found.length) {
      e.preventDefault();
      marked = (marked + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length;
      draw();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!list.hidden && foundFor === field.value.trim()) choose(marked);
    } else if (e.key === "Escape" && !list.hidden) {
      // Closes the list, and leaves the text (a search field would clear it).
      e.preventDefault();
      close();
    }
  });
  // A press on a suggestion, before the field's blur closes the list.
  list.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li) return;
    e.preventDefault();
    choose(Number(li.dataset.i));
  });
  field.addEventListener("blur", close);
  field.addEventListener("focus", () => {
    if (found.length && !ends[which]) draw();
  });
  return {
    set(end) {
      clearTimeout(timer);
      ++asking;
      found = [];
      close();
      field.value = end?.name ?? "";
      ends[which] = end;
    },
  };
}
const endFields = { from: endField("from"), to: endField("to") };
$("from").placeholder = t("Tokyo Station", "東京駅");
document.querySelector(".modes > .switch").setAttribute("aria-label", t("Search", "検索"));
document.querySelector(".travel > .switch").setAttribute("aria-label", t("Travel", "移動手段"));
$("to").placeholder = t("Yokohama Station", "横浜駅");

function setTravel(how) {
  travel = how;
  for (const b of document.querySelectorAll("[data-travel]")) b.setAttribute("aria-pressed", String(b.dataset.travel === how));
  // Motorways are for drives. A walk keeps the checkbox's room, so that
  // nothing below it moves.
  $("avoid-label").style.visibility = how === "drive" ? "" : "hidden";
  // Walks' limit (MAX_WALK_KM), said under the map.
  for (const el of document.querySelectorAll(".walk-only")) el.hidden = how !== "walk";
}
for (const b of document.querySelectorAll("[data-travel]")) {
  b.addEventListener("click", () => {
    if (travel === b.dataset.travel) return;
    setTravel(b.dataset.travel);
    findRoute();
  });
}
$("avoid").addEventListener("change", findRoute);

// A click on the map among routes: the start, then the end, and a click
// with both set starts again. The field shows the point as lat, lon.
function routeClick({ lat, lng: lon }) {
  const end = { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lon, lat };
  if (!ends.from) endFields.from.set(end);
  else if (!ends.to) endFields.to.set(end);
  else {
    endFields.from.set(end);
    endFields.to.set(null);
  }
  findRoute();
}
$("route").addEventListener("submit", (e) => e.preventDefault());

function tryRoute(i) {
  const example = ROUTE_EXAMPLES[i];
  if (!example) return;
  setMode("routes");
  setTravel(example.travel);
  $("avoid").checked = false;
  for (const which of ["from", "to"]) {
    const end = example[which];
    endFields[which].set({ name: t(...end.name), lon: end.lon, lat: end.lat });
  }
  findRoute();
}

// Places or routes: the box or the two ends, each with its examples. What
// the other showed on the map is put away, and a route is shown again on
// coming back to it. A click on the map shows its 町丁目 among places, and
// sets an end among routes (routeClick).
let mode = "places";
function setMode(next) {
  if (mode === next) return;
  mode = next;
  const routes = next === "routes";
  for (const b of document.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === next));
  $("search").hidden = routes;
  $("route").hidden = !routes;
  $("travel").hidden = !routes;
  $("route-result").hidden = !routes;
  $("hint-places").hidden = routes;
  $("hint-routes").hidden = !routes;
  // What either was still asking is not shown in the other; a route left
  // unanswered is asked again on coming back.
  clearTimeout(timer);
  ++asked;
  const unanswered = $("route-result").classList.contains("busy");
  ++routing;
  $("route-result").classList.remove("busy");
  if (unanswered) lastRoute = null;
  render([]);
  clearMap();
  $("credits").textContent = "";
  showExamples();
  if (routes) {
    if (!lastRoute && ends.from && ends.to) findRoute();
    else showRoute(lastRoute);
  } else {
    showRoute(null);
    if (input.value.trim()) search(input.value);
  }
}
for (const b of document.querySelectorAll("[data-mode]")) b.addEventListener("click", () => setMode(b.dataset.mode));
showExamples();

// ---- the catalog -------------------------------------------------------

// What each dataset's "try" does: a query typed, or a point clicked.
const TRY = {
  places: { q: "Paris" },
  "jp-pois": { q: "東京タワー" },
  "jp-postal": { q: "100-0005" },
  "jp-address": { q: "東京都千代田区丸の内1-9-1" },
  "jp-reverse": { point: [35.6586, 139.7454] },
  // The routing files: a route of ROUTE_EXAMPLES.
  "jp-drive": { route: 0 },
  "jp-walk": { route: 1 },
};


// Bytes as a person reads them, in decimal units as the downloader's sizes.
function size(bytes) {
  const [n, unit] = bytes >= 1e9 ? [bytes / 1e9, "GB"] : bytes >= 1e6 ? [bytes / 1e6, "MB"] : [bytes / 1e3, "kB"];
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${unit}`;
}

// The downloader's line for one dataset (scripts/download.sh), which saves
// its files with the manifest and checks them, ready to search offline.
const BASE = API || location.origin;
const downloadCommand = (id) => `curl -fsSL ${BASE}/download.sh | sh -s -- ${id}`;

// A dataset of a file or two links them as well, for a page that reads one
// directly; one of many files (places' 260) is fetched with the command.
const LINKED_FILES = 2;

// download.sh fetches a collection whose manifest is /files/<id>/manifest.json
// (scripts/download.sh, `known`); the routing files' is not, and their row
// links that manifest, which lists the files, in place of the command.
const FETCHED = /^\/files\/[^/]+\/manifest\.json$/;

function downloads(d) {
  const files = d.files ?? [];
  const total = files.reduce((n, f) => n + f.length, 0);
  if (!FETCHED.test(d.manifest ?? "")) {
    return `<span class="size">${escape(size(total))}</span>
    <span class="files"><a class="file" href="${escape(BASE + d.manifest)}">${escape(d.manifest.split("/").pop())}</a></span>
    <a class="credits-file" href="${escape(BASE)}/attribution/${escape(d.id)}.txt" download="ATTRIBUTION-${escape(d.id)}.txt">${escape(t("Credits (text)", "出典（テキスト）"))}</a>`;
  }
  const links =
    files.length <= LINKED_FILES
      ? files
          .map(
            (f) =>
              `<a class="file" href="${escape(BASE + f.url)}" download>${escape(f.url.split("/").pop())}</a> <span class="size">${escape(size(f.length))}</span>`,
          )
          .join("<br>")
      : "";
  return `<span class="size">${escape(size(total))}</span>
    <button type="button" class="copy" data-copy="${escape(d.id)}">${escape(t("Copy the command", "コマンドをコピー"))}</button>
    ${links ? `<span class="files">${links}</span>` : ""}
    <a class="credits-file" href="${escape(BASE)}/attribution/${escape(d.id)}.txt" download="ATTRIBUTION-${escape(d.id)}.txt">${escape(t("Credits (text)", "出典（テキスト）"))}</a>`;
}

// A dataset's licenses as the catalog names them (src/licenses.ts), linked to
// their terms.
function licenses(d) {
  return (d.licenses ?? [])
    .map((l) => (l.url ? `<a href="${escape(l.url)}">${escape(t(l.name, l.name_ja))}</a>` : escape(l.id)))
    .join("<br>");
}

// How many entries a dataset has (the catalog's `count`), rounded: 約1285万件,
// about 12.8M. Nothing where the catalog has none.
function countLabel(n) {
  if (!Number.isInteger(n)) return "";
  const ja = lang() === "ja";
  const f = new Intl.NumberFormat(ja ? "ja" : "en", { notation: "compact", maximumFractionDigits: ja ? 0 : 1 });
  return ja ? `約${f.format(n)}件` : `about ${f.format(n)}`;
}

async function catalog() {
  try {
    const { datasets } = await (await fetch(`${API}/v1/datasets`)).json();
    $("dataset-rows").innerHTML = datasets
      .map((d) => {
        const example = TRY[d.id];
        const route = ROUTE_EXAMPLES[example?.route];
        const label =
          example?.q ?? (example?.point ? t("A point in Tokyo", "東京の1地点") : route ? `${t(...route.from.name)} → ${t(...route.to.name)}` : "");
        return `<tr>
          <td><span class="id">${escape(d.id)}</span><span class="endpoint">${escape(d.endpoint)}</span>${d.count != null ? `<span class="count">${escape(countLabel(d.count))}</span>` : ""}</td>
          <td>${escape(lang() === "ja" ? d.about_ja ?? d.about : d.about)}</td>
          <td>${example ? `<button type="button" class="try${route ? " route" : ""}" data-id="${escape(d.id)}">${escape(label)}</button>` : ""}</td>
          <td class="download">${downloads(d)}</td>
          <td class="license">${licenses(d)}</td>
          <td class="updated">${escape(lang() === "ja" ? d.updates_ja ?? d.updates : d.updates)}${d.built ? `<br>${escape(t("built", "作成"))} ${escape(d.built)}` : ""}</td>
        </tr>`;
      })
      .join("");
  } catch {
    $("dataset-rows").innerHTML = `<tr><td colspan="6">${escape(t("The catalog could not be reached.", "カタログに接続できませんでした。"))}</td></tr>`;
  }
}

// The command is copied, and the button says so for a moment; where the
// clipboard is refused, the command is shown in its place to copy by hand.
$("dataset-rows").addEventListener("click", async (e) => {
  const button = e.target.closest("button[data-copy]");
  if (!button) return;
  const command = downloadCommand(button.dataset.copy);
  try {
    await navigator.clipboard.writeText(command);
    const label = button.textContent;
    button.textContent = t("Copied", "コピーしました");
    setTimeout(() => (button.textContent = label), 1500);
  } catch {
    button.outerHTML = `<code class="command">${escape(command)}</code>`;
  }
});
$("dataset-rows").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-id]");
  if (!button) return;
  const example = TRY[button.dataset.id];
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (example.route != null) {
    tryRoute(example.route);
    return;
  }
  setMode("places");
  if (example.q) {
    input.value = example.q;
    search(example.q, { near: false });
  } else if (example.point) {
    map?.flyTo({ center: [example.point[1], example.point[0]], zoom: 15, duration: 600 });
    reverse(...example.point);
  }
});

catalog();

// ---- the notice --------------------------------------------------------
// On a phone the footer's notice is two lines (style.css) until 詳しく
// opens it; the button is there only while some of it is folded away.
const notice = $("notice");
const noticeMore = $("notice-more");
notice.classList.add("foldable");
function foldNotice() {
  if (!notice.classList.contains("open")) noticeMore.hidden = notice.scrollHeight <= notice.clientHeight + 1;
}
noticeMore.addEventListener("click", () => {
  notice.classList.add("open");
  noticeMore.hidden = true;
  // The button had the focus; the text it opened takes it.
  notice.focus();
});
addEventListener("resize", foldNotice);
addEventListener("load", foldNotice);
foldNotice();
