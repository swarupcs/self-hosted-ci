import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { database, loadMigrations } from "../../packages/database/src/index.js";
import { autoMigrate } from "../../apps/api/src/auto-migrate.js";
import { envSchema } from "../../apps/api/src/config.js";

const base = {
  DATABASE_URL: "postgresql://localhost/unused",
  COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
  WEB_ORIGINS: "http://localhost:3000",
};
const silent = { info: () => {} };

describe("AUTO_MIGRATE setting", () => {
  it("is off unless explicitly turned on", () => {
    expect(envSchema.parse(base).AUTO_MIGRATE).toBe(false);
    for (const on of ["true", "TRUE", " 1 ", true])
      expect(envSchema.parse({ ...base, AUTO_MIGRATE: on }).AUTO_MIGRATE).toBe(
        true,
      );
    for (const off of ["false", "0", "", false])
      expect(envSchema.parse({ ...base, AUTO_MIGRATE: off }).AUTO_MIGRATE).toBe(
        false,
      );
    const typo = envSchema.safeParse({ ...base, AUTO_MIGRATE: "yes" });
    expect(typo.success).toBe(false);
    expect(JSON.stringify(typo.error?.issues)).toContain("true or false");
  });

  it("does nothing when off", async () => {
    expect(
      await autoMigrate(
        { AUTO_MIGRATE: false, DATABASE_URL: "postgresql://localhost:1/none" },
        silent,
      ),
    ).toBeNull();
  });
});

// Disposable PostgreSQL only; one throwaway schema per case.
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("automatic migration on startup", () => {
  const admin = url ? database(url) : undefined;
  const schemas: string[] = [];
  const scoped = async () => {
    const name = "ci_auto_" + randomUUID().replaceAll("-", "");
    schemas.push(name);
    await admin!.pool.query(`CREATE SCHEMA ${name}`);
    const u = new URL(url!);
    u.searchParams.set("options", `-csearch_path=${name}`);
    return { name, url: u.toString() };
  };
  const ledger = async (name: string) =>
    (
      await admin!.pool.query(
        `SELECT version FROM ${name}.schema_migrations ORDER BY version`,
      )
    ).rows.map((r) => r.version);
  afterAll(async () => {
    for (const s of schemas)
      await admin!.pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await admin!.pool.end();
  });

  it("migrates an empty database once and is a no-op afterwards", async () => {
    const s = await scoped();
    const lines: string[] = [];
    const log = { info: (_: object, msg: string) => lines.push(msg) };
    const env = { AUTO_MIGRATE: true, DATABASE_URL: s.url };
    const first = await autoMigrate(env, log);
    expect(first).toHaveLength((await loadMigrations()).length);
    expect(await autoMigrate(env, log)).toEqual([]);
    expect(lines).toEqual([
      `Applied ${first!.length} migration(s) before startup`,
      "No pending migrations",
    ]);
  });

  it("prefers MIGRATION_DATABASE_URL and removes it from the environment", async () => {
    const s = await scoped();
    process.env.MIGRATION_DATABASE_URL = s.url;
    let role = "";
    await autoMigrate(
      {
        AUTO_MIGRATE: true,
        MIGRATION_DATABASE_URL: s.url,
        DATABASE_URL: "postgresql://localhost:1/unreachable",
      },
      { info: (o) => (role = (o as { role: string }).role) },
    );
    expect(role).toBe("migration");
    expect(process.env.MIGRATION_DATABASE_URL).toBeUndefined();
    expect((await ledger(s.name)).length).toBeGreaterThan(0);
  });

  it("lets only one of several starting containers apply each migration", async () => {
    const s = await scoped();
    const env = { AUTO_MIGRATE: true, DATABASE_URL: s.url };
    const results = await Promise.all(
      [1, 2, 3].map(() => autoMigrate(env, silent)),
    );
    const total = (await loadMigrations()).length;
    expect(results.map((r) => r!.length).sort()).toEqual([0, 0, total]);
    expect(await ledger(s.name)).toHaveLength(total);
  });

  it("refuses to start on a tampered history and changes nothing", async () => {
    const s = await scoped();
    const env = { AUTO_MIGRATE: true, DATABASE_URL: s.url };
    await autoMigrate(env, silent);
    await admin!.pool.query(
      `UPDATE ${s.name}.schema_migrations SET checksum='tampered' WHERE version=2`,
    );
    const before = await ledger(s.name);
    await expect(autoMigrate(env, silent)).rejects.toThrow();
    expect(await ledger(s.name)).toEqual(before);
  });
});
