import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { eventSchema } from "@self-hosted-ci/shared";
import type { z } from "zod";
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
    this.orm = drizzle(this.db);
  }
  event(
    e: Omit<z.infer<typeof eventSchema>, "id" | "detail"> & { detail?: string },
  ) {
    const v = eventSchema.parse({ id: randomUUID(), detail: "", ...e });
    this.db
      .prepare("INSERT INTO pending_events VALUES(?,?)")
      .run(v.id, JSON.stringify(v));
  }
  events() {
    return (
      this.db
        .prepare("SELECT payload FROM pending_events ORDER BY rowid LIMIT 100")
        .all() as {
        payload: string;
      }[]
    ).map((x) => eventSchema.parse(JSON.parse(x.payload)));
  }
  ack(ids: string[]) {
    const remove = this.db.prepare("DELETE FROM pending_events WHERE id=?");
    this.db.transaction(() => {
      for (const id of ids) remove.run(id);
    })();
  }
  runners() {
    return this.db.prepare("SELECT * FROM runners").all() as {
      name: string;
      command_id: string;
      cpu: number;
      memory_mb: number;
      disk_gb: number;
      deadline: number;
      state: string;
    }[];
  }
  finish(id: string, ok: boolean) {
    this.db.transaction(() => {
      const changed = this.db
        .prepare("UPDATE commands SET state=? WHERE id=? AND state='accepted'")
        .run(ok ? "completed" : "failed", id);
      if (changed.changes)
        this.event({
          commandId: id,
          type: ok ? "command.completed" : "command.failed",
          detail: ok
            ? ""
            : "Local operation rejected or recovered; run diagnostics",
        });
    })();
  }
  close() {
    this.db.close();
  }
}
