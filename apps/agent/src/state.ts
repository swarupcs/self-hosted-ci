import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { and, eq, inArray, sql } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { eventSchema } from "@self-hosted-ci/shared";
import type { z } from "zod";
import * as schema from "./schema.js";

/**
 * Durable local state of one worker. SQLite in WAL mode with foreign keys; every mutation
 * that must be atomic runs inside a synchronous better-sqlite3 transaction, so a crash
 * leaves either the old or the new state. Workers never connect to central PostgreSQL.
 */
export class AgentState {
  db: Database.Database;
  orm;
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.pragma("journal_mode=WAL");
    this.db.pragma("foreign_keys=ON");
    this.db.pragma("busy_timeout=5000");
    const version = Number(this.db.pragma("user_version", { simple: true }));
    if (version > 1) throw new Error("Agent database requires newer software");
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS runners(name TEXT PRIMARY KEY,command_id TEXT NOT NULL REFERENCES commands(id),cpu REAL NOT NULL,memory_mb INTEGER NOT NULL,disk_gb REAL NOT NULL,deadline INTEGER NOT NULL,state TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS pending_events(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL); PRAGMA user_version=1;`);
    this.orm = drizzle(this.db, { schema });
  }
  event(
    e: Omit<z.infer<typeof eventSchema>, "id" | "detail"> & { detail?: string },
  ) {
    const v = eventSchema.parse({ id: randomUUID(), detail: "", ...e });
    this.orm
      .insert(schema.pendingEvents)
      .values({ id: v.id, payload: JSON.stringify(v) })
      .run();
  }
  events() {
    // rowid order is insertion order: events are reported in the order they happened.
    return this.orm
      .select({ payload: schema.pendingEvents.payload })
      .from(schema.pendingEvents)
      .orderBy(sql`rowid`)
      .limit(100)
      .all()
      .map((x) => eventSchema.parse(JSON.parse(x.payload)));
  }
  ack(ids: string[]) {
    if (!ids.length) return;
    this.orm
      .delete(schema.pendingEvents)
      .where(inArray(schema.pendingEvents.id, ids))
      .run();
  }
  runners(): schema.RunnerRow[] {
    return this.orm.select().from(schema.runners).all();
  }
  meta(key: string) {
    return this.orm
      .select({ value: schema.metadata.value })
      .from(schema.metadata)
      .where(eq(schema.metadata.key, key))
      .get()?.value;
  }
  setMeta(key: string, value: string) {
    this.orm
      .insert(schema.metadata)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.metadata.key, set: { value } })
      .run();
  }
  finish(id: string, ok: boolean, failure?: string) {
    this.db.transaction(() => {
      // Only an accepted command can finish, exactly once.
      const changed = this.orm
        .update(schema.commands)
        .set({ state: ok ? "completed" : "failed" })
        .where(
          and(
            eq(schema.commands.id, id),
            eq(schema.commands.state, "accepted"),
          ),
        )
        .run();
      if (changed.changes)
        this.event({
          commandId: id,
          type: ok ? "command.completed" : "command.failed",
          detail: ok
            ? ""
            : (failure ??
              "Local operation rejected or recovered; run diagnostics"),
        });
    })();
  }
  close() {
    this.db.close();
  }
}
