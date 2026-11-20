// GET /: one self-contained page for trying /v1/autocomplete in a browser,
// and /v1/jp-postal and /v1/jp-address, chosen under "Search".
//
// Everything is inline except MapLibre GL JS (unpkg, pinned, with SRI) and the
// OpenFreeMap basemap, which needs no key. The page works without the map:
// search, results, costs and credits never wait on it.
//
// The inline script is allowed by its SHA-256 in the Content-Security-Policy,
// computed once per isolate from the very string served, so editing the
// script cannot leave a stale hash behind.

const MAPLIBRE = "https://unpkg.com/maplibre-gl@5.24.0/dist";
const MAPLIBRE_JS_SRI = "sha384-5+cfbwT0iiub6VsQAdn6yz16nr6sDiQoHx6tm4O8OVYXHYOxcffFmCJBL0dgdvGp";
const MAPLIBRE_CSS_SRI = "sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK";
const BASEMAP = "https://tiles.openfreemap.org/styles/liberty";
const BASEMAP_HOST = "https://tiles.openfreemap.org";

const STYLE = String.raw`
:root {
  color-scheme: light dark;
  --bg: #f7f7f5;
  --panel: #ffffff;
  --text: #1b1d1f;
  --muted: #62676d;
  --line: #e2e3e0;
  --accent: #0a66c2;
  --accent-soft: #e5effa;
  --active: #eef3f9;
  --exact: #1d7a46;
  --exact-bg: #e3f3e9;
  --code: #8a4b00;
  --code-bg: #fbeedd;
  --prefix: #505860;
  --prefix-bg: #ebedef;
  --hit: #1d7a46;
  --miss: #b54708;
  --error: #b42318;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131416;
    --panel: #1b1d20;
    --text: #e8e9ea;
    --muted: #9aa0a6;
    --line: #2d3034;
    --accent: #6cb0ff;
    --accent-soft: #1d2a3a;
    --active: #232a33;
    --exact: #6fd49a;
    --exact-bg: #17301f;
    --code: #f0b46a;
    --code-bg: #352712;
    --prefix: #b4bac0;
    --prefix-bg: #2a2d31;
    --hit: #6fd49a;
    --miss: #f5a35c;
    --error: #ff8a80;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN",
    "Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", Meiryo, sans-serif;
  -webkit-text-size-adjust: 100%;
}
a { color: var(--accent); }
code, .mono { font-family: var(--mono); font-size: 0.86em; }
header {
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
header h1 { margin: 0; font-size: 18px; font-weight: 650; }
header p { margin: 2px 0 0; color: var(--muted); font-size: 13.5px; }
header .links { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 13px; }
header .links a { text-decoration: none; overflow-wrap: anywhere; }
header .links a:hover { text-decoration: underline; }
.app {
  display: grid;
  grid-template-columns: minmax(320px, 440px) 1fr;
  grid-template-areas: "side map";
  height: calc(100vh - var(--header-h, 96px));
  height: calc(100dvh - var(--header-h, 96px));
  min-height: 420px;
}
.side {
  grid-area: side;
  overflow-y: auto;
  border-right: 1px solid var(--line);
  background: var(--panel);
  display: flex;
  flex-direction: column;
}
.side > * { flex-shrink: 0; }
.controls { padding: 12px 16px; border-bottom: 1px solid var(--line); }
.search {
  width: 100%;
  font: inherit;
  font-size: 17px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
}
.search:focus, .opts input:focus, .opts select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.opts { display: flex; gap: 10px; margin-top: 8px; font-size: 13px; color: var(--muted); align-items: center; flex-wrap: wrap; }
.opts label { display: flex; align-items: center; gap: 6px; }
.opts input, .opts select {
  font: inherit;
  font-size: 14px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
}
.opts input { width: 9em; text-transform: uppercase; }
.opts input[type="checkbox"] { width: auto; margin: 0; }
.opts input#prefer { width: 6em; }
.prefer { display: inline-flex; align-items: center; gap: 6px; }
.linkish { font: inherit; color: var(--accent); background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; }
.opts input::placeholder { text-transform: none; }
.stats { padding: 8px 16px; border-bottom: 1px solid var(--line); font-size: 12.5px; color: var(--muted); min-height: 38px; }
.stats .nums { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.stats b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
.stats .hit { color: var(--hit); }
.stats .miss { color: var(--miss); }
.stats .err { color: var(--error); }
ul.results { list-style: none; margin: 0; padding: 4px 0; flex: 1 0 auto; }
.results li { padding: 8px 16px; cursor: pointer; border-left: 3px solid transparent; }
.results li:hover { background: var(--active); }
.results li[aria-selected="true"] { background: var(--accent-soft); border-left-color: var(--accent); }
.results .top { display: flex; align-items: baseline; gap: 8px; }
.results .name { font-weight: 600; overflow-wrap: anywhere; }
.results .default { font-size: 12.5px; color: var(--muted); overflow-wrap: anywhere; }
.results .meta { font-size: 12.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 0 10px; }
.results .empty { color: var(--muted); cursor: default; font-size: 14px; }
.results .empty:hover { background: none; }
.badge {
  font-size: 11px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 99px;
  font-weight: 600;
  letter-spacing: 0.02em;
  flex: none;
}
.badge.exact { color: var(--exact); background: var(--exact-bg); }
.badge.code { color: var(--code); background: var(--code-bg); }
.badge.prefix { color: var(--prefix); background: var(--prefix-bg); }
.badge.within, .badge.fuzzy { color: var(--code); background: var(--code-bg); }
.badge.inside { color: var(--exact); background: var(--exact-bg); }
.opts .off { opacity: 0.45; }
details.log { padding: 6px 16px 10px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
details.log summary { cursor: pointer; }
.log table { width: 100%; border-collapse: collapse; margin-top: 4px; font-variant-numeric: tabular-nums; }
.log th, .log td { text-align: right; padding: 2px 4px; white-space: nowrap; }
.log th:first-child, .log td:first-child { text-align: left; white-space: normal; overflow-wrap: anywhere; }
.log th { font-weight: 600; }
.credits { padding: 10px 16px 14px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
.credits p { margin: 2px 0; }
.mapwrap { grid-area: map; position: relative; min-height: 0; }
#map { position: absolute; inset: 0; }
/* Where near= points: the map's centre, while "Near map center" is on. */
.crosshair {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 22px;
  height: 22px;
  margin: -11px 0 0 -11px;
  pointer-events: none;
  border: 2px solid #e8590c;
  border-radius: 50%;
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85);
}
.crosshair[hidden] { display: none; }
.results .dist { font-variant-numeric: tabular-nums; color: var(--text); }
.mapnote {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  text-align: center;
  color: var(--muted);
  font-size: 13.5px;
}
/* display: flex above would otherwise beat the hidden attribute, leaving an
   invisible layer over the map that swallows every drag and wheel. */
.mapnote[hidden] { display: none; }
/* The map's own controls stay dark-on-light over the light basemap in either scheme. */
.maplibregl-ctrl-attrib, .maplibregl-ctrl-attrib a { color: rgba(0, 0, 0, 0.75); }
.maplibregl-popup-content { font-size: 13px; line-height: 1.4; padding: 6px 10px; color: #1b1d1f; }
@media (max-width: 760px) {
  /* One column: the map right under the results, the log and credits below it. */
  .app { display: flex; flex-direction: column; height: auto; min-height: 0; background: var(--panel); }
  .side { display: contents; }
  .controls { order: 1; }
  .stats { order: 2; }
  .results { order: 3; }
  .mapwrap { order: 4; height: 46vh; flex: none; border-top: 1px solid var(--line); }
  details.log { order: 5; }
  .credits { order: 6; }
}
`;

const SCRIPT = String.raw`
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var input = $("q"), countriesInput = $("countries"), limitSelect = $("limit"), langSelect = $("lang"), typesSelect = $("types");
  var preferInput = $("prefer"), preferText = $("prefer-text"), preferChange = $("prefer-change");
  var nearBox = $("near"), crosshair = $("crosshair");
  var list = $("results"), statsBox = $("stats"), logBody = $("logbody"), attribution = $("attribution");
  var DEBOUNCE_MS = 120, LOG_MAX = 12;

  var results = [];
  var active = -1;
  var controller = null;
  var timer = 0;
  var seq = 0;
  var map = null, mapReady = false, popup = null;

  document.documentElement.style.setProperty("--header-h", document.querySelector("header").offsetHeight + "px");

  // State from the address bar, so a search can be linked.
  var params = new URLSearchParams(location.search);
  if (params.get("q")) input.value = params.get("q");
  // The visitor's own country is preferred, not filtered by: its places rank
  // higher and the rest still show. It comes from the Worker's view of the
  // request. An explicit prefer= in the address, even an empty one, wins, so
  // a search without the preference can be linked too. countries= is a
  // filter, and only what the address or the visitor puts in it.
  var home = (document.querySelector('meta[name="places-country"]') || {}).content || "";
  if (params.has("countries")) countriesInput.value = params.get("countries");
  preferInput.value = params.has("prefer") ? params.get("prefer") : home;
  if (params.get("limit")) limitSelect.value = params.get("limit");
  // near= in the address: POIs near that point, which the map centres on.
  var nearStart = null;
  var nm = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(params.get("near") || "");
  if (nm && Math.abs(nm[1]) <= 90 && Math.abs(nm[2]) <= 180) {
    nearStart = [Number(nm[2]), Number(nm[1])];
    nearBox.checked = true;
  }
  for (var t = 0; t < typesSelect.options.length; t++) {
    var v = typesSelect.options[t].value;
    if (v === params.get("types") || v === params.get("api")) typesSelect.value = v;
  }
  // A link may name one of the select's languages; anything else is Auto.
  for (var o = 0; o < langSelect.options.length; o++) {
    if (langSelect.options[o].value && langSelect.options[o].value === params.get("lang")) langSelect.value = params.get("lang");
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function codes(value) {
    return value.replace(/[\s;]+/g, ",").replace(/,+/g, ",").replace(/^,|,$/g, "").toUpperCase();
  }

  // "Search" picks the endpoint too: the Japan ones take q and limit only.
  var JP = { "jp-postal": "Postal code or address: 100-0001, 北海道札幌市中央区大通西…",
    "jp-address": "Address, prefecture first: 東京都千代田区丸の内1-9-1…",
    "jp-reverse": "A point as lat,lon, or click the map: 35.6812,139.7671" };
  // lat,lon as typed for jp-reverse, or null.
  function point() {
    var m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(input.value);
    return m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180 ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
  }
  // Set by a click on the map, so that the answer does not move it.
  var clicked = false;
  var PLACEHOLDER = input.placeholder;
  function jp() { return JP[typesSelect.value] ? typesSelect.value : null; }
  function showMode() {
    var j = jp();
    input.placeholder = j ? JP[j] : PLACEHOLDER;
    [countriesInput, preferInput, langSelect, nearBox].forEach(function (c) {
      c.disabled = Boolean(j) || (c === nearBox && nearDisabled);
      var label = c.closest("label");
      if (label) label.classList.toggle("off", Boolean(j));
    });
    preferChange.disabled = Boolean(j);
    preferText.parentNode.classList.toggle("off", Boolean(j));
    crosshair.hidden = Boolean(j) || !nearBox.checked;
  }
  // The Japan answers as the list draws a result: a name, a match, maybe a point.
  function adapt(items, body) {
    var j = jp();
    if (j === "jp-reverse") return items.map(function (r) {
      return { name: r.address, match: "inside", lat: body.lat, lon: body.lon, rings: r.rings,
        note: [r.address_from ? "from the " + r.address_from : null, r.municipality_code,
          body.candidates + " candidate" + (body.candidates === 1 ? "" : "s"), "cell " + body.cell].filter(Boolean).join(" · ") };
    });
    if (j === "jp-postal") return items.map(function (r) {
      return { name: "〒" + r.code.slice(0, 3) + "-" + r.code.slice(3) + " " + r.address, match: r.match, lat: null, lon: null };
    });
    if (j === "jp-address") return items.map(function (r) {
      return { name: r.address, match: r.match, lat: r.lat, lon: r.lon, note: (r.position_from ? "point: " + r.position_from : "no point") + (r.score != null ? " · score " + r.score : "") };
    });
    return items;
  }
  var nearDisabled = false;

  function showPrefer() {
    var p = codes(preferInput.value);
    preferText.textContent = p ? "Preferring " + p : "No country preferred";
    preferChange.textContent = p ? "change" : "prefer one";
  }

  function apiUrl() {
    var p = new URLSearchParams();
    p.set("q", input.value.trim());
    if (jp() === "jp-reverse") {
      var pt = point();
      var r = new URLSearchParams();
      if (pt) { r.set("lat", String(pt.lat)); r.set("lon", String(pt.lon)); }
      r.set("geometry", "1");
      return "/v1/jp-reverse?" + r.toString();
    }
    if (jp()) {
      if (limitSelect.value !== "10") p.set("limit", limitSelect.value);
      return "/v1/" + jp() + "?" + p.toString();
    }
    var c = codes(countriesInput.value);
    if (c) p.set("countries", c);
    var pr = codes(preferInput.value);
    if (pr) p.set("prefer", pr);
    if (limitSelect.value !== "10") p.set("limit", limitSelect.value);
    if (typesSelect.value !== "place") p.set("types", typesSelect.value);
    var c = nearCenter();
    if (c) p.set("near", c[1].toFixed(5) + "," + c[0].toFixed(5));
    // Auto is the browser's language; the API shows names in it when it has them.
    p.set("lang", langSelect.value || navigator.language || "");
    if (!p.get("lang")) p.delete("lang");
    return "/v1/autocomplete?" + p.toString();
  }

  // The point near= sends: the map's centre while the option is on, or the
  // address's near= until the map is up. [lon, lat], or null.
  function nearCenter() {
    if (!nearBox.checked) return null;
    if (mapReady) {
      var c = map.getCenter().wrap();
      return [c.lng, c.lat];
    }
    return nearStart;
  }

  function fmtDistance(m) {
    if (m < 1000) return m + " m";
    return (m < 10000 ? (m / 1000).toFixed(1) : Math.round(m / 1000).toLocaleString("en")) + " km";
  }

  function syncAddress() {
    var u = new URL(location.href);
    var a = new URL(apiUrl(), location.href);
    if (!a.searchParams.has("prefer") && home && !jp()) a.searchParams.set("prefer", "");
    if (jp()) a.searchParams.set("api", jp());
    u.search = input.value.trim() ? a.search : "";
    history.replaceState(null, "", u);
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  }

  function serverTiming(header) {
    var out = {};
    (header || "").split(",").forEach(function (part) {
      var m = /^\s*([\w-]+)(.*)$/.exec(part);
      if (!m) return;
      var dur = /dur=([\d.]+)/.exec(m[2]);
      var desc = /desc="?([^";]*)"?/.exec(m[2]);
      out[m[1]] = dur ? Number(dur[1]) : desc ? (isNaN(desc[1]) ? desc[1] : Number(desc[1])) : null;
    });
    return out;
  }

  function run() {
    syncAddress();
    var q = input.value.trim();
    if (controller) controller.abort();
    controller = null;
    if (!q || (jp() === "jp-reverse" && !point())) {
      seq++;
      render([]);
      statsBox.textContent = promptText();
      return;
    }
    var my = ++seq;
    var ctrl = new AbortController();
    controller = ctrl;
    var url = apiUrl();
    var t0 = performance.now();
    fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } })
      .then(function (res) {
        return res.json().then(function (body) { return { res: res, body: body }; });
      })
      .then(function (r) {
        if (my !== seq) return; // a newer request owns the list now
        var rtt = Math.round(performance.now() - t0);
        var st = serverTiming(r.res.headers.get("Server-Timing"));
        if (!r.res.ok) {
          render([]);
          showError((r.body && r.body.error) || "HTTP " + r.res.status, rtt);
          return;
        }
        render(adapt(r.body.results || [], r.body));
        showStats(r.body, st, rtt);
        logRequest(q, r.body, st, rtt);
        showCredits(r.body);
      })
      .catch(function (e) {
        if (e.name === "AbortError" || my !== seq) return;
        render([]);
        showError(String(e.message || e), null);
      });
  }

  function showError(message, rtt) {
    statsBox.textContent = "";
    statsBox.appendChild(el("span", "err", message));
    if (rtt != null) statsBox.appendChild(document.createTextNode(" · round trip " + rtt + " ms"));
  }

  function stat(parent, label, value, cls) {
    var s = el("span", null, label + " ");
    var b = el("b", cls || null, String(value));
    s.appendChild(b);
    parent.appendChild(s);
  }

  function showStats(body, st, rtt) {
    statsBox.textContent = "";
    var nums = el("div", "nums");
    var reads = body.cost ? body.cost.range_reads : st.reads;
    stat(nums, "range reads", reads);
    if (st.chunk_hit != null) stat(nums, "chunk hits", st.chunk_hit, "hit");
    if (st.chunk_miss != null) stat(nums, "misses", st.chunk_miss, st.chunk_miss ? "miss" : "hit");
    if (st.total != null) stat(nums, "server", st.total + " ms");
    if (st.r2) stat(nums, "R2", st.r2 + " ms");
    stat(nums, "round trip", rtt + " ms");
    statsBox.appendChild(nums);
    var ds = [body.dataset, body.pois_dataset].filter(Boolean);
    if (ds.length) {
      var d = el("div", null,
        (st.answer === "hit" ? "Answer from edge cache" : st.chunk_miss ? "Edge cache miss" : "All from edge cache") + " · " +
        ds.map(function (x) {
          return x.name + " v" + x.version + (x.segments ? " · opened " + (x.segments.join(", ") || "no segment") : "");
        }).join(" · "));
      statsBox.appendChild(d);
    }
  }

  function logRequest(q, body, st, rtt) {
    var tr = el("tr");
    [q, (body.results || []).length, body.cost ? body.cost.range_reads : "",
      (st.chunk_hit != null ? st.chunk_hit : "") + "/" + (st.chunk_miss != null ? st.chunk_miss : ""),
      st.total != null ? st.total : "", rtt].forEach(function (v, i) {
      var td = el("td", null, String(v));
      if (i === 3 && st.chunk_miss) td.className = "miss";
      tr.appendChild(td);
    });
    logBody.insertBefore(tr, logBody.firstChild);
    while (logBody.children.length > LOG_MAX) logBody.removeChild(logBody.lastChild);
  }

  function showCredits(body) {
    var a = body.attribution || [];
    if (!a.length) return;
    attribution.textContent = "Data: " + a.join("; ") + (body.license && body.license.length ? " (" + body.license.join(", ") + ")" : "");
  }

  function fmt(n) { return (Math.round(n * 1e5) / 1e5).toFixed(5); }

  function render(items) {
    results = items;
    active = -1;
    list.textContent = "";
    input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-expanded", items.length ? "true" : "false");
    if (!items.length && input.value.trim()) {
      list.appendChild(el("li", "empty", "No results."));
    }
    items.forEach(function (p, i) {
      var li = el("li");
      li.id = "r" + i;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      var top = el("div", "top");
      top.appendChild(el("span", "name", p.name));
      if (p.match) top.appendChild(el("span", "badge " + p.match, p.match));      li.appendChild(top);
      if (p.name_default && p.name_default !== p.name) li.appendChild(el("div", "default", p.name_default));
      var meta = el("div", "meta");
      if (p.distance_m != null) meta.appendChild(el("span", "dist", fmtDistance(p.distance_m)));
      if (p.source) meta.appendChild(el("span", "mono", p.source));
      if (p.lat != null) meta.appendChild(el("span", "mono", fmt(p.lat) + ", " + fmt(p.lon)));
      if (p.note) meta.appendChild(el("span", null, p.note));
      if (p.country) meta.appendChild(el("span", null, p.country));
      if (p.type === "poi") meta.appendChild(el("span", null, [p.category, p.city].filter(Boolean).join(" · ") || "POI"));
      if (p.lines) meta.appendChild(el("span", null, p.lines.map(function (l) { return l.name; }).join("・")));
      else if (p.segment) meta.appendChild(el("span", null, p.segment));
      if (p.population) meta.appendChild(el("span", null, "pop. " + p.population.toLocaleString("en")));
      li.appendChild(meta);
      li.addEventListener("mousedown", function (e) { e.preventDefault(); });
      li.addEventListener("click", function () { select(i, true); });
      list.appendChild(li);
    });
    drawMap(true);
  }

  function select(i, zoom) {
    if (active >= 0 && list.children[active]) list.children[active].setAttribute("aria-selected", "false");
    active = i;
    if (i < 0) {
      input.removeAttribute("aria-activedescendant");
      drawMap(false);
      return;
    }
    var li = list.children[i];
    li.setAttribute("aria-selected", "true");
    li.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", li.id);
    drawMap(false, zoom);
  }

  input.addEventListener("keydown", function (e) {
    var n = results.length;
    if (e.key === "ArrowDown" && n) {
      e.preventDefault();
      select(active < n - 1 ? active + 1 : 0, false);
    } else if (e.key === "ArrowUp" && n) {
      e.preventDefault();
      select(active > 0 ? active - 1 : n - 1, false);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (n) select(active >= 0 ? active : 0, true);
    } else if (e.key === "Escape") {
      if (active >= 0) select(-1);
      else { input.value = ""; schedule(); }
    }
  });
  input.addEventListener("input", schedule);
  countriesInput.addEventListener("input", schedule);
  preferInput.addEventListener("input", function () { showPrefer(); schedule(); });
  preferChange.addEventListener("click", function () {
    preferInput.hidden = !preferInput.hidden;
    if (!preferInput.hidden) { preferInput.focus(); preferInput.select(); }
  });
  showPrefer();
  limitSelect.addEventListener("change", schedule);
  langSelect.addEventListener("change", schedule);
  typesSelect.addEventListener("change", function () { showMode(); schedule(); input.focus(); });
  nearBox.addEventListener("change", function () {
    crosshair.hidden = !nearBox.checked;
    // Near ranks POIs; with Places alone it would only add distances.
    if (nearBox.checked && typesSelect.value === "place") typesSelect.value = "poi";
    schedule();
  });
  crosshair.hidden = !nearBox.checked;
  showMode();
  $("form").addEventListener("submit", function (e) { e.preventDefault(); });

  // Map. Optional: the page stays whole if MapLibre, WebGL or the style fails.
  function mapNote(text) {
    var note = $("mapnote");
    note.textContent = text;
    note.hidden = false;
  }

  function features() {
    return {
      type: "FeatureCollection",
      features: results.map(function (p, i) {
        if (p.lat == null) return null;
        return {
          type: "Feature",
          id: i,
          properties: { i: i, name: p.name, sel: i === active ? 1 : 0, rank: String(i + 1) },
          geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        };
      }).filter(Boolean),
    };
  }

  function drawMap(fit, zoom) {
    if (!mapReady) return;
    map.getSource("places").setData(features());
    // The 町丁目 a point is in, as the rings it was tested against.
    map.getSource("areas").setData({
      type: "FeatureCollection",
      features: results.filter(function (p) { return p.rings; }).map(function (p) {
        return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: p.rings } };
      }),
    });
    var wasClicked = clicked;
    clicked = false;
    if (wasClicked) return;
    if (popup) { popup.remove(); popup = null; }
    var located = results.filter(function (p) { return p.lat != null; });
    if (active >= 0) {
      var p = results[active];
      if (p.lat == null) return;
      popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12 })
        .setLngLat([p.lon, p.lat]).setText(p.name).addTo(map);
      if (zoom) map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 11), duration: 600 });
      else if (!map.getBounds().contains([p.lon, p.lat])) map.easeTo({ center: [p.lon, p.lat], duration: 300 });
      return;
    }
    // Near the map's centre, the map stays where it was put: fitting it to
    // the results would move the point the next keystroke is near.
    if (!fit || !located.length || (nearBox.checked && !jp())) return;
    if (located.length === 1) {
      map.easeTo({ center: [located[0].lon, located[0].lat], zoom: jp() ? 13 : 9, duration: 400 });
      return;
    }
    var b = new maplibregl.LngLatBounds();
    located.forEach(function (p) { b.extend([p.lon, p.lat]); });
    map.fitBounds(b, { padding: 48, maxZoom: 11, duration: 400 });
  }

  // Without a map there is no centre to be near, except one from the address.
  function nearOff() {
    if (nearStart) return;
    nearBox.checked = false;
    nearBox.disabled = true;
    nearDisabled = true;
    crosshair.hidden = true;
  }

  function initMap() {
    if (!window.maplibregl) { mapNote("The map could not be loaded. Search still works."); nearOff(); return; }
    try {
      map = new maplibregl.Map({
        container: "map",
        style: ${JSON.stringify(BASEMAP)},
        center: nearStart || [139.7, 35.68],
        zoom: nearStart ? 13 : 2,
        attributionControl: { compact: false },
        cooperativeGestures: matchMedia("(max-width: 760px)").matches,
      });
    } catch (e) {
      mapNote("The map is unavailable here (" + (e.message || e) + "). Search still works.");
      nearOff();
      return;
    }
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.on("error", function (e) { if (!mapReady) console.warn("map:", e && e.error); });
    map.on("load", function () {
      map.addSource("areas", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "areas-fill", type: "fill", source: "areas", paint: { "fill-color": "#0a66c2", "fill-opacity": 0.18 } });
      map.addLayer({ id: "areas-line", type: "line", source: "areas", paint: { "line-color": "#0a66c2", "line-width": 2 } });
      map.addSource("places", { type: "geojson", data: features() });
      map.addLayer({
        id: "places",
        type: "circle",
        source: "places",
        paint: {
          "circle-radius": ["case", ["==", ["get", "sel"], 1], 9, 6],
          "circle-color": ["case", ["==", ["get", "sel"], 1], "#e8590c", "#0a66c2"],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2,
        },
      });
      map.on("click", "places", function (e) { select(e.features[0].properties.i, false); });
      // In jp-reverse, a click asks which 町丁目 holds that point.
      map.on("click", function (e) {
        if (jp() !== "jp-reverse") return;
        input.value = e.lngLat.lat.toFixed(6) + "," + e.lngLat.wrap().lng.toFixed(6);
        clicked = true;
        run();
      });
      map.on("mouseenter", "places", function () { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", "places", function () { map.getCanvas().style.cursor = ""; });
      mapReady = true;
      // Moved by hand, with the option on: ask again near the new centre.
      map.on("moveend", function (e) { if (e.originalEvent && nearBox.checked && !jp() && input.value.trim()) schedule(); });
      drawMap(true);
    });
  }

  if (document.readyState === "complete") initMap();
  else window.addEventListener("load", initMap);

  function promptText() {
    return jp() === "jp-postal" ? "Type a Japanese postal code, or an address to find its codes."
      : jp() === "jp-address" ? "Type a Japanese address, prefecture first, to the block number if you like."
      : jp() === "jp-reverse" ? "Click the map in Japan, or type lat,lon, to find the 町丁目 there."
      : "Type a place name, in any script.";
  }
  statsBox.textContent = promptText();
  if (input.value.trim()) run();
  input.focus();
})();
`;

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<!--COUNTRY-->
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Re:Earth Places</title>
<meta name="description" content="Place autocomplete from static mokuji files at the edge. Try the API.">
<link rel="stylesheet" href="${MAPLIBRE}/maplibre-gl.css" integrity="${MAPLIBRE_CSS_SRI}" crossorigin="anonymous">
<script src="${MAPLIBRE}/maplibre-gl.js" integrity="${MAPLIBRE_JS_SRI}" crossorigin="anonymous" defer></script>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>Re:Earth Places</h1>
  <p>Place search from immutable <a href="https://github.com/reearth/mokuji">mokuji</a> index files on R2, read in bounded range reads and cached at the edge. Type to try the autocomplete API.</p>
  <nav class="links" aria-label="API examples">
    <a href="/v1/autocomplete?q=hnd"><code>/v1/autocomplete?q=hnd</code></a>
    <a href="/v1/autocomplete?q=%E6%9D%B1%E4%BA%AC%E3%82%BF&amp;countries=JP"><code>/v1/autocomplete?q=東京タ&amp;countries=JP</code></a>
    <a href="/v1/autocomplete?q=par&amp;limit=20"><code>?q=par&amp;limit=20</code></a>
    <a href="/v1/datasets"><code>/v1/datasets</code></a>
    <a href="/v1/jp-postal?q=100-0001"><code>/v1/jp-postal?q=100-0001</code></a>
    <a href="/v1/jp-address?q=%E6%9D%B1%E4%BA%AC%E9%83%BD%E5%8D%83%E4%BB%A3%E7%94%B0%E5%8C%BA%E4%B8%B8%E3%81%AE%E5%86%851-9-1"><code>/v1/jp-address?q=東京都千代田区丸の内1-9-1</code></a>
  </nav>
</header>
<div class="app">
  <section class="side">
    <form class="controls" id="form" role="search" autocomplete="off">
      <input class="search" id="q" type="search" placeholder="Search places: tokyo, 東京タ, hnd, Zürich…"
        aria-label="Place name" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="results"
        spellcheck="false" autocapitalize="off" enterkeyhint="search">
      <div class="opts">
        <label>Countries <input id="countries" placeholder="e.g. JP,US" aria-describedby="countries-help" spellcheck="false" autocapitalize="characters"></label>
        <label>Search <select id="types"><option value="place" selected>Places</option><option value="poi">POIs (beta, Japan)</option><option value="place,poi">Both (POIs beta)</option><option value="jp-postal">Japan postal codes</option><option value="jp-address">Japan addresses</option><option value="jp-reverse">Japan 町丁目 at a point</option></select></label>
        <label title="Rank POIs by distance from the centre of the map, and show how far each result is"><input type="checkbox" id="near"> Near map center</label>
        <label>Limit <select id="limit"><option>5</option><option selected>10</option><option>20</option><option>50</option></select></label>
        <label>Names <select id="lang"><option value="" selected>Auto</option><option value="ja">日本語</option><option value="en">English</option><option value="ko">한국어</option><option value="zh-Hans">简体中文</option><option value="zh-Hant">繁體中文</option><option value="fr">Français</option><option value="de">Deutsch</option><option value="es">Español</option></select></label>
        <span class="prefer"><span id="prefer-text" aria-live="polite"></span> · <button type="button" class="linkish" id="prefer-change" aria-controls="prefer">change</button>
          <input id="prefer" hidden placeholder="none" aria-label="Preferred countries" spellcheck="false" autocapitalize="characters"></span>
        <span id="countries-help">Countries: ISO 3166-1 codes, comma separated, a filter. Preferred countries rank higher and the rest still show</span>
      </div>
    </form>
    <div class="stats" id="stats" aria-live="polite"></div>
    <ul class="results" id="results" role="listbox" aria-label="Places"></ul>
    <details class="log">
      <summary>Recent requests</summary>
      <table>
        <thead><tr><th>q</th><th>results</th><th>reads</th><th>hit/miss</th><th>server ms</th><th>rtt ms</th></tr></thead>
        <tbody id="logbody"></tbody>
      </table>
    </details>
    <footer class="credits">
      <p id="attribution">Data: GeoNames (geonames.org), CC BY 4.0</p>
      <p>Basemap: <a href="https://openfreemap.org">OpenFreeMap</a>, <a href="https://www.openmaptiles.org/">© OpenMapTiles</a>, data from <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>. Map rendering: <a href="https://maplibre.org">MapLibre GL JS</a>.</p>
    </footer>
  </section>
  <div class="mapwrap">
    <div id="map" role="region" aria-label="Map of results"></div>
    <div class="crosshair" id="crosshair" hidden></div>
    <div class="mapnote" id="mapnote" hidden></div>
  </div>
</div>
<script>${SCRIPT}</script>
</body>
</html>
`;

let csp;

async function contentSecurityPolicy() {
  if (!csp) {
    csp = crypto.subtle.digest("SHA-256", new TextEncoder().encode(SCRIPT)).then((d) => {
      const hash = btoa(String.fromCharCode(...new Uint8Array(d)));
      return [
        "default-src 'none'",
        `script-src 'sha256-${hash}' https://unpkg.com`,
        // MapLibre's stylesheet and the inline one; MapLibre also sets styles on elements.
        "style-src 'unsafe-inline' https://unpkg.com",
        `connect-src 'self' ${BASEMAP_HOST}`,
        `img-src 'self' data: blob: ${BASEMAP_HOST}`,
        // MapLibre runs its tile parsing in a worker made from a blob.
        "worker-src blob:",
        "child-src blob:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; ");
    });
  }
  return csp;
}

export async function page(request) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    // private: the page names the visitor's country, so shared caches must not keep it.
    "Cache-Control": "private, max-age=300",
    "Content-Security-Policy": await contentSecurityPolicy(),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
  // Two letters only: Cloudflare also reports XX (unknown) and T1 (Tor).
  const country = request.cf?.country;
  const meta = /^[A-Z]{2}$/.test(country ?? "") && country !== "XX" && country !== "T1"
    ? `<meta name="places-country" content="${country}">`
    : "";
  return new Response(request.method === "HEAD" ? null : HTML.replace("<!--COUNTRY-->", meta), { headers });
}
