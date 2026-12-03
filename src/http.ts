// The headers every answer of the API has, and its JSON answers: shared by
// the Worker (index.ts) and the route Worker (route-worker.ts).

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Server-Timing, ETag",
  "Access-Control-Max-Age": "86400",
};

export function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

/** A JSON answer with the headers every answer of the API has; the handlers
 * in other files are given it. */
export type Json = typeof json;
