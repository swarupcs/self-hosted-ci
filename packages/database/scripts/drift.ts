// Live drift detection for a deployed database. Builds the expected schema from this
// build's migrations inside a scratch schema, compares it with the target schema, then
// ROLLS BACK: nothing is persisted and application data is only read from pg_catalog.
// Requires CREATE on the database (use the migration role):
//   MIGRATION_DATABASE_URL=... pnpm db:drift [schema]
import { randomUUID } from "node:crypto";
import { database } from "../src/index.js";
import { applyMigrations, loadMigrations } from "../src/migrations.js";
import { compareCatalogs, readCatalog } from "../src/catalog.js";

const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
const db = database(url, { applicationName: "self-hosted-ci-drift" });
const scratch = "drift_" + randomUUID().replaceAll("-", "");
const c = await db.pool.connect();
let failed = false;
try {
  const target =
    process.argv.slice(2).find((a) => a !== "--") ??
    (await c.query("SELECT current_schema() AS s")).rows[0].s;
  if (!/^[a-z_][a-z0-9_]*$/.test(target))
    throw new Error("Invalid schema name");
  await c.query("BEGIN");
  await c.query("SET LOCAL statement_timeout = '5min'");
  await c.query(`CREATE SCHEMA ${scratch}`);
  await c.query(`SET LOCAL search_path TO ${scratch}`);
  await applyMigrations(c, await loadMigrations());
  const expected = await readCatalog(c, scratch);
  const actual = await readCatalog(c, target);
  const differences = compareCatalogs(expected, actual);
  if (differences.length) {
    failed = true;
    console.error(`Schema "${target}" differs from this build's migrations:`);
    for (const d of differences) {
      for (const m of d.missing)
        console.error(`  missing    ${d.section}: ${m}`);
      for (const u of d.unexpected)
        console.error(`  unexpected ${d.section}: ${u}`);
    }
  } else console.log(`Schema "${target}" matches this build's migrations.`);
} finally {
  await c.query("ROLLBACK").catch(() => undefined);
  c.release();
  await db.pool.end();
}
process.exit(failed ? 1 : 0);
