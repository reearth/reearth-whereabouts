// GET /: the site's front page. The trial page that was here is gone, and
// the landing page that replaces it is being designed (DESIGN.md); until
// then this names what is served and where to start.

const HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Re:Earth Places</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
  body { max-width: 40rem; margin: 4rem auto; padding: 0 1rem; }
  a { color: inherit; }
</style>
</head>
<body>
<h1>Re:Earth Places</h1>
<p>オープンデータで作った検索データと、その無料の API です。ファイルをダウンロードすれば、オフラインでも検索できます。</p>
<ul>
  <li><a href="/v1/datasets">データセットの一覧（/v1/datasets）</a></li>
  <li><a href="https://reearth.github.io/mokuji/ja/">ファイル形式：Mokuji</a></li>
</ul>
</body>
</html>
`;

export function home(request) {
  return new Response(request.method === "HEAD" ? null : HTML, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}
