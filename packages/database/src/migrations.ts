import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { transaction, type DB } from "./index.js";
export const schemaVersion = 3;
export async function migrate(db: DB) {
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((f) => /^\d{3}\.sql$/.test(f))
    .sort();
  await transaction(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(192734,1)");
    await c.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now(),checksum text)",
    );
    await c.query(
      "ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text",
    );
    const applied = (
      await c.query(
        "SELECT version,checksum FROM schema_migrations ORDER BY version",
      )
    ).rows;
    if (applied.some((r) => r.version > schemaVersion))
      throw new Error("Database requires a newer application");
    for (const file of files) {
      const version = Number(file.slice(0, 3)),
        sql = await readFile(new URL(file, directory), "utf8"),
        checksum = createHash("sha256").update(sql).digest("hex");
      const old = applied.find((r) => r.version === version);
      if (old) {
        if (old.checksum && old.checksum !== checksum)
          throw new Error(`Migration ${version} checksum mismatch`);
        if (!old.checksum)
          await c.query(
            "UPDATE schema_migrations SET checksum=$2 WHERE version=$1",
            [version, checksum],
          );
        continue;
      }
      await c.query(sql);
      await c.query(
        "INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)",
        [version, checksum],
      );
    }
  });
}
