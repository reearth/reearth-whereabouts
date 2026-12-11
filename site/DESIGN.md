# The landing page

`index.html`, `style.css`, `app.js`, `favicon.svg` and `reearth-nav.js`.
`scripts/build-site.py` writes them into `dist-site/`, which the Worker serves
as static assets (`wrangler.jsonc` "assets"): the page at `/` in English and
at `/ja/` in Japanese. `pnpm test`, `pnpm dev` and `pnpm deploy` build it
first. Locally:

```sh
python3 scripts/build-site.py && python3 -m http.server -d dist-site
```

Opened from localhost, the page asks production's API.

## What it is for

Someone who needs to search places or addresses leaves knowing they can use
Whereabouts three ways, all free: the API, the files read from a browser, or a
copy downloaded and searched offline. The format itself is Mokuji's to
explain; this page links there.

## Rules

- **The search is real.** The box asks `/v1/search` (and `/v1/jp-pois?near=`,
  below), a route asks `/v1/jp-route`, a click on the map among places asks
  `/v1/jp-reverse`, and the datasets and sources are read from
  `/v1/datasets`, so the page lists what is served. Nothing is a recording.
- **One click to try, under the box** (`EXAMPLES`, as on Mokuji's page): one
  query of each kind of answer, the page's language first; in routes,
  `ROUTE_EXAMPLES`, a drive and a walk.
- **Places or routes, by a switch over the box** (場所 / 経路), the one row
  routes add to the hero; no sentence explains them. In routes the box is
  two, 出発 and 到着, each suggesting places as the box finds them
  (`/v1/search`, those in Japan with a point), with 車 / 徒歩 and, for
  drives, 高速・有料道路をなるべく使わない (Avoid motorways and tolls;
  `avoid=motorways,motorroads,tolls`) on a row of their own under the
  switch, the checkbox's room kept for a walk, so that nothing moves
  between 車 and 徒歩. A route is asked once both ends
  are chosen, and again when an option changes. Both ends are dots on
  the map as soon as they are chosen, before the route is found. In routes a click on the
  map places the start, then the end, the field showing the point as
  lat, lon (as on Mokuji's page), and a click with both placed starts
  again; in places it shows its 町丁目. A line under the map says which.
- **A route is drawn along its roads** in the accent, its ends dots as a
  search's look, drawn with the line (a circle layer, not markers), each joined to the road the route starts or ends on by a
  dashed line, the map moved to show it; a road hovered says its name.
  Under the box: its time and distance (a walk's at 80 m a minute), the
  roads it takes (each once, the short and the nameless left out, two lines
  at most), and its directions folded, closed until opened, every step shown when open. No route is said
  plainly in that place, why (`NO_ROUTE`), and nowhere else.
- **What a route read is shown, small,** under its credit (`cost`: bytes
  and rounds of reads), for those who would read the files themselves.
- **A place says where it is:** in Japan its prefecture and municipality, from
  `/v1/jp-reverse` (富士山 in 富士宮市, not the hills of the name), elsewhere
  its continent, from the file it was found in; places' answers name no
  country.
- **What is found is on the map too:** a search's results with a point are
  dots (`showCandidates`), the map moved to show them all (or those near,
  below), a dot clicked
  being its result chosen and a result hovered or focused growing its dot;
  a point clicked shows its 町丁目 as a polygon, the
  map coming in until it is large enough to see (`SMALLEST_PX`).
- **A search looks where the map is, once the visitor has brought it there:**
  after they move it themselves to a city or closer (`NEAR_ZOOM`), its POIs
  are one request's, `/v1/jp-pois?near=` the map's centre: those in the area
  they brought it to first, then the rest of that answer, outside the area
  (branches just off it, and what near ranking keeps from far off), and `/v1/search` is asked for the other datasets
  only. スターバックス over Shibuya is Shibuya's; 富士山 is still the
  mountain, a place name. Shops of one name there are each shown. The map
  stays there, moving only for one out of sight, and the page flying
  elsewhere leaves the area. The page as it opens, its examples and the
  catalog's "try" answer as everywhere, from `/v1/search` alone.
- **A place found twice is shown once** (`once`): a name within 2 km of a
  result of that name, a POI kept over a place; a POI that is a natural
  feature is labelled 自然, not 施設.
- **Credits go with what is shown:** under the results, those of the
  datasets the results came from; under a route, its answer's
  `attribution` as it is, OpenStreetMap linked to its copyright page and
  ODbL to its terms, without a click (ODbL's Produced Work).
- **The three ways are the same size** and none is set apart.
- **One accent.** Green (`--pin`) marks what was found, the current link and
  what can be tried. Nothing else.
- **Both languages are in the page,** in `lang="en"` and `lang="ja"` pairs,
  and the address decides which is shown, as on Mokuji's site: `/` sends on
  to `/ja/` a browser that prefers Japanese, unless its visitor chose English
  (`whereabouts-lang` in localStorage); `/ja/` is always Japanese. What a crawler
  reads without running the page is replaced for `/ja/` by `build-site.py`.
  The catalog gives its text in both (`about_ja`, `updates_ja`, and the
  licenses' `name_ja`).
- **Licenses are shown by name, linked to their terms,** and what to credit
  is on `/attribution` (src/attribution.ts), which the table's note links to:
  no one is sent to the JSON for it.
- **Who runs it, and that nothing is guaranteed, is said once, small, in the
  footer** (`notice`): after reearth-papers' operating policy, and as
  README.md, docs/api.md and docs/openapi.json (`info.description`) say it;
  change the four together. On a
  phone it is two lines until 詳しく opens it, rather than taking the
  screen. The OpenAPI definition (`/openapi.json`) is in the docs, not here.
- **The headline is provisional.**
- **Light and dark, phone and desktop,** each checked by looking before a
  change is called done. No horizontal scroll at 390px.
- Hover and open transitions are 0.2–0.3 s.

## Shared with other code

`reearth-nav.js` is the Re:Earth sites' shared bar; identical copies are in
reearth-terrain, reearth-buildings and reearth-papers (`public/`). Change all
four together.

`app.js` names the datasets by their catalog ids (`TRY`, `KIND`) and reads the fields of `/v1/search`'s answers; if
`src/catalog.ts` or the answers change, change this too. It reads
`/v1/jp-route`'s fields too (`found`, `seconds`, `metres`, `geometry`,
`roads`, `instructions`, `reason`, `attribution`, `license`, `cost`;
src/route.ts, docs/api.md). Each dataset row's copy button gives the
`download.sh` line for its id, the routing files' too, so an id the catalog
lists must be one `download.sh` takes (its `known`).
Near the map it names `/v1/search`'s datasets itself, and tells a postal
code as `src/index.ts` does (`SEARCH_DEFAULT`, `digits`); change them
together.

The link preview (`og-en.png`, `og-ja.png`) and the repository's social
preview are rendered from `brand/og.html` by `brand/render.sh`; the GitHub one
is uploaded by hand in the repository's settings. The card copies this page's
colours and type and shows `EXAMPLES` with their answers, so a change to
either is a change to it too.
