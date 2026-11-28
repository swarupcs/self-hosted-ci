import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction, type DB } from "./index.js";

/**
 * Migration runner.
 *
 * Two ordered sources, recorded in one `schema_migrations` table:
 *  1. Frozen legacy SQL (`migrations/001.sql`–`003.sql`), versions 1–3. They created the
 *     original schema and are never edited; add no new files there.
 *  2. Drizzle Kit migrations (`drizzle/`, listed by `meta/_journal.json`), versions
 *     1000 + journal index. `0000_baseline` is a no-op marker whose snapshot describes the
 *     schema produced by the legacy files, so `pnpm db:generate` emits only later changes.
 *
 * Guarantees: one transaction-scoped advisory lock serializes concurrent migrators; all
 * pending migrations run in a single transaction (any failure rolls everything back);
 * applied migrations are checksum-verified and never re-run; unknown (newer) or
 * out-of-order versions stop the run.
 */
export const legacyVersions = [1, 2, 3] as const;
export const drizzleVersionOffset = 1000;
export const migrationLockKey = [192734, 1] as const;

export type Migration = {
  version: number;
  name: string;
  checksum: string;
  statements: string[];
};

const root = new URL("../", import.meta.url);
let cached: Promise<Migration[]> | undefined;

const checksum = (sql: string) =>
  createHash("sha256").update(sql).digest("hex");

async function load(): Promise<Migration[]> {
  const legacyDirectory = new URL("migrations/", root);
  const legacyFiles = (await readdir(legacyDirectory))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const expected = legacyVersions.map(
    (v) => `${String(v).padStart(3, "0")}.sql`,
  );
  if (legacyFiles.join() !== expected.join())
    throw new Error(
      "Legacy migrations are frozen at 001–003. Create new migrations with `pnpm db:generate`.",
    );
  const migrations: Migration[] = [];
  for (const file of legacyFiles) {
    const sql = await readFile(new URL(file, legacyDirectory), "utf8");
    // Legacy files run as one multi-statement query (they contain PL/pgSQL bodies).
    migrations.push({
      version: Number(file.slice(0, 3)),
      name: `legacy/${file}`,
      checksum: checksum(sql),
      statements: [sql],
    });
  }
  const journal = JSON.parse(
    await readFile(new URL("drizzle/meta/_journal.json", root), "utf8"),
  ) as { dialect: string; entries: { idx: number; tag: string }[] };
  if (journal.dialect !== "postgresql")
    throw new Error("Drizzle journal dialect must be postgresql");
  journal.entries.forEach((entry, position) => {
    if (entry.idx !== position)
      throw new Error(`Drizzle journal index gap at ${entry.tag}`);
  });
  if (journal.entries[0]?.tag !== "0000_baseline")
    throw new Error("Drizzle journal must start with 0000_baseline");
  for (const entry of journal.entries) {
    const sql = await readFile(
      new URL(`drizzle/${entry.tag}.sql`, root),
      "utf8",
    );
    migrations.push({
      version: drizzleVersionOffset + entry.idx,
      name: entry.tag,
      checksum: checksum(sql),
      statements: sql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean),
    });
  }
  return migrations;
}

/** All migrations shipped with this build, in application order. */
export function loadMigrations() {
  cached ??= load().catch((e) => {
    cached = undefined;
    throw e;
  });
  return cached;
}

const ledger = `CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now(),checksum text)`;

/**
 * Apply pending migrations on a client that is already inside a transaction and holds the
 * migration lock. Exposed for drift checks that build a scratch schema and roll back.
 */
export async function applyMigrations(c: PoolClient, migrations: Migration[]) {
  await c.query(ledger);
  await c.query(
    "ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text",
  );
  await c.query(
    "ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS name text",
  );
  const applied = new Map<number, string | null>(
    (
      await c.query<{ version: number; checksum: string | null }>(
        "SELECT version,checksum FROM schema_migrations ORDER BY version",
      )
    ).rows.map((r) => [r.version, r.checksum]),
  );
  const known = new Set(migrations.map((m) => m.version));
  const unknown = [...applied.keys()].filter((v) => !known.has(v));
  if (unknown.length)
    throw new Error(
      `Database requires a newer application (unknown migrations: ${unknown.join(", ")})`,
    );
  const highestApplied = Math.max(0, ...applied.keys());
  const ran: string[] = [];
  for (const m of migrations) {
    if (applied.has(m.version)) {
      const recorded = applied.get(m.version);
      if (recorded && recorded !== m.checksum)
        throw new Error(
          `Migration ${m.name} checksum mismatch: an applied migration was modified`,
        );
      // Rows written before checksums existed are filled in once, never overwritten.
      await c.query(
        "UPDATE schema_migrations SET checksum=coalesce(checksum,$2),name=coalesce(name,$3) WHERE version=$1",
        [m.version, m.checksum, m.name],
      );
      continue;
    }
    if (m.version < highestApplied)
      throw new Error(
        `Migration ${m.name} is older than already-applied migrations; resolve the out-of-order history before deploying`,
      );
    for (const statement of m.statements) await c.query(statement);
    await c.query(
      "INSERT INTO schema_migrations(version,checksum,name) VALUES($1,$2,$3)",
      [m.version, m.checksum, m.name],
    );
    ran.push(m.name);
  }
  return ran;
}

/** Apply every pending migration atomically. Safe to run concurrently from several hosts. */
export async function migrate(db: DB) {
  const migrations = await loadMigrations();
  return transaction(db, async (c) => {
    // Migrations may legitimately exceed the pool's default statement timeout.
    await c.query("SET LOCAL statement_timeout = '15min'");
    await c.query("SELECT pg_advisory_xact_lock($1,$2)", [...migrationLockKey]);
    return applyMigrations(c, migrations);
  });
}

export type MigrationStatus = {
  current: boolean;
  latest: string;
  pending: string[];
  unknown: number[];
};

/** Read-only comparison of the database ledger with this build's migrations. */
export async function migrationStatus(db: DB): Promise<MigrationStatus> {
  const migrations = await loadMigrations();
  const exists = await db.pool.query(
    "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
  );
  const applied = new Set<number>(
    exists.rows[0]?.present
      ? (
          await db.pool.query<{ version: number }>(
            "SELECT version FROM schema_migrations",
          )
        ).rows.map((r) => r.version)
      : [],
  );
  const known = new Set(migrations.map((m) => m.version));
  const pending = migrations
    .filter((m) => !applied.has(m.version))
    .map((m) => m.name);
  const unknown = [...applied].filter((v) => !known.has(v));
  return {
    current: pending.length === 0 && unknown.length === 0,
    latest: migrations.at(-1)!.name,
    pending,
    unknown,
  };
}
