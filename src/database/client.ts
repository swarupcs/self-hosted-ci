import type { Config } from "../config/config.schema.js";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as schema from "./schema.js";
import { eq, notInArray } from "drizzle-orm";
export type Runner = typeof schema.runners.$inferSelect;
export type Job = typeof schema.jobs.$inferSelect;
export class Store {
  db: Database.Database;
  orm;
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    const version = Number(this.db.pragma("user_version", { simple: true }));
    if (version > 1) {
      this.db.close();
      throw new Error("Database schema is newer than this application");
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS repositories(id INTEGER PRIMARY KEY,name TEXT NOT NULL,eligible INTEGER NOT NULL,last_poll INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS workflow_runs(id INTEGER PRIMARY KEY,repo_id INTEGER NOT NULL,status TEXT NOT NULL,seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY,repo_id INTEGER NOT NULL REFERENCES repositories(id),run_id INTEGER NOT NULL,status TEXT NOT NULL,profile TEXT,runner_id INTEGER,created INTEGER NOT NULL,seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runners(name TEXT PRIMARY KEY,repo_id INTEGER NOT NULL REFERENCES repositories(id),profile TEXT NOT NULL,github_id INTEGER,container_id TEXT,status TEXT NOT NULL,cpu REAL NOT NULL,memory_mb INTEGER NOT NULL,disk_gb REAL NOT NULL,created INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS reservations(name TEXT PRIMARY KEY REFERENCES runners(name),cpu REAL NOT NULL,memory_mb INTEGER NOT NULL,disk_gb REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS runner_profiles(name TEXT PRIMARY KEY,config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_capabilities(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS system_metrics(time INTEGER PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_events(id INTEGER PRIMARY KEY,time INTEGER NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS system_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status,created);
    `);
    this.orm = drizzle(this.db, { schema });
    this.db.pragma("user_version = 1");
    this.db
      .prepare("INSERT OR IGNORE INTO system_state VALUES ('paused','true')")
      .run();
  }
  state(key: string) {
    return (
      this.db.prepare("SELECT value FROM system_state WHERE key=?").get(key) as
        { value: string } | undefined
    )?.value;
  }
  setState(key: string, value: string) {
    this.db
      .prepare("INSERT OR REPLACE INTO system_state VALUES (?,?)")
      .run(key, value);
  }
  audit(event: string, detail: string) {
    this.db
      .prepare("INSERT INTO audit_events(time,event,detail) VALUES (?,?,?)")
      .run(Date.now(), event, detail);
  }
  active() {
    return this.orm
      .select()
      .from(schema.runners)
      .where(notInArray(schema.runners.status, ["destroyed", "failed"]))
      .all();
  }
  patch(name: string, fields: Partial<Runner>) {
    const entries = Object.entries(fields);
    if (!entries.length) return;
    for (const [key] of entries)
      if (!["githubId", "containerId", "status"].includes(key))
        throw new Error("Invalid runner patch");
    const cols: Record<string, string> = {
      githubId: "github_id",
      containerId: "container_id",
      status: "status",
    };
    this.db
      .prepare(
        `UPDATE runners SET ${entries.map(([k]) => `${cols[k]}=?`).join(",")} WHERE name=?`,
      )
      .run(...entries.map(([, v]) => v), name);
  }
  reserve(
    r: Runner,
    limit: {
      maximum: number;
      cpu: number;
      memoryMb: number;
      diskGb: number;
      perRepo: number;
    },
  ) {
    return this.db
      .transaction(() => {
        if (this.state("paused") !== "false") return false;
        const repo = this.orm
          .select({ eligible: schema.repositories.eligible })
          .from(schema.repositories)
          .where(eq(schema.repositories.id, r.repoId))
          .get();
        if (!repo?.eligible) return false;
        const rows = this.active();
        if (
          rows.length >= limit.maximum ||
          rows.filter((x) => x.repoId === r.repoId).length >= limit.perRepo ||
          rows.reduce((s, x) => s + x.cpu, 0) + r.cpu > limit.cpu + 1e-6 ||
          rows.reduce((s, x) => s + x.memoryMb, 0) + r.memoryMb >
            limit.memoryMb ||
          rows.reduce((s, x) => s + x.diskGb, 0) + r.diskGb > limit.diskGb
        )
          return false;
        this.orm.insert(schema.runners).values(r).run();
        this.db
          .prepare("INSERT INTO reservations VALUES (?,?,?,?)")
          .run(r.name, r.cpu, r.memoryMb, r.diskGb);
        return true;
      })
      .immediate();
  }
  release(name: string, status: "destroyed" | "failed") {
    this.db
      .transaction(() => {
        this.patch(name, { status });
        this.db.prepare("DELETE FROM reservations WHERE name=?").run(name);
      })
      .immediate();
  }
  maintain(retention: Config["retention"], now = Date.now()) {
    const cutoff = (days: number) => now - days * 86_400_000;
    return this.db
      .transaction(() => ({
        metrics: this.db
          .prepare("DELETE FROM system_metrics WHERE time<?")
          .run(cutoff(1)).changes,
        audit: this.db
          .prepare("DELETE FROM audit_events WHERE time<?")
          .run(cutoff(retention.audit_days)).changes,
        jobs: this.db
          .prepare("DELETE FROM jobs WHERE status='completed' AND seen<?")
          .run(cutoff(retention.jobs_days)).changes,
        workflows: this.db
          .prepare(
            "DELETE FROM workflow_runs WHERE seen<? AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id=workflow_runs.id)",
          )
          .run(cutoff(retention.jobs_days)).changes,
        runners: this.db
          .prepare(
            `DELETE FROM runners WHERE status IN ('destroyed','failed') AND created<?
        AND NOT EXISTS (SELECT 1 FROM reservations WHERE reservations.name=runners.name)
        AND NOT EXISTS (SELECT 1 FROM system_state WHERE key='cleanup:' || runners.name)`,
          )
          .run(cutoff(retention.runners_days)).changes,
      }))
      .immediate();
  }
  close() {
    this.db.close();
  }
}
