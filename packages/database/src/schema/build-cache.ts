import {
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, int8, tz } from "./columns.js";
import { repositories } from "./github.js";

export const buildCacheNamespaces = pgTable(
  "build_cache_namespaces",
  {
    repoId: int8("repo_id").primaryKey(),
    enabled: boolean("enabled").notNull().default(false),
    writable: boolean("writable").notNull().default(false),
    quotaBytes: int8("quota_bytes").notNull(),
    retentionDays: integer("retention_days").notNull(),
    hits: int8("hits").notNull().default(0),
    misses: int8("misses").notNull().default(0),
  },
  (t) => [fkey(t.repoId, repositories.id)],
);

export const buildCacheObjects = pgTable(
  "build_cache_objects",
  {
    repoId: int8("repo_id").notNull(),
    digest: text("digest").notNull(),
    fileId: uuid("file_id").notNull().unique(),
    size: int8("size").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.repoId, t.digest] }),
    fkey(t.repoId, buildCacheNamespaces.repoId),
  ],
);

export const buildCacheEntries = pgTable(
  "build_cache_entries",
  {
    repoId: int8("repo_id").notNull(),
    key: text("key").notNull(),
    digest: text("digest").notNull(),
    tag: text("tag"),
    duration: integer("duration"),
    createdAt: createdAt(),
    accessedAt: tz("accessed_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repoId, t.key] }),
    foreignKey({
      columns: [t.repoId, t.digest],
      foreignColumns: [buildCacheObjects.repoId, buildCacheObjects.digest],
    }),
    index("build_cache_access").on(t.accessedAt),
    index("build_cache_references").on(t.repoId, t.digest),
  ],
);

export const buildCacheLeases = pgTable(
  "build_cache_leases",
  {
    id: uuid("id").primaryKey(),
    repoId: int8("repo_id").notNull(),
    digest: text("digest"),
    reservedBytes: int8("reserved_bytes").notNull().default(0),
    expiresAt: tz("expires_at").notNull(),
  },
  (t) => [
    fkey(t.repoId, buildCacheNamespaces.repoId),
    index("build_cache_lease_expiry").on(t.expiresAt),
    index("build_cache_lease_object").on(t.repoId, t.digest),
  ],
);
