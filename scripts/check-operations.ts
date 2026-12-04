#!/usr/bin/env node
// Lists every operation the Worker answers, read from its code: the paths
// route() tests, the /v1/<id> of each collection in DATASETS, and each query
// parameter a handler reads. Fails when the list differs from
// test/operations.snapshot.tsv, or when a row there has no class, so that a
// new route or parameter is classified before it merges. test/api.test.ts
// asks each public route anonymously, and checks that docs/openapi.json (the
// OpenAPI definition served at /openapi.json) lists every public route and
// parameter here, so a new one is described there too.
//
// It reads text, not syntax, and sees only these shapes: url.pathname ===
// "..." and url.pathname.startsWith("...") in route(), /regex/.exec(url.pathname)
// in route(), and params or searchParams .get/.getAll/.has(...). It does not
// see url.pathname.endsWith, ==, a destructured pathname, a switch on the
// pathname, or parameters read through another name, so a route or parameter
// written one of those ways needs a pattern here before it is listed.
//
// Usage: node scripts/check-operations.ts [--update]
//   --update  rewrites the snapshot: classes are kept, new rows are
//             `unclassified` until one is given, rows gone from the code go.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(root, "test/operations.snapshot.tsv");
const CLASSES = ["public", "m2m"];
const HEADER = "operation\tclass\tprobe";

const read = (path: string) => readFileSync(join(root, path), "utf8");

function operations(): string[] {
  const rows: string[] = [];
  const index = read("src/index.ts");
  const route = /^async function route\([\s\S]*?^}/m.exec(index)?.[0];
  if (!route) throw new Error("src/index.ts has no route()");
  for (const m of route.matchAll(/url\.pathname(?: === |\.startsWith\()"([^"]+)"/g)) rows.push(`route ${m[1]}`);
  for (const m of route.matchAll(/(\/\^[^\n]*?\$\/)\.exec\(url\.pathname\)/g)) rows.push(`route ${m[1]}`);
  for (const m of read("src/catalog.ts").matchAll(/id: "([a-z0-9-]+)", kind: "([a-z]+)"/g)) rows.push(`route /v1/${m[1]}`);

  for (const file of readdirSync(join(root, "src")).filter((f) => f.endsWith(".ts")).sort()) {
    let fn = "(module)";
    for (const line of read(`src/${file}`).split("\n")) {
      fn = /^(?:export )?(?:async )?function (\w+)/.exec(line)?.[1] ?? fn;
      for (const m of line.matchAll(/(?:params|searchParams)\.(?:get|getAll|has)\(([^)]*)\)/g)) {
        rows.push(`param ${fn} ${/^"([^"]+)"$/.exec(m[1])?.[1] ?? `(${m[1]})`}`);
      }
    }
  }
  return [...new Set(rows)];
}

const snapshot = new Map<string, { cls: string; probe: string }>(
  readFileSync(SNAPSHOT, "utf8").split("\n").slice(1).filter(Boolean).map((line) => {
    const [operation, cls, probe] = line.split("\t");
    return [operation, { cls, probe }];
  }),
);
const found = operations();

if (process.argv.includes("--update")) {
  const lines = found.map((op) => {
    const { cls, probe } = snapshot.get(op) ?? { cls: "unclassified", probe: "-" };
    return `${op}\t${cls}\t${probe}`;
  });
  writeFileSync(SNAPSHOT, [HEADER, ...lines, ""].join("\n"));
  console.log(`wrote ${found.length} rows to test/operations.snapshot.tsv`);
} else {
  const problems = [
    ...found.filter((op) => !snapshot.has(op)).map((op) => `new: ${op}`),
    ...[...snapshot.keys()].filter((op) => !found.includes(op)).map((op) => `gone: ${op}`),
    ...[...snapshot].filter(([, { cls }]) => !CLASSES.includes(cls)).map(([op, { cls }]) => `no class (${cls}): ${op}`),
    ...[...snapshot].filter(([op, { cls, probe }]) => op.startsWith("route ") && cls === "public" && probe === "-").map(([op]) => `public with no probe: ${op}`),
  ];
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`\nRun node scripts/check-operations.ts --update, then give each row a class (${CLASSES.join(" or ")}) and each public route a probe.`);
    process.exit(1);
  }
  console.log(`${found.length} operations, all classified`);
}
