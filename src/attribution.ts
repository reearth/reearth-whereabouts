// GET /attribution (English) and /ja/attribution (Japanese): each dataset's
// credits and licenses, the page a short credit links to, as Re:Earth
// Papers' /attribution is. It is made from the catalog (catalog.ts
// catalogOf), as /v1/datasets is, so a dataset cannot be served without
// being here, and nothing on it is written by hand twice: the credits are
// the files' own (SPEC.md §6), the licenses' names and terms src/licenses.ts.
// It uses the landing page's stylesheet and the shared nav bar (site/).
//
// The routing files /v1/jp-route reads are not in the catalog, and are credited
// below it, in words written here (ROUTING): their credit is the sources'
// (sources/overture-transportation, sources/osm-japan), which every answer
// of /v1/jp-route carries as the files give it.
//
// GET /attribution/<id>.txt is a dataset's credits as text, to keep with a
// copy of its files: scripts/download.sh saves it as ATTRIBUTION.txt.

import { catalogOf } from "./catalog.ts";
import type { DatasetEntry } from "./catalog.ts";
import { LICENSES } from "./licenses.ts";

/** The languages the page is in. */
export type Lang = "en" | "ja";

/** The page's words in one language; `about` names the field of a catalog
 * entry that says what the dataset is in it. */
interface Words {
  title: string;
  h1: string;
  lede: string;
  pois: string;
  text: string;
  textNote: string;
  license: string;
  credits: string;
  json: string;
  about: "about" | "about_ja";
  routing: string;
  routingAbout: string;
  drives: string;
  walks: string;
}

/** The routing files' credits, as their sources give them, and their license. */
const ROUTING = {
  drive: "© OpenStreetMap contributors. Available under the Open Database License. Data from TomTom. Overture Maps Foundation, overturemaps.org. Junction names © OpenStreetMap contributors, ODbL.",
  walk: "© OpenStreetMap contributors",
  license: "ODbL-1.0",
};

const ESCAPED: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ESCAPED[c]);

const TEXT: Record<Lang, Words> = {
  en: {
    title: "Attribution — Re:Earth Whereabouts",
    h1: "Attribution",
    lede: `Re:Earth Whereabouts is built from open data, each dataset under its sources' licenses. Where you use a dataset, its API answers or its files, show its credits below. Where there is no room for them, as in a map's corner, show <strong>Re:Earth Whereabouts</strong> linked to this page (<code>https://whereabouts.reearth.land/attribution</code>), as this site does. That is a credit by a link to the information, as CC BY 4.0 allows (3(a)(2)); the Public Data License 1.0 and the Government Standard Terms 2.0 both allow their content to be used under CC BY 4.0.`,
    pois: "An API answer of jp-pois carries only the credits of the places it returns (attribution). The files, used whole, carry all of those below.",
    text: "These credits as text",
    textNote: "download.sh saves it with the files, as ATTRIBUTION.txt.",
    license: "License",
    credits: "Credits",
    json: `The same, for a program: <a href="/v1/datasets"><code>/v1/datasets</code></a> (<code>attribution</code>, <code>licenses</code>).`,
    about: "about",
    routing: "Routes",
    routingAbout: `Walking and driving routes in Japan (<code>/v1/jp-route</code>) are made from OpenStreetMap and Overture Maps, under the Open Database License. A route is a Produced Work of that database: wherever one is shown, show its credit (the answer's <code>attribution</code>) where its users see it, near the map or the directions, without a click, with a link to <a href="https://www.openstreetmap.org/copyright">openstreetmap.org/copyright</a>. A link to this page alone is not enough for routes.`,
    drives: "Drives",
    walks: "Walks",
  },
  ja: {
    title: "出典 — Re:Earth Whereabouts",
    h1: "出典",
    lede: `Re:Earth Whereabouts はオープンデータから作っていて、データセットごとに元データのライセンスに従います。データセット（API の答えやファイル）を使うときは、下の出典を表示してください。地図の隅のように場所がないときは、このサイト自身がしているように、このページ（<code>https://whereabouts.reearth.land/ja/attribution</code>）へのリンクを付けて <strong>Re:Earth Whereabouts</strong> と表示してください。これは CC BY 4.0 が認める、出典の情報へのリンクによる表示です（3(a)(2)）。公共データ利用規約 1.0 と政府標準利用規約 2.0 は、どちらも CC BY 4.0 に従った利用を認めています。`,
    pois: "jp-pois の API の答えには、返した施設の出典だけが入ります（attribution）。ファイルを丸ごと使うときの出典は、下のすべてです。",
    text: "この出典をテキストで",
    textNote: "download.sh で落とすと、ファイルと一緒に ATTRIBUTION.txt として入ります。",
    license: "ライセンス",
    credits: "出典",
    json: `プログラムから読むなら同じものが <a href="/v1/datasets"><code>/v1/datasets</code></a> にあります（<code>attribution</code>、<code>licenses</code>）。`,
    about: "about_ja",
    routing: "経路",
    routingAbout: `日本の徒歩と車の経路（<code>/v1/jp-route</code>）は、OpenStreetMap と Overture Maps から Open Database License のもとで作っています。経路はそのデータベースの「生成物」（Produced Work）にあたります。経路を表示するときは、その出典（答えの <code>attribution</code>）を、地図や道順の近くの、クリックしなくても見える場所に表示し、<a href="https://www.openstreetmap.org/copyright">openstreetmap.org/copyright</a> へのリンクを付けてください。経路については、このページへのリンクだけでは足りません。`,
    drives: "車",
    walks: "徒歩",
  },
};

export function attributionPage(lang: Lang, datasets: DatasetEntry[]): string {
  const t = TEXT[lang];
  const sections = datasets
    .map((d) => {
      const licenses = d.licenses
        .map((l) => (l.url ? `<a href="${esc(l.url)}">${esc(lang === "ja" ? l.name_ja : l.name)}</a>` : esc(l.id)))
        .join(lang === "ja" ? "、" : ", ");
      // A POI file credits several sources in one string, "; " between them.
      const credits = [...new Set(d.attribution.flatMap((a) => a.split("; ")))].map((a) => `<li>${esc(a)}</li>`).join("");
      return `<section class="credit-set" id="${esc(d.id)}">
        <h2><code>${esc(d.id)}</code></h2>
        <p class="about">${esc(d[t.about] ?? d.about)}</p>
        <p class="licenses"><span class="label">${t.license}</span> ${licenses}</p>
        ${d.id === "jp-pois" ? `<p class="note">${esc(t.pois)}</p>` : ""}
        <ul class="sources">${credits}</ul>
        <p class="text"><a href="/attribution/${esc(d.id)}.txt" download="ATTRIBUTION-${esc(d.id)}.txt">${esc(t.text)}（${esc(d.id)}.txt）</a><span>${esc(t.textNote)}</span></p>
      </section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="${lang}" data-lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${esc(t.title)}</title>
<meta name="color-scheme" content="light dark" />
<link rel="canonical" href="https://whereabouts.reearth.land${lang === "ja" ? "/ja" : ""}/attribution" />
<link rel="alternate" hreflang="en" href="https://whereabouts.reearth.land/attribution" />
<link rel="alternate" hreflang="ja" href="https://whereabouts.reearth.land/ja/attribution" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<script src="/reearth-nav.js"></script>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+JP:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" />
<link rel="stylesheet" href="/style.css" />
</head>
<body>
<reearth-nav current="whereabouts" tone="light" solid>
  <div slot="end" class="lang-switch">
    <a href="/attribution" hreflang="en" data-set-lang="en">EN</a>
    <a href="/ja/attribution" hreflang="ja" data-set-lang="ja">日本語</a>
  </div>
</reearth-nav>
<main class="attribution">
  <p class="eyebrow"><a href="${lang === "ja" ? "/ja/" : "/"}">Re:Earth Whereabouts</a></p>
  <h1>${esc(t.h1)}</h1>
  <p class="section-lede">${t.lede}</p>
  ${sections}
  ${routingSection(lang)}
  <p class="json">${t.json}</p>
</main>
</body>
</html>
`;
}

/** The routing files' credits, apart from the catalog's datasets. */
function routingSection(lang: Lang): string {
  const t = TEXT[lang];
  const odbl = LICENSES[ROUTING.license];
  return `<section class="credit-set" id="route">
        <h2><code>route</code> — ${esc(t.routing)}</h2>
        <p class="about">${t.routingAbout}</p>
        <p class="licenses"><span class="label">${t.license}</span> <a href="${esc(odbl.url)}">${esc(lang === "ja" ? odbl.name_ja : odbl.name)}</a></p>
        <ul class="sources"><li>${esc(t.drives)}: ${esc(ROUTING.drive)}</li><li>${esc(t.walks)}: ${esc(ROUTING.walk)}</li></ul>
      </section>`;
}

/** A dataset's credits as text: what it is, its licenses and their terms,
 * and every credit its files carry, in English and Japanese headings. */
export function attributionText(d: DatasetEntry): string {
  const credits = [...new Set(d.attribution.flatMap((a) => a.split("; ")))];
  const lines = [
    `Re:Earth Whereabouts — ${d.id}`,
    d.about,
    d.about_ja ?? "",
    `https://whereabouts.reearth.land/attribution#${d.id}`,
    "",
    "Licenses / ライセンス",
    ...d.licenses.map((l) => `  ${l.name}${l.name_ja !== l.name ? ` (${l.name_ja})` : ""}${l.url ? ` — ${l.url}` : ""}`),
    "",
    "Credits / 出典",
    ...credits.map((c) => `  ${c}`),
    "",
    `Built ${d.built ?? "?"}; the catalog: https://whereabouts.reearth.land/v1/datasets`,
    "",
  ];
  return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n");
}

/** GET /attribution/<id>.txt; 404 for a dataset the catalog does not have. */
export async function attributionFile(request: Request, env: Env, id: string): Promise<Response> {
  const { datasets } = await catalogOf(env);
  const d = datasets.find((x) => x.id === id);
  if (!d) return new Response("not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(request.method === "HEAD" ? null : attributionText(d), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

/** The page, in `lang`; HEAD answered without the body. */
export async function attribution(request: Request, env: Env, lang: Lang): Promise<Response> {
  const { datasets } = await catalogOf(env);
  return new Response(request.method === "HEAD" ? null : attributionPage(lang, datasets), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Content-Language": lang,
    },
  });
}
