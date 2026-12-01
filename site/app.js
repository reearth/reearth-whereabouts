// The landing page's live parts: the search box (/v1/search, and
// /v1/jp-pois?near= where the visitor has brought the map), the map
// (/v1/jp-reverse on a click), and the datasets and their sources, read from
// the catalog (/v1/datasets) so the page lists what is served, not a copy.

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
    // Re:Earth Papers' rendering of the Protomaps basemap, with its labels.
    style: {
      version: 8,
      sources: { papers: { type: "raster", url: `https://papers.reearth.land/styles/protomaps-${dark ? "dark" : "light"}/tilejson.json`, tileSize: 512 } },
      layers: [{ id: "papers", type: "raster", source: "papers" }],
    },
    center: [139.7454, 35.6586],
    zoom: 11,
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.on("load", () => {
    map.addSource("area", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    const pin = getComputedStyle(html).getPropertyValue("--pin").trim() || "#0d7a68";
    map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": pin, "fill-opacity": 0.15 } });
    map.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": pin, "line-width": 2 } });
  });
  map.on("click", (e) => reverse(e.lngLat.lat, e.lngLat.lng));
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
$("examples").innerHTML = EXAMPLES[lang() === "ja" ? "ja" : "en"]
  .map((q) => `<button type="button">${escape(q)}</button>`)
  .join("");

let timer = null;
const input = $("q");
input.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(() => search(input.value), 150);
});
$("examples").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button) return;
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

// ---- the catalog -------------------------------------------------------

// What each dataset's "try" does: a query typed, or a point clicked.
const TRY = {
  places: { q: "Paris" },
  "jp-pois": { q: "東京タワー" },
  "jp-postal": { q: "100-0005" },
  "jp-address": { q: "東京都千代田区丸の内1-9-1" },
  "jp-reverse": { point: [35.6586, 139.7454] },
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

function downloads(d) {
  const files = d.files ?? [];
  const total = files.reduce((n, f) => n + f.length, 0);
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
        const label = example?.q ?? (example?.point ? t("A point in Tokyo", "東京の1地点") : "");
        return `<tr>
          <td><span class="id">${escape(d.id)}</span><span class="endpoint">${escape(d.endpoint)}</span>${d.count != null ? `<span class="count">${escape(countLabel(d.count))}</span>` : ""}</td>
          <td>${escape(lang() === "ja" ? d.about_ja ?? d.about : d.about)}</td>
          <td>${example ? `<button type="button" class="try" data-id="${escape(d.id)}">${escape(label)}</button>` : ""}</td>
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
  if (example.q) {
    input.value = example.q;
    search(example.q, { near: false });
  } else if (example.point) {
    map?.flyTo({ center: [example.point[1], example.point[0]], zoom: 15, duration: 600 });
    reverse(...example.point);
  }
});

catalog();
