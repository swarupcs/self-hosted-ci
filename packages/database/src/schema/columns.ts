import { getTableName, sql } from "drizzle-orm";
import {
  bigint,
  foreignKey,
  timestamp,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/** `timestamptz`, returned as `Date` (matching node-postgres for raw queries). */
export const tz = (name: string) => timestamp(name, { withTimezone: true });
export const createdAt = () => tz("created_at").notNull().defaultNow();
export const updatedAt = () => tz("updated_at").notNull().defaultNow();
/** `bigint` as a JavaScript number. GitHub identifiers fit within Number.MAX_SAFE_INTEGER. */
export const int8 = (name: string) => bigint(name, { mode: "number" });
export const identity = () =>
  int8("id").primaryKey().generatedAlwaysAsIdentity();

/**
 * Foreign key named exactly as PostgreSQL names an inline `REFERENCES` clause
 * (`<table>_<column>_fkey`), so the Drizzle model matches databases created by the
 * legacy SQL migrations constraint for constraint.
 */
export function fkey(column: AnyPgColumn, target: AnyPgColumn) {
  return foreignKey({
    name: `${getTableName(column.table)}_${column.name}_fkey`,
    columns: [column],
    foreignColumns: [target],
  });
}

/**
 * `column IN (...)` check/partial-index expression. Values are compile-time constants
 * declared in this package, never user input; quotes are still escaped defensively.
 */
export function oneOf(column: AnyPgColumn, values: readonly string[]) {
  const list = values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");
  return sql`${sql.identifier(column.name)} IN (${sql.raw(list)})`;
}

/** `column NOT IN (...)`, normalized by PostgreSQL to `<> ALL (ARRAY[...])`. */
export function noneOf(column: AnyPgColumn, values: readonly string[]) {
  const list = values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");
  return sql`${sql.identifier(column.name)} NOT IN (${sql.raw(list)})`;
}
