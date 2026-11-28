import { database } from "./index.js";
import { migrate } from "./migrations.js";
const db = database(
  process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
);
try {
  await migrate(db);
  console.log("Migrations applied and checksums verified");
} finally {
  await db.pool.end();
}
