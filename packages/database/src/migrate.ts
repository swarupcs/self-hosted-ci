import { database } from "./index.js";
import { migrate, migrationStatus } from "./migrations.js";

// Schema changes use the dedicated migration role. DATABASE_URL is accepted only as a
// fallback for local development; production sets MIGRATION_DATABASE_URL.
const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (
  !process.env.MIGRATION_DATABASE_URL &&
  process.env.NODE_ENV === "production"
)
  throw new Error("MIGRATION_DATABASE_URL is required in production");
const db = database(url, { max: 1, applicationName: "self-hosted-ci-migrate" });
try {
  const applied = await migrate(db);
  const status = await migrationStatus(db);
  console.log(
    applied.length
      ? `Applied ${applied.length} migration(s): ${applied.join(", ")}`
      : "No pending migrations",
  );
  console.log(`Schema current at ${status.latest}; checksums verified`);
} finally {
  await db.pool.end();
}
