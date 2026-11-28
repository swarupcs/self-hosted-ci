import { getTableColumns, type Table } from "drizzle-orm";

type StoredColumns<T extends Table> = {
  [
    K in keyof T["_"]["columns"] as T["_"]["columns"][K]["_"]["name"]
  ]: T["_"]["columns"][K];
};

/**
 * Select map keyed by database column names (`created_at`) instead of model keys
 * (`createdAt`). Lets typed Drizzle queries keep the API's established snake_case JSON
 * contract without hand-written aliases or casts.
 */
export function storedColumns<T extends Table>(
  table: T,
  omit: (keyof StoredColumns<T>)[] = [],
): StoredColumns<T> {
  return Object.fromEntries(
    Object.values(getTableColumns(table))
      .filter((c) => !omit.includes(c.name as keyof StoredColumns<T>))
      .map((c) => [c.name, c]),
  ) as StoredColumns<T>;
}
