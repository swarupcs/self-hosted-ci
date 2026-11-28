import { database, migrate, migrationStatus } from "@self-hosted-ci/database";
import type { Environment } from "./config.js";

interface Log {
  info: (obj: object, msg: string) => void;
}
/**
 * Applies pending migrations when AUTO_MIGRATE is on. Runs before the API serves requests, in
 * one transaction under the migration advisory lock, so concurrent containers cannot apply the
 * same migration twice and a failure leaves the schema unchanged. Throws on failure so the new
 * version never starts on a schema it does not match.
 */
export async function autoMigrate(
  env: Pick<
    Environment,
    "AUTO_MIGRATE" | "MIGRATION_DATABASE_URL" | "DATABASE_URL"
  >,
  log: Log,
) {
  if (!env.AUTO_MIGRATE) return null;
  const role = env.MIGRATION_DATABASE_URL ? "migration" : "application";
  const db = database(env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL, {
    max: 1,
    applicationName: "self-hosted-ci-auto-migrate",
  });
  try {
    const applied = await migrate(db);
    const status = await migrationStatus(db);
    log.info(
      { applied, schema: status.latest, role },
      applied.length
        ? `Applied ${applied.length} migration(s) before startup`
        : "No pending migrations",
    );
    return applied;
  } finally {
    await db.pool.end();
    // Child processes such as pg_dump inherit the environment; the schema-owning
    // credential is not needed after startup.
    delete process.env.MIGRATION_DATABASE_URL;
  }
}
