// Serves the driving prototype on localhost (127.0.0.1), with range requests for the cells
// file (Python's http.server ignores Range). `--delay=<ms>` holds every
// response of the graph file that long, to see a page reading it over a slow
// network.
//
//   node proto/drive-route/serve.ts work/drive-route/drive.mokuji [--port=8790] [--delay=0]

import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const graph = args.find((a) => !a.startsWith("--"));
if (!graph) {
  console.error("usage: node proto/drive-route/serve.ts <drive.mokuji> [--port=8790] [--delay=0]");
  process.exit(2);
}
const opt = (name: string, fallback: number) => Number(args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const port = opt("port", 8790);
const delay = opt("delay", 0);
const mokujiDist = join(dirname(fileURLToPath(import.meta.resolve("mokuji"))));

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  let path: string;
  if (url.pathname === "/drive.mokuji") path = graph;
  // The line file beside it, read once a drive is found.
  else if (url.pathname === "/drive-lines.mokuji") path = graph.replace(/(\.mokuji)?$/, "-lines.mokuji");
  else if (url.pathname.startsWith("/mokuji/")) path = join(mokujiDist, normalize(url.pathname.slice("/mokuji/".length)));
  else if (url.pathname === "/" || url.pathname === "/index.html") path = join(here, "index.html");
  else if (url.pathname === "/route.js" || url.pathname === "/page.js") path = join(here, url.pathname.slice(1));
  else {
    res.writeHead(404).end();
    return;
  }
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error("not a file");
    size = st.size;
  } catch {
    res.writeHead(404).end();
    return;
  }
  const send = () => {
    const headers: Record<string, string> = { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-store" };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1);
      if (start > end) {
        res.writeHead(416, { "content-range": `bytes */${size}` }).end();
        return;
      }
      res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) });
      createReadStream(path, { start, end }).on("error", () => res.destroy()).pipe(res);
    } else if (req.method === "HEAD") {
      res.writeHead(200, { ...headers, "content-length": String(size) }).end();
    } else {
      let body: Buffer;
      try {
        body = readFileSync(path);
      } catch {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { ...headers, "content-length": String(body.length) }).end(body);
    }
  };
  if (delay && (url.pathname === "/drive.mokuji" || url.pathname === "/drive-lines.mokuji")) setTimeout(send, delay);
  else send();
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}/  (graph ${graph}${delay ? `, ${delay} ms a response` : ""})`));
