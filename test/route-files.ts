// The routing fixtures (test/fixtures/route) put in the local bucket as
// scripts/publish.py uploads routing files: each kind's files under a dated
// folder, and routing/jp-<kind>-latest.json, here fixtures/route/jp-<kind>-latest.json
// (vitest.config.ts ROUTE_DRIVE_MANIFEST, ROUTE_WALK_MANIFEST), naming them
// with their paths under that folder (pipeline/routing.py assemble).

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import routeWorker from "../src/route-worker.ts";
import type { RouteEnv } from "../src/route.ts";

/** The bindings vitest.config.ts adds: the routing fixtures' bytes. */
export interface RouteFixtures {
  FIXTURE_DRIVE: ArrayBuffer;
  FIXTURE_DRIVE_LINES: ArrayBuffer;
  FIXTURE_DRIVE_CH: ArrayBuffer;
  FIXTURE_DRIVE_CH_LOCAL: ArrayBuffer;
  FIXTURE_DRIVE_CH2: ArrayBuffer;
  FIXTURE_DRIVE_CH2_LOCAL: ArrayBuffer;
  FIXTURE_WALK: ArrayBuffer;
  FIXTURE_WALK_LINES: ArrayBuffer;
  FIXTURE_OTHER_DRIVE_LINES: ArrayBuffer;
}
const env = workerEnv as unknown as Env & RouteFixtures;

// The route Worker's requests, whose cache writes the tests wait for.
const pending: ExecutionContext[] = [];

/** The ROUTE service binding, as the tests give it to the Worker: the route
 * Worker (src/route-worker.ts) run in the tests' isolate with `routeEnv`, by
 * default the bindings route/wrangler.jsonc gives it (vitest.config.ts has
 * the manifests'). Being the same isolate, it shares the Worker's module
 * state and cache, which in production it does not. */
export function routeService(routeEnv: RouteEnv = routeBindings(env as unknown as RouteEnv)): Fetcher {
  const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const ctx = createExecutionContext();
    pending.push(ctx);
    return routeWorker.fetch(new Request(input, init) as Request<unknown, IncomingRequestCfProperties>, routeEnv, ctx);
  };
  return { fetch } as unknown as Fetcher;
}

/** Of `e`, the bindings the route Worker has. */
export function routeBindings(e: RouteEnv): RouteEnv {
  return { reearth_places: e.reearth_places, ROUTE_DRIVE_MANIFEST: e.ROUTE_DRIVE_MANIFEST, ROUTE_WALK_MANIFEST: e.ROUTE_WALK_MANIFEST };
}

/** Waits for the cache writes of the route Worker's requests. */
export async function settleRoutes(): Promise<void> {
  while (pending.length) await waitOnExecutionContext(pending.shift()!);
}

export const LABEL = "2026-12-03";
const ATTRIBUTION = "© OpenStreetMap contributors (the manifest's)";

/** A file's sha256, as pipeline/routing.py lists it. */
async function sha256(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A kind's files uploaded, and its manifest naming them at `manifestKey`
 * (under `version` after their hashes, if given); returns the manifest.
 * `name` is the kind as uploaded, its folder and the manifest's `routing`:
 * jp-drive or jp-walk, or before the jp- rename drive or walk. */
export async function uploadRouting(
  kind: "drive" | "walk",
  files: Record<string, ArrayBuffer> = kind === "drive"
    ? {
        "drive.mokuji": env.FIXTURE_DRIVE,
        "drive-lines.mokuji": env.FIXTURE_DRIVE_LINES,
        "drive-ch.mokuji": env.FIXTURE_DRIVE_CH,
        "drive-ch-local.mokuji": env.FIXTURE_DRIVE_CH_LOCAL,
        "drive-ch2.mokuji": env.FIXTURE_DRIVE_CH2,
        "drive-ch2-local.mokuji": env.FIXTURE_DRIVE_CH2_LOCAL,
      }
    : { "walk.mokuji": env.FIXTURE_WALK, "walk-lines.mokuji": env.FIXTURE_WALK_LINES },
  manifestKey = `fixtures/route/jp-${kind}-latest.json`,
  version = "",
  name: string = `jp-${kind}`,
): Promise<Record<string, unknown>> {
  const listed = await Promise.all(
    Object.entries(files).map(async ([file, bytes]) => {
      const path = `${LABEL}/${name}/${file}`;
      await env.reearth_places.put(`fixtures/route/${path}`, bytes);
      // A version after the hash lists the same bytes under chunk keys no
      // earlier read has cached (src/read.ts).
      return { path, length: bytes.byteLength, sha256: `${await sha256(bytes)}${version && `-${version}`}` };
    }),
  );
  const manifest = { routing: name, license: "ODbL-1.0", attribution: ATTRIBUTION, files: listed, build_inputs: { label: LABEL } };
  await env.reearth_places.put(manifestKey, JSON.stringify(manifest));
  return manifest;
}
