import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { is } from "drizzle-orm";
import { PgTable as PgTableClass } from "drizzle-orm/pg-core";
import {
  generateDrizzleJson,
  generateMigration,
} from "../../packages/database/node_modules/drizzle-kit/api.js";
import * as schema from "../../packages/database/src/schema/index.js";
import {
  database,
  transaction,
  type DB,
} from "../../packages/database/src/index.js";
import {
  migrate,
  migrationStatus,
  loadMigrations,
} from "../../packages/database/src/migrations.js";
import {
  compareCatalogs,
  readCatalog,
} from "../../packages/database/src/catalog.js";

// Disposable PostgreSQL only (TEST_DATABASE_URL); every test uses throwaway schemas.
const url = process.env.TEST_DATABASE_URL;
const scoped = (name: string) => {
  const u = new URL(url ?? "postgresql://localhost/unused");
  u.searchParams.set("options", `-csearch_path=${name}`);
  return u.toString();
};
const tables = Object.values(schema).filter((v): v is PgTable =>
  is(v, PgTableClass),
);

describe.skipIf(!url)("Drizzle schema, migrations and drift detection", () => {
  const admin = url ? database(url) : undefined;
  const created: string[] = [];
  const dbs: DB[] = [];
  async function fresh(prefix: string) {
    const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
    await admin!.pool.query(`CREATE SCHEMA ${name}`);
    created.push(name);
    const db = database(scoped(name));
    dbs.push(db);
    return { name, db };
  }
  afterAll(async () => {
    for (const db of dbs) await db.pool.end();
    for (const name of created)
      await admin!.pool.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    await admin!.pool.end();
  });

  let migrated: { name: string; db: DB };
  beforeAll(async () => {
    migrated = await fresh("schema_migrated");
    await migrate(migrated.db);
  }, 60000);

  it("models every application table created by the migrations", async () => {
    const catalog = await readCatalog(migrated.db.pool, migrated.name);
    const modelled = tables.map((t) => getTableConfig(t).name).sort();
    expect(modelled).toEqual(catalog.tables);
    expect(modelled.length).toBe(40);
  });

  it("matches the migrated database column, constraint and index for index", async () => {
    // Build the same schema purely from the Drizzle model and compare catalogs.
    const model = await fresh("schema_model");
    const statements = await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson(schema as Record<string, unknown>),
    );
    await transaction(model.db, async (c) => {
      for (const s of statements) await c.query(s.replaceAll(`"public".`, ""));
    });
    const differences = compareCatalogs(
      await readCatalog(migrated.db.pool, migrated.name),
      await readCatalog(model.db.pool, model.name),
      ["tables", "columns", "constraints", "indexes"],
    );
    expect(differences).toEqual([]);
  });

  it("keeps the custom SQL triggers that Drizzle cannot represent", async () => {
    const catalog = await readCatalog(migrated.db.pool, migrated.name);
    expect(catalog.functions).toEqual([
      "capture_job_attempt()",
      "capture_run_attempt()",
    ]);
    expect(catalog.triggers.map((t) => t.split(" ")[1])).toEqual([
      "job_attempt_history",
      "run_attempt_history",
    ]);
  });

  it("detects drift in a live schema", async () => {
    const drifted = await fresh("schema_drifted");
    await migrate(drifted.db);
    await drifted.db.pool.query(
      "ALTER TABLE servers ADD COLUMN rogue text; DROP INDEX jobs_queue",
    );
    const differences = compareCatalogs(
      await readCatalog(migrated.db.pool, migrated.name),
      await readCatalog(drifted.db.pool, drifted.name),
    );
    expect(differences).toEqual([
      { section: "columns", missing: [], unexpected: ["servers.rogue text"] },
      {
        section: "indexes",
        missing: [expect.stringContaining("jobs_queue")],
        unexpected: [],
      },
    ]);
  });

  it("reports migration status and records every migration once", async () => {
    const status = await migrationStatus(migrated.db);
    expect(status).toMatchObject({ current: true, pending: [], unknown: [] });
    const ledger = await migrated.db.pool.query(
      "SELECT version,name,checksum FROM schema_migrations ORDER BY version",
    );
    expect(ledger.rows.map((r) => r.name)).toEqual(
      (await loadMigrations()).map((m) => m.name),
    );
    expect(ledger.rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum))).toBe(
      true,
    );
    expect(await migrate(migrated.db)).toEqual([]);
  });

  it("serializes concurrent migrators so each migration runs exactly once", async () => {
    const target = await fresh("schema_concurrent");
    const extra = Array.from({ length: 3 }, () =>
      database(scoped(target.name)),
    );
    dbs.push(...extra);
    const results = await Promise.all(
      [target.db, ...extra].map((db) => migrate(db)),
    );
    const ran = results.flat();
    expect(ran.sort()).toEqual(
      (await loadMigrations()).map((m) => m.name).sort(),
    );
    expect(results.filter((r) => r.length > 0)).toHaveLength(1);
  });

  it("upgrades a version-1 database without losing data", async () => {
    const old = await fresh("schema_upgrade");
    await old.db.pool.query(
      await readFile("packages/database/migrations/001.sql", "utf8"),
    );
    await old.db.pool.query(
      "CREATE TABLE schema_migrations(version integer PRIMARY KEY,applied_at timestamptz DEFAULT now()); INSERT INTO schema_migrations(version) VALUES(1)",
    );
    await old.db.pool.query(
      "INSERT INTO repositories(id,name,metadata) VALUES(42,'acme/app','{}')",
    );
    await migrate(old.db);
    const repo = await old.db.orm.query.repositories.findFirst();
    expect(repo).toMatchObject({ id: 42, name: "acme/app", eligible: false });
    expect(
      compareCatalogs(
        await readCatalog(migrated.db.pool, migrated.name),
        await readCatalog(old.db.pool, old.name),
      ),
    ).toEqual([]);
  });

  it("rolls back a failing migration run completely", async () => {
    const target = await fresh("schema_failing");
    // A conflicting object makes legacy migration 002 fail part-way.
    await target.db.pool.query("CREATE TABLE workflow_run_attempts(x int)");
    await expect(migrate(target.db)).rejects.toThrow();
    const left = await target.db.pool.query(
      "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=$1",
      [target.name],
    );
    expect(left.rows[0].n).toBe(1);
  });

  it("refuses a database migrated by a newer application", async () => {
    const target = await fresh("schema_newer");
    await migrate(target.db);
    await target.db.pool.query(
      "INSERT INTO schema_migrations(version,checksum,name) VALUES(1999,'x','9999_future')",
    );
    await expect(migrate(target.db)).rejects.toThrow("newer application");
    expect((await migrationStatus(target.db)).current).toBe(false);
  });
});
