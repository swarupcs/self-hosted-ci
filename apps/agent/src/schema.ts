import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Drizzle model of the worker's local SQLite store. Property names equal column names so
 * typed rows keep the exact shape the worker has always used. The DDL itself stays in
 * `state.ts` (versioned with `PRAGMA user_version`) because it must run before Drizzle is
 * used and must remain readable by older agents during upgrades; `tests/unit/agent-state.test.ts`
 * verifies that this model matches it.
 */

/** Accepted commands, deduplicated by ID and fingerprint for idempotent redelivery. */
export const commands = sqliteTable("commands", {
  id: text("id").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  state: text("state").notNull(),
  created: integer("created").notNull(),
});

/** Local resource reservations; rows survive crashes so cleanup can recover them. */
export const runners = sqliteTable("runners", {
  name: text("name").primaryKey(),
  command_id: text("command_id")
    .notNull()
    .references(() => commands.id),
  cpu: real("cpu").notNull(),
  memory_mb: integer("memory_mb").notNull(),
  disk_gb: real("disk_gb").notNull(),
  deadline: integer("deadline").notNull(),
  state: text("state").notNull(),
});

/** Outbox of events not yet acknowledged by the control plane. */
export const pendingEvents = sqliteTable("pending_events", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
});

export const metadata = sqliteTable("metadata", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export type RunnerRow = typeof runners.$inferSelect;
