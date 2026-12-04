// GET or HEAD /<host>/<path>?<query> fetches https://<host>/<path>?<query>
// from Tokyo (wrangler.jsonc) and answers the source's status, body and the
// headers the fetch scripts read (PASSED). Only the hosts below, redirects
// included, and only with the bearer token, so that it is no open proxy.

interface Env {
  RELAY_TOKEN?: string;
}

const HOSTS = new Set([
  "data.address-br.digital.go.jp", // the Address Base Registry (sources/jp-abr)
  "www.digital.go.jp", // its terms
  "www.e-stat.go.jp", // the census's boundaries and terms (sources/jp-estat-boundaries)
]);

const PASSED = ["content-type", "content-length", "last-modified", "etag", "content-disposition", "server", "x-cache", "via", "x-amz-cf-pop"];
const REDIRECTS = 5;

async function same(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

const text = (body: string, status: number) => new Response(`${body}\n`, { status });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return text("GET or HEAD", 405);
    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!env.RELAY_TOKEN || !token || !(await same(token, env.RELAY_TOKEN))) return text("unauthorized", 401);
    const url = new URL(request.url);
    const [, host, ...rest] = url.pathname.split("/");
    if (!host || !HOSTS.has(host)) return text(`not a relayed host: ${host}`, 404);
    let target = new URL(`https://${host}/${rest.join("/")}${url.search}`);
    let upstream: Response;
    try {
      // Redirects by hand, so that each hop is to a relayed host (e-Stat's
      // downloads redirect).
      for (let hops = 0; ; hops++) {
        upstream = await fetch(target, {
          method: request.method,
          redirect: "manual",
          headers: { "User-Agent": request.headers.get("user-agent") ?? "reearth-whereabouts relay" },
        });
        const location = upstream.headers.get("location");
        if (upstream.status < 300 || upstream.status >= 400 || !location) break;
        if (hops === REDIRECTS) return text(`more than ${REDIRECTS} redirects from ${url.pathname}`, 502);
        target = new URL(location, target);
        if (target.protocol !== "https:" || !HOSTS.has(target.hostname)) return text(`redirected to a host not relayed: ${target.hostname}`, 502);
      }
    } catch (e) {
      return text(`fetching ${target}: ${e instanceof Error ? e.message : String(e)}`, 502);
    }
    const headers = new Headers();
    for (const h of PASSED) {
      const v = upstream.headers.get(h);
      if (v !== null) headers.set(h, v);
    }
    // The runtime unpacks a compressed body, whose content-length is the
    // packed size: the body goes out unpacked and framed by the runtime.
    if (upstream.headers.has("content-encoding") && request.method === "GET") headers.delete("content-length");
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
