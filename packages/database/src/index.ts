import pg, { type PoolClient } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";

export * from "./schema/index.js";
export {
  migrate,
  migrationStatus,
  loadMigrations,
  applyMigrations,
  legacyVersions,
  drizzleVersionOffset,
  migrationLockKey,
  type Migration,
  type MigrationStatus,
} from "./migrations.js";
export {
  readCatalog,
  compareCatalogs,
  type Catalog,
  type CatalogDifference,
} from "./catalog.js";
export { storedColumns } from "./columns.js";
export { schema };

export type Orm = NodePgDatabase<typeof schema>;

export type DatabaseOptions = {
  /** Pool size per API replica. */
  max?: number;
  /** Server-side statement timeout in milliseconds. */
  statementTimeoutMs?: number;
  applicationName?: string;
};

/**
 * One node-postgres pool plus a Drizzle instance over it. TLS is configured through the
 * connection string (`sslmode=verify-full&sslrootcert=/path/ca.pem`). Only a URL for a
 * self-hosted PostgreSQL server is required; no managed provider is assumed.
 */
export function database(
  url = process.env.DATABASE_URL,
  options: DatabaseOptions = {},
) {
  if (!url) throw new Error("DATABASE_URL is required");
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max ?? 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: options.statementTimeoutMs ?? 15000,
    application_name: options.applicationName ?? "self-hosted-ci",
  });
  pool.on("error", () => {
    /* pg discards broken idle clients; the next checkout reconnects. */
  });
  return { pool, orm: drizzle(pool, { schema }) as Orm };
}
export type DB = ReturnType<typeof database>;

/** Drizzle bound to a checked-out client, so ORM and raw SQL share one transaction. */
export function ormFor(client: PoolClient): Orm {
  return drizzle(client, { schema });
}

/**
 * Run `fn` in a transaction on one pooled connection. `client` is for parameterized SQL that
 * needs PostgreSQL-specific semantics (advisory locks, `FOR UPDATE SKIP LOCKED`, fencing);
 * `tx` is Drizzle on the same connection for standard reads and writes. A connection whose
 * rollback fails is destroyed rather than returned to the pool.
 */
export async function transaction<T>(
  db: DB,
  fn: (client: PoolClient, tx: Orm) => Promise<T>,
) {
  const c = await db.pool.connect();
  let broken: Error | undefined;
  try {
    await c.query("BEGIN");
    const result = await fn(c, ormFor(c));
    await c.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await c.query("ROLLBACK");
    } catch (rollback) {
      broken = rollback as Error;
    }
    throw e;
  } finally {
    c.release(broken);
  }
}

/** Graceful shutdown: waits for checked-out clients, then closes idle connections. */
export async function closeDatabase(db: DB) {
  await db.pool.end();
}
