import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const fixtures = new URL("./test/fixtures/", import.meta.url).pathname;

export default defineConfig({
  // work/ holds the mokuji source the pipeline builds, with tests of its own.
  test: { include: ["test/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // The pool's workerd (1.20260815) is older than wrangler.jsonc's date,
        // and refuses to start with it. Nothing used here is newer than this.
        compatibilityDate: "2026-08-15",
        // Tests put the fixtures into the local bucket from these.
        dataBlobBindings: {
          FIXTURE_MANIFEST: `${fixtures}manifest.json`,
          FIXTURE_EAST: `${fixtures}east.mokuji`,
          FIXTURE_WEST: `${fixtures}west.mokuji`,
          FIXTURE_IATA: `${fixtures}iata.mokuji`,
          FIXTURE_PLANET: `${fixtures}planet.mokuji`,
          FIXTURE_COUNTRY_JP: `${fixtures}countries/JP.mokuji`,
          FIXTURE_NEAR: `${fixtures}near.mokuji`,
          FIXTURE_POIS_MANIFEST: `${fixtures}pois/manifest.json`,
          FIXTURE_POIS_JP: `${fixtures}pois/JP.mokuji`,
          FIXTURE_POIS_JP_NEAR: `${fixtures}pois/JP.near.mokuji`,
          FIXTURE_JP_POSTAL_MANIFEST: `${fixtures}jp/postal.manifest.json`,
          FIXTURE_JP_POSTAL: `${fixtures}jp/postal.mokuji`,
          FIXTURE_JP_ADDRESS_MANIFEST: `${fixtures}jp/address.manifest.json`,
          FIXTURE_JP_ADDRESS: `${fixtures}jp/address.mokuji`,
          FIXTURE_JP_ADDRESS_FUZZY: `${fixtures}jp/fuzzy.mokuji`,
          FIXTURE_JP_REVERSE_MANIFEST: `${fixtures}jp/reverse.manifest.json`,
          FIXTURE_JP_REVERSE: `${fixtures}jp/reverse.mokuji`,
          FIXTURE_JP_MUNICIPALITY: `${fixtures}jp/municipality.mokuji`,
          // east.mokuji as the mokuji CLI wrote it before 0.1.0 (MOKUJIv0),
          // as files in production were until they are rebuilt.
          FIXTURE_LEGACY_EAST: `${fixtures}legacy/east.mokuji`,
          // The routing files (route/build.sh), read by test/route.test.ts,
          // and through the Worker by test/route-api.test.ts.
          FIXTURE_DRIVE: `${fixtures}route/drive.mokuji`,
          FIXTURE_DRIVE_LINES: `${fixtures}route/drive-lines.mokuji`,
          FIXTURE_DRIVE_CH: `${fixtures}route/drive-ch.mokuji`,
          FIXTURE_DRIVE_CH_LOCAL: `${fixtures}route/drive-ch-local.mokuji`,
          FIXTURE_DRIVE_CH2: `${fixtures}route/drive-ch2.mokuji`,
          FIXTURE_DRIVE_CH2_LOCAL: `${fixtures}route/drive-ch2-local.mokuji`,
          FIXTURE_WALK: `${fixtures}route/walk.mokuji`,
          FIXTURE_WALK_LINES: `${fixtures}route/walk-lines.mokuji`,
          FIXTURE_OTHER_DRIVE: `${fixtures}route/other/drive.mokuji`,
          FIXTURE_OTHER_DRIVE_LINES: `${fixtures}route/other/drive-lines.mokuji`,
          FIXTURE_OTHER_WALK_LINES: `${fixtures}route/other/walk-lines.mokuji`,
        },
        // The route Worker is not run here: the tests run it in their own
        // isolate as the ROUTE binding (test/route-files.ts routeService).
        // This stands in for wrangler.jsonc's binding, which names a Worker
        // the tests do not start.
        serviceBindings: {
          ROUTE: () => new Response(JSON.stringify({ error: "the route Worker does not run in the tests" }), { status: 503 }),
        },
        bindings: {
          PLACES_MANIFEST: "fixtures/manifest.json",
          JP_POIS_MANIFEST: "fixtures/pois/manifest.json",
          JP_POSTAL_MANIFEST: "fixtures/jp/postal.manifest.json",
          JP_ADDRESS_MANIFEST: "fixtures/jp/address.manifest.json",
          JP_REVERSE_MANIFEST: "fixtures/jp/reverse.manifest.json",
          // The routing manifests test/route-files.ts writes over route/'s files.
          ROUTE_DRIVE_MANIFEST: "fixtures/route/jp-drive-latest.json",
          ROUTE_WALK_MANIFEST: "fixtures/route/jp-walk-latest.json",
          WARM_SECRET: "test-secret",
        },
      },
    }),
  ],
});
