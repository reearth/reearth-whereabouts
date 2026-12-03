// The routing fixtures (test/fixtures/route) put in the local bucket as
// scripts/publish.py uploads routing files: each kind's files under a dated
// folder, and routing/<kind>-latest.json, here fixtures/route/<kind>-latest.json
// (vitest.config.ts ROUTE_DRIVE_MANIFEST, ROUTE_WALK_MANIFEST), naming them
// with their paths under that folder (pipeline/routing.py assemble).

import { env as workerEnv } from "cloudflare:workers";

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

export const LABEL = "2026-12-03";
const ATTRIBUTION = "© OpenStreetMap contributors (the manifest's)";

/** A file's sha256, as pipeline/routing.py lists it. */
async function sha256(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A kind's files uploaded, and its manifest naming them at `manifestKey`
 * (under `version` after their hashes, if given); returns the manifest. */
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
  manifestKey = `fixtures/route/${kind}-latest.json`,
  version = "",
): Promise<Record<string, unknown>> {
  const listed = await Promise.all(
    Object.entries(files).map(async ([name, bytes]) => {
      const path = `${LABEL}/${kind}/${name}`;
      await env.reearth_places.put(`fixtures/route/${path}`, bytes);
      // A version after the hash lists the same bytes under chunk keys no
      // earlier read has cached (src/read.ts).
      return { path, length: bytes.byteLength, sha256: `${await sha256(bytes)}${version && `-${version}`}` };
    }),
  );
  const manifest = { routing: kind, license: "ODbL-1.0", attribution: ATTRIBUTION, files: listed, build_inputs: { label: LABEL } };
  await env.reearth_places.put(manifestKey, JSON.stringify(manifest));
  return manifest;
}
