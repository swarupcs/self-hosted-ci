import pg, { type PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
export * from "./schema.js";
export { migrate, schemaVersion } from "./migrations.js";
export function database(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is required");
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 15000,
    application_name: "self-hosted-ci",
  });
  pool.on("error", () => {
    /* pg discards broken idle clients; the next checkout reconnects. */
  });
  return { pool, orm: drizzle(pool, { schema }) };
}
export type DB = ReturnType<typeof database>;
export async function transaction<T>(
  db: DB,
  fn: (client: PoolClient) => Promise<T>,
) {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
