// The route Worker: GET /v1/jp-route, in isolates of its own (route/wrangler.jsonc).
//
// The Worker (index.ts) forwards /v1/jp-route here through its ROUTE service
// binding. A search holds tens of MB while it runs (docs/api.md, "What a
// route costs"), and an isolate that goes over its 128 MB is killed with
// every request in it: here, that is only route requests, never the
// completions and lookups the Worker answers. An isolate runs one drive,
// one long walk or up to three walks at once (admit.ts).
//
// It reads the routing files as the Worker reads every file, with the same
// code: the chunk cache of read.ts and the manifests of dataset.ts. The
// cache is its own; whether it keeps chunks at all in a Worker reached only
// through a binding is to be checked after deploy (docs/operations.md).

import { admit } from "./admit.ts";
import { DatasetError, messageOf } from "./dataset.ts";
import { json } from "./http.ts";
import { als, newStats } from "./read.ts";
import { findRoute } from "./route.ts";
import type { RouteEnv } from "./route.ts";

export default {
  async fetch(request, env, ctx) {
    // A search keeps what it reads as cells, and the bytes they were read
    // from are not kept for it (read.ts readRange).
    return als.run({ stats: newStats(), ctx, ranges: null }, async () => {
      try {
        const url = new URL(request.url);
        if (url.pathname !== "/v1/jp-route") return json({ error: "not found" }, 404);
        return await findRoute(url, env, json, admit);
      } catch (e) {
        if (e instanceof DatasetError) return json({ error: e.message }, e.status);
        console.error(e);
        return json({ error: messageOf(e) }, 500);
      }
    });
  },
} satisfies ExportedHandler<RouteEnv>;
