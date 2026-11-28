import { sqliteTable, integer, text, real } from "drizzle-orm/sqlite-core";
export const repositories = sqliteTable("repositories", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  eligible: integer("eligible").notNull(),
  lastPoll: integer("last_poll").notNull().default(0),
  active: integer("active").notNull().default(0),
});
export const jobs = sqliteTable("jobs", {
  id: integer("id").primaryKey(),
  repoId: integer("repo_id")
    .notNull()
    .references(() => repositories.id),
  runId: integer("run_id").notNull(),
  status: text("status").notNull(),
  profile: text("profile"),
  runnerId: integer("runner_id"),
  created: integer("created").notNull(),
  seen: integer("seen").notNull(),
});
export const runners = sqliteTable("runners", {
  name: text("name").primaryKey(),
  repoId: integer("repo_id")
    .notNull()
    .references(() => repositories.id),
  profile: text("profile").notNull(),
  githubId: integer("github_id"),
  containerId: text("container_id"),
  status: text("status").notNull(),
  cpu: real("cpu").notNull(),
  memoryMb: integer("memory_mb").notNull(),
  diskGb: real("disk_gb").notNull(),
  created: integer("created").notNull(),
  attempt: integer("attempt").notNull().default(1),
});
