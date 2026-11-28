import { randomBytes } from "node:crypto";
import { and, eq, asc } from "drizzle-orm";
import type { Config } from "../config/config.schema.js";
import {
  detectHardware,
  capacity,
  type Hardware,
} from "../hardware/hardware.service.js";
import { repositories, jobs } from "../database/schema.js";
import { Store, type Runner } from "../database/client.js";
import { GitHub } from "../github/github.client.js";
import { Broker } from "../runtime/broker.client.js";
import pino from "pino";
export const log = pino({
  redact: {
    paths: ["token", "jit", "privateKey", "authorization", "*.token", "*.jit"],
    censor: "[REDACTED]",
  },
});
export class Manager {
  discovery = 0;
  orphanScan = 0;
  stopping = false;
  constructor(
    readonly c: Config,
    readonly store: Store,
    readonly github: GitHub,
    readonly broker: Broker,
    readonly storage: string,
  ) {
    store.db.transaction(() => {
      store.db.prepare("DELETE FROM runner_profiles").run();
      const insert = store.db.prepare(
        "INSERT INTO runner_profiles VALUES (?,?)",
      );
      for (const [name, profile] of Object.entries(c.profiles))
        insert.run(name, JSON.stringify(profile));
    })();
  }
  repo(id: number) {
    const r = this.store.orm
      .select()
      .from(repositories)
      .where(eq(repositories.id, id))
      .get();
    if (!r) throw new Error("Repository record missing");
    return r;
  }
  async cleanup(r: Runner, failed = false) {
    this.store.patch(r.name, { status: "terminating" });
    const containers = await this.broker.list();
    if (containers.some((x) => x.name === r.name))
      await this.broker.call({ op: "remove", name: r.name });
    // Re-fetch by name as registration may have succeeded before a crash saved its ID.
    const repo = this.repo(r.repoId);
    const remote = await this.github.runners(repo.name);
    for (const runner of remote.filter((x) => x.name === r.name))
      await this.github.remove(repo.name, runner.id);
    this.store.release(r.name, failed ? "failed" : "destroyed");
    this.store.audit(failed ? "runner.failed" : "runner.destroyed", r.name);
    if (failed) {
      const key = `failure:${r.repoId}:${r.profile}`;
      const old = JSON.parse(this.store.state(key) ?? '{"count":0}');
      this.store.setState(
        key,
        JSON.stringify({
          count: old.count + 1,
          after: Date.now() + 60000 * Math.min(10, old.count + 1),
        }),
      );
    } else
      this.store.setState(
        `failure:${r.repoId}:${r.profile}`,
        JSON.stringify({ count: 0, after: 0 }),
      );
  }
  async reconcile() {
    const containers = await this.broker.list();
    const active = this.store.active();
    // Only exact broker ownership labels and validated names can be removed.
    for (const container of containers) {
      if (!active.some((r) => r.name === container.name))
        await this.broker.call({ op: "remove", name: container.name });
    }
    for (const r of active) {
      const container = containers.find((x) => x.name === r.name);
      const age = (Date.now() - r.created) / 1000;
      const remote = await this.github.runners(this.repo(r.repoId).name);
      const assigned = remote.find((x) => x.name === r.name);
      const p = this.c.profiles[r.profile];
      if (
        r.status === "terminating" ||
        !p ||
        (!container && age > this.c.scheduler.startup_timeout_seconds) ||
        (container && !container.running && age > 10) ||
        age >
          (p?.timeout_minutes ?? 60) * 60 +
            this.c.scheduler.idle_timeout_seconds
      ) {
        await this.cleanup(
          r,
          !container || container.exitCode !== 0 || container.oom,
        );
        continue;
      }
      if (assigned?.busy)
        this.store.patch(r.name, { status: "busy", githubId: assigned.id });
      else if (assigned?.status === "online")
        this.store.patch(r.name, { status: "online", githubId: assigned.id });
      if (!assigned?.busy && age > this.c.scheduler.idle_timeout_seconds)
        await this.cleanup(r, true);
    }
    // Recover registrations even when the local database was lost.
    if (Date.now() - this.orphanScan < 60000) return;
    for (const repo of this.store.orm.select().from(repositories).all()) {
      const prefix = `personal-ci-${repo.id}-${this.c.instance.name}-`;
      const remote = await this.github.runners(repo.name);
      for (const runner of remote) {
        if (
          runner.name.startsWith(prefix) &&
          /-(amd64|arm64)-[a-f0-9]{12}$/.test(runner.name) &&
          runner.status === "offline" &&
          !runner.busy &&
          !this.store.active().some((r) => r.name === runner.name)
        )
          await this.github.remove(repo.name, runner.id);
      }
    }
    this.orphanScan = Date.now();
  }
  async schedule(h: Hardware) {
    if (this.store.state("paused") !== "false") return;
    const budget = capacity(this.c, h);
    if (
      !h.linux ||
      !h.cgroupV2 ||
      h.pressure ||
      h.cpuPercent > this.c.resources.max_cpu_percent ||
      h.memoryPercent > this.c.resources.max_memory_percent ||
      h.diskGb < this.c.resources.minimum_free_disk_gb
    )
      return;
    const queue = this.store.orm
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, "queued")))
      .orderBy(asc(jobs.created))
      .all()
      .filter((j) => j.profile && this.repo(j.repoId).eligible);
    const ordered = [...queue].sort(
      (a, b) =>
        Number(this.store.state(`served:${a.repoId}`) ?? 0) -
          Number(this.store.state(`served:${b.repoId}`) ?? 0) ||
        a.created - b.created,
    );
    const seen = new Set<string>();
    for (const job of ordered) {
      const profile = job.profile!;
      const key = `${job.repoId}:${profile}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const failures = JSON.parse(
        this.store.state(`failure:${key}`) ?? '{"count":0,"after":0}',
      );
      if (
        failures.count >= this.c.scheduler.max_attempts ||
        failures.after > Date.now()
      )
        continue;
      const p = this.c.profiles[profile];
      if (!p) continue;
      const pending = queue.filter(
        (j) => j.repoId === job.repoId && j.profile === profile,
      ).length;
      const reserved = this.store
        .active()
        .filter(
          (r) =>
            r.repoId === job.repoId &&
            r.profile === profile &&
            r.status !== "busy",
        ).length;
      if (pending <= reserved) continue;
      const cpu = budget.low ? Math.min(p.cpu, budget.cpu) : p.cpu;
      if (
        cpu <= 0 ||
        p.memory_mb > budget.memoryMb ||
        (budget.low && p.memory_mb > 6144)
      ) {
        this.store.setState(
          `unschedulable:${key}`,
          "Profile exceeds host capacity",
        );
        continue;
      }
      const r: Runner = {
        name: `personal-ci-${job.repoId}-${this.c.instance.name}-${h.architecture}-${randomBytes(6).toString("hex")}`,
        repoId: job.repoId,
        profile,
        githubId: null,
        containerId: null,
        status: "reserved",
        cpu,
        memoryMb: p.memory_mb,
        diskGb: p.disk_gb,
        created: Date.now(),
        attempt: failures.count + 1,
      };
      if (
        !this.store.reserve(r, {
          ...budget,
          diskGb: h.diskGb - this.c.resources.minimum_free_disk_gb,
          memoryMb: Math.min(
            budget.memoryMb,
            h.availableMemoryMb -
              this.c.resources.reserve_memory_mb +
              this.store.active().reduce((s, r) => s + r.memoryMb, 0),
          ),
          perRepo: this.c.scheduler.max_jobs_per_repository,
        })
      )
        continue;
      this.store.setState(`served:${job.repoId}`, String(Date.now()));
      try {
        this.store.patch(r.name, { status: "registering" });
        const jit = await this.github.jit(this.repo(r.repoId).name, r.name, [
          "self-hosted",
          "linux",
          h.architecture === "amd64" ? "X64" : "ARM64",
          this.c.instance.name,
          profile,
        ]);
        this.store.patch(r.name, {
          githubId: jit.runner.id,
          status: "provisioning",
        });
        const containerId = await this.broker.call<string>({
          op: "create",
          name: r.name,
          profile,
          cpu,
          memoryMb: r.memoryMb,
          diskGb: r.diskGb,
          low: budget.low,
        });
        this.store.patch(r.name, { containerId, status: "starting" });
        await this.broker.call({
          op: "start",
          name: r.name,
          jit: jit.encoded_jit_config,
        });
        this.store.audit("runner.started", r.name);
      } catch {
        log.error(
          { runner: r.name },
          "Provisioning failed; reconciling resources",
        );
        await this.cleanup(r, true);
      }
    }
  }
  async tick() {
    const h = detectHardware(this.storage);
    const runtime = await this.broker.call<{ diskGb: number }>({
      op: "doctor",
    });
    h.diskGb = runtime.diskGb;
    this.store.db
      .prepare("INSERT OR REPLACE INTO host_capabilities VALUES (1,?)")
      .run(JSON.stringify({ ...h, ...capacity(this.c, h) }));
    this.store.db
      .prepare("INSERT OR REPLACE INTO system_metrics VALUES (?,?)")
      .run(Date.now(), JSON.stringify(h));
    if (Date.now() - this.discovery > this.c.polling.discovery_seconds * 1000) {
      await this.github.discover(this.store);
      this.discovery = Date.now();
    }
    await this.reconcile();
    await this.github.scan(this.store, h.architecture, capacity(this.c, h).low);
    await this.schedule(h);
    this.store.setState("heartbeat", String(Date.now()));
    this.store.db
      .prepare("DELETE FROM system_metrics WHERE time<?")
      .run(Date.now() - 86400000);
    this.store.db
      .prepare("DELETE FROM audit_events WHERE time<?")
      .run(Date.now() - 90 * 86400000);
    this.store.db
      .prepare("DELETE FROM jobs WHERE status='completed' AND seen<?")
      .run(Date.now() - 30 * 86400000);
  }
  async run() {
    await this.broker.call({ op: "doctor" });
    while (!this.stopping) {
      try {
        await this.tick();
      } catch {
        log.error("Manager iteration failed; scheduling deferred");
      }
      if (!this.stopping) await new Promise((r) => setTimeout(r, 10000));
    }
  }
}
