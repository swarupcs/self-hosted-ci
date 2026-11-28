import type { ClientBase, Pool } from "pg";

/**
 * Normalized description of one PostgreSQL schema, built from pg_catalog. Used to detect
 * drift between the Drizzle model, the migrations and a live database. Every entry is a
 * stable string so two catalogs can be compared as sorted sets.
 */
export type Catalog = {
  tables: string[];
  columns: string[];
  constraints: string[];
  indexes: string[];
  triggers: string[];
  functions: string[];
};

const ignoredTables = ["schema_migrations"];

export async function readCatalog(
  c: ClientBase | Pool,
  schema: string,
): Promise<Catalog> {
  const escaped = schema.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const unqualify = (s: string) =>
    s.replace(new RegExp(`(?:"${escaped}"|\\b${escaped})\\.`, "g"), "");
  const rows = async (
    text: string,
    params: unknown[] = [schema, ignoredTables],
  ) => (await c.query(text, params)).rows as Record<string, unknown>[];
  const tables = await rows(
    `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND NOT c.relname = ANY($2)`,
  );
  const columns = await rows(
    `SELECT c.relname AS t,a.attname AS c,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS nn,
            pg_get_expr(d.adbin,d.adrelid) AS def,a.attidentity AS id,a.attgenerated AS gen
     FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
     WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped AND NOT c.relname = ANY($2)`,
  );
  // NOT NULL constraints (contype 'n', PostgreSQL 18+) are covered by column nullability.
  const constraints = await rows(
    `SELECT c.relname AS t,con.conname AS name,con.contype AS kind,pg_get_constraintdef(con.oid) AS def
     FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND con.contype<>'n' AND NOT c.relname = ANY($2)`,
  );
  const indexes = await rows(
    `SELECT tablename AS t,indexname AS name,indexdef AS def FROM pg_indexes
     WHERE schemaname=$1 AND NOT tablename = ANY($2)`,
  );
  const triggers = await rows(
    `SELECT c.relname AS t,tg.tgname AS name,pg_get_triggerdef(tg.oid) AS def
     FROM pg_trigger tg JOIN pg_class c ON c.oid=tg.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=$1 AND NOT tg.tgisinternal AND NOT c.relname = ANY($2)`,
  );
  const functions = await rows(
    `SELECT p.proname AS name,pg_get_function_identity_arguments(p.oid) AS args
     FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1`,
    [schema],
  );
  const sorted = (list: string[]) => list.map(unqualify).sort();
  return {
    tables: sorted(tables.map((r) => String(r.t))),
    columns: sorted(
      columns.map(
        (r) =>
          `${r.t}.${r.c} ${r.type}${r.nn ? " NOT NULL" : ""}${r.def ? ` DEFAULT ${r.def}` : ""}${r.id ? ` IDENTITY(${r.id})` : ""}${r.gen ? ` GENERATED(${r.gen})` : ""}`,
      ),
    ),
    constraints: sorted(
      constraints.map((r) => `${r.t} ${r.name} ${r.kind} ${r.def}`),
    ),
    indexes: sorted(indexes.map((r) => `${r.t} ${r.name} ${r.def}`)),
    triggers: sorted(triggers.map((r) => `${r.t} ${r.name} ${r.def}`)),
    functions: sorted(functions.map((r) => `${r.name}(${r.args})`)),
  };
}

export type CatalogDifference = {
  section: keyof Catalog;
  missing: string[];
  unexpected: string[];
};

/** Entries in `expected` but not `actual` are missing; the reverse are unexpected. */
export function compareCatalogs(
  expected: Catalog,
  actual: Catalog,
  sections: (keyof Catalog)[] = [
    "tables",
    "columns",
    "constraints",
    "indexes",
    "triggers",
    "functions",
  ],
): CatalogDifference[] {
  return sections
    .map((section) => {
      const a = new Set(actual[section]),
        e = new Set(expected[section]);
      return {
        section,
        missing: expected[section].filter((x) => !a.has(x)),
        unexpected: actual[section].filter((x) => !e.has(x)),
      };
    })
    .filter((d) => d.missing.length || d.unexpected.length);
}
