import { defineConfig } from "drizzle-kit";

// Drizzle Kit generates and validates migrations; it never applies them. Migrations are
// applied by `src/migrate.ts` (advisory lock, checksums, single transaction), using
// MIGRATION_DATABASE_URL. `drizzle-kit push` must not be used against shared databases.
// Studio and introspection connect only when a URL is provided, and Studio binds to
// 127.0.0.1 (see the `studio` script).
const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
  // The migration runner owns schema_migrations; keep it out of introspection and Studio.
  tablesFilter: ["!schema_migrations"],
  ...(url ? { dbCredentials: { url } } : {}),
});
