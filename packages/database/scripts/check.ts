// Offline schema verification (no database connection):
//  1. Migration sources load: legacy files frozen at 001–003, contiguous Drizzle journal.
//  2. Migrations are schema-relative (no "public". qualifiers).
//  3. The Drizzle model equals the latest Drizzle Kit snapshot, i.e. every schema change has
//     a generated migration. Fails with the SQL that `pnpm db:generate` would produce.
import { readFile } from "node:fs/promises";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import * as schema from "../src/schema/index.js";
import { loadMigrations } from "../src/migrations.js";

const migrations = await loadMigrations();
const qualified = migrations.filter((m) =>
  m.statements.some((s) => s.includes(`"public".`)),
);
if (qualified.length) {
  console.error(
    `Migrations must be schema-relative; run \`pnpm --filter @self-hosted-ci/database exec tsx scripts/unqualify.ts\`: ${qualified.map((m) => m.name).join(", ")}`,
  );
  process.exit(1);
}
const journal = JSON.parse(
  await readFile(
    new URL("../drizzle/meta/_journal.json", import.meta.url),
    "utf8",
  ),
) as { entries: { idx: number; tag: string }[] };
const last = journal.entries.at(-1)!;
const snapshot = JSON.parse(
  await readFile(
    new URL(
      `../drizzle/meta/${String(last.idx).padStart(4, "0")}_snapshot.json`,
      import.meta.url,
    ),
    "utf8",
  ),
);
const current = generateDrizzleJson(
  schema as Record<string, unknown>,
  snapshot.id,
);
const pending = await generateMigration(snapshot, current);
if (pending.length) {
  console.error(
    "Schema drift: the Drizzle model has changes without a migration. Run `pnpm db:generate --name <change>` and review the SQL:\n",
  );
  console.error(pending.join("\n"));
  process.exit(1);
}
console.log(
  `Schema model matches snapshot ${last.tag}; ${migrations.length} migrations verified (${migrations.map((m) => m.name).join(", ")})`,
);
