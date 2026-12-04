// Serves the trip prototype on localhost (127.0.0.1), with range requests for
// the walking cells and the rail graph.
//
//   node proto/trip-route/serve.ts work/walk-route/walk.mokuji work/rail-route/rail.mokuji [--port=8791]

import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const [walkFile, railFile] = args.filter((a) => !a.startsWith("--"));
if (!walkFile || !railFile) {
  console.error("usage: node proto/trip-route/serve.ts <walk.mokuji> <rail.mokuji> [--port=8791]");
  process.exit(2);
}
const port = Number(args.find((a) => a.startsWith("--port="))?.split("=")[1] ?? 8791);
const mokujiDist = dirname(fileURLToPath(import.meta.resolve("mokuji")));

// Every path served, and nothing else.
const FILES: Record<string, string> = {
  "/": join(here, "index.html"),
  "/index.html": join(here, "index.html"),
  "/page.js": join(here, "page.js"),
  "/trip.js": join(here, "trip.js"),
  "/walk-route/route.js": join(here, "../walk-route/route.js"),
  "/rail-route/route.js": join(here, "../rail-route/route.js"),
  "/walk.mokuji": walkFile,
  "/rail.mokuji": railFile,
};
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.startsWith("/mokuji/") ? join(mokujiDist, normalize(url.pathname.slice("/mokuji/".length))) : FILES[url.pathname];
  let size: number;
  try {
    if (!path) throw new Error("not served");
    const st = statSync(path);
    if (!st.isFile()) throw new Error("not a file");
    size = st.size;
  } catch {
    res.writeHead(404).end();
    return;
  }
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
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}/`));
