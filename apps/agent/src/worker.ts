import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import {
  commandSchema,
  capabilitiesSchema,
  runtimeStorageSchema,
  runtimeVerificationFailureSchema,
  recoveryStatusSchema,
  workerProfilesSchema,
  fits,
  type Command,
  type RuntimeStorage,
} from "@self-hosted-ci/shared";
import { RuntimeError } from "@self-hosted-ci/engine/runtime/readiness";
import { Broker } from "@self-hosted-ci/engine/runtime/broker.client";
import { detectHardware } from "@self-hosted-ci/engine/hardware/hardware.service";
import type { Config } from "@self-hosted-ci/engine/config/config.schema";
import { AgentState } from "./state.js";
export type SchedulingState = "enabled" | "paused" | "draining";
export const agentVersion = "0.3.0";

function runtimeVerificationFailure() {
  try {
    const path = "/etc/self-hosted-ci/runtime-verification-failure.json";
    return runtimeVerificationFailureSchema.parse(
      JSON.parse(readFileSync(path, "utf8")),
    );
  } catch {
    // This record is diagnostic only. The broker still verifies the runtime.
    return undefined;
  }
}

function recoveryStatus() {
  try {
    const path = "/etc/self-hosted-ci/runtime-recovery.json";
    return recoveryStatusSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

export class Worker {
  constructor(
    readonly serverId: string,
    readonly c: Config,
    readonly state: AgentState,
    readonly broker: Broker,
    readonly storage: string,
    readonly upgrade: (
      release: unknown,
      commandId: string,
      rollbackFrom?: string,
    ) => Promise<{ id: string; version: string }> = async () => {
      throw new Error("Upgrade transport unavailable");
    },
  ) {}
  meta(key: string) {
    return this.state.meta(key);
  }
  setMeta(key: string, value: string) {
    this.state.setMeta(key, value);
  }
  /** Local scheduling gate. It survives restarts so a drained worker never resumes on its own. */
  scheduling(): SchedulingState {
    const v = this.meta("scheduling");
    return v === "paused" || v === "draining" ? v : "enabled";
  }
  agentReport() {
    const upgrade = this.meta("upgrade");
    return {
      scheduling: this.scheduling(),
      upgrade: upgrade ? JSON.parse(upgrade) : null,
    };
  }
  async capabilities(reconciled = true) {
    const hardware = detectHardware(this.storage);
    const recovery = recoveryStatus();
    let brokerResponsive = false;
    let verified = false;
    let issue: RuntimeError["code"] | "AGENT_RECONCILIATION_FAILED" | undefined;
    let verifiedAt: number | undefined;
    let checkedAt: number | undefined;
    let runtimeStorage: RuntimeStorage | undefined;
    let workerProfiles;
    let images: { image: string; verified: boolean }[] = [];
    try {
      const policy = await this.broker.call<{
        profiles: Config["profiles"];
        resources: Config["resources"];
        maximum: number;
      }>({ op: "policy" }, 5000);
      brokerResponsive = true;
      if (policy) {
        this.c.profiles = policy.profiles;
        this.c.resources = policy.resources;
        this.c.scheduler.maximum = policy.maximum;
        workerProfiles = workerProfilesSchema.safeParse(
          Object.entries(policy.profiles).map(([name, p]) => ({
            name,
            image: p.image,
            cpu: p.cpu,
            memoryMb: p.memory_mb,
            diskGb: p.disk_gb,
            timeoutMinutes: p.timeout_minutes,
          })),
        ).data;
      }
      const proof = await this.broker.call<{
        verified: boolean;
        verifiedAt?: number;
        checkedAt?: number;
        storage?: unknown;
      }>({ op: "doctor" }, 6000);
      ({ verified, verifiedAt, checkedAt } = proof);
      runtimeStorage = runtimeStorageSchema.safeParse(proof.storage).data;
    } catch (error) {
      issue =
        error instanceof RuntimeError ? error.code : "RUNTIME_PROTOCOL_ERROR";
    }
    if (brokerResponsive) {
      try {
        images = await this.broker.call({ op: "images" }, 5000);
        const containers = await this.broker.list(5000);
        const known = new Set(
          this.state.runners().map((runner) => runner.name),
        );
        if (
          containers.some((container) => !known.has(container.name)) ||
          !reconciled
        )
          issue ??= "AGENT_RECONCILIATION_FAILED";
      } catch (error) {
        issue ??=
          error instanceof RuntimeError ? error.code : "RUNTIME_PROTOCOL_ERROR";
      }
    }
    return {
      ...capabilitiesSchema.parse({
        ...hardware,
        diskGb: Math.min(
          hardware.diskGb,
          (runtimeStorage?.availableBytes ?? Infinity) / 1073741824,
        ),
        system: {
          os: os.type(),
          release: os.release(),
          uptimeSeconds: os.uptime(),
          agentVersion,
          runtimeVersion: process.version,
        },
        verified:
          verified === true && !issue && recovery?.phase !== "recovering",
        runtimeVerificationFailure: runtimeVerificationFailure(),
        runtimeStatus: {
          brokerResponsive,
          issue,
          verifiedAt,
          checkedAt,
          recovery,
        },
        images,
      }),
      runtimeStorage,
      workerProfiles,
    };
  }
  async cleanup(name: string) {
    await this.broker.call({ op: "remove", name });
    this.state.db.transaction(() => {
      this.state.db.prepare("DELETE FROM runners WHERE name=?").run(name);
      this.state.event({ name, type: "runner.destroyed" });
    })();
  }
  async reconcile() {
    const rows = await this.broker.list(5000);
    const runners = this.state.runners();
    const known = new Set(runners.map((runner) => runner.name));
    for (const r of runners) {
      const container = rows.find((x) => x.name === r.name);
      if (!container?.running || Date.now() > r.deadline) {
        await this.cleanup(r.name);
        this.state.finish(r.command_id, false);
      } else if (r.state === "starting") {
        // A running container after a crash is already started. Never replay its JIT input.
        this.state.db
          .prepare("UPDATE runners SET state='running' WHERE name=?")
          .run(r.name);
        this.state.event({ name: r.name, type: "runner.started" });
        this.state.finish(r.command_id, true);
      }
    }
    for (const row of rows
      .filter((entry) => !entry.running && !known.has(entry.name))
      .slice(0, 4))
      await this.broker.call(
        { op: "remove", name: row.name, stoppedOnly: true },
        6000,
      );
  }
  async enforceDeadlines() {
    for (const r of this.state.runners())
      if (r.state === "running" && Date.now() > r.deadline)
        await this.cleanup(r.name);
  }
  async execute(raw: unknown, receivedAt = Date.now()) {
    const command = commandSchema.parse(raw);
    if (command.serverId !== this.serverId)
      throw new Error("Command belongs to another server");
    const generation = Number(
      (
        this.state.db
          .prepare("SELECT value FROM metadata WHERE key='generation'")
          .get() as { value: string } | undefined
      )?.value ?? 0,
    );
    if (command.generation < generation)
      throw new Error("Stale fencing generation");
    this.state.db
      .prepare("INSERT OR REPLACE INTO metadata VALUES('generation',?)")
      .run(String(command.generation));
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(command))
      .digest("hex");
    const old = this.state.db
      .prepare("SELECT fingerprint,state FROM commands WHERE id=?")
      .get(command.id) as { fingerprint: string; state: string } | undefined;
    if (old) {
      if (old.fingerprint !== fingerprint)
        throw new Error("Command identity collision");
      if (old.state !== "accepted") {
        this.state.event({
          commandId: command.id,
          type:
            old.state === "completed" ? "command.completed" : "command.failed",
        });
        return;
      }
      if (command.payload.type !== "PREPARE_UPGRADE") await this.reconcile();
      if (command.payload.type === "PROVISION_RUNNER") {
        if (!this.state.runners().some((r) => r.command_id === command.id)) {
          await this.cleanup(command.payload.name);
          this.state.finish(command.id, false);
        }
      } else {
        await this.perform(command, receivedAt);
        this.state.finish(command.id, true);
      }
      return;
    }
    if (command.expiresAt <= Date.now()) throw new Error("Command expired");
    this.state.db
      .prepare("INSERT INTO commands VALUES(?,?,'accepted',?)")
      .run(command.id, fingerprint, Date.now());
    try {
      await this.perform(command, receivedAt);
      this.state.finish(command.id, true);
    } catch (error) {
      const p = command.payload;
      if (p.type === "PROVISION_RUNNER") {
        // Cleanup must be confirmed before a failure is reported as releasing capacity.
        await this.broker.call({ op: "remove", name: p.name });
        this.state.db.prepare("DELETE FROM runners WHERE name=?").run(p.name);
        this.state.event({ name: p.name, type: "runner.destroyed" });
      }
      this.state.finish(
        command.id,
        false,
        error instanceof RuntimeError ? error.code : undefined,
      );
    }
  }
  async perform(command: Command, receivedAt = Date.now()) {
    const p = command.payload;
    if (p.type === "PROVISION_RUNNER") {
      if (this.scheduling() !== "enabled")
        throw new Error(
          `Worker is ${this.scheduling()}; provisioning rejected locally`,
        );
      const profile = this.c.profiles[p.profile];
      if (
        !profile ||
        profile.image !== p.image ||
        p.cpu > profile.cpu ||
        p.memoryMb !== profile.memory_mb ||
        p.diskGb !== profile.disk_gb ||
        p.timeoutMinutes > profile.timeout_minutes
      )
        throw new Error("Command exceeds local approved policy");
      const cap = await this.capabilities(),
        rows = this.state.runners();
      const used = {
        count: rows.length,
        cpu: rows.reduce((n, r) => n + r.cpu, 0),
        memoryMb: rows.reduce((n, r) => n + r.memory_mb, 0),
        diskGb: rows.reduce((n, r) => n + r.disk_gb, 0),
      };
      if (
        !fits(
          cap,
          {
            maximum: this.c.scheduler.maximum,
            reserveCpu: this.c.resources.reserve_cpu,
            reserveMemoryMb: this.c.resources.reserve_memory_mb,
            minimumFreeDiskGb: this.c.resources.minimum_free_disk_gb,
            maxCpuPercent: this.c.resources.max_cpu_percent,
            maxMemoryPercent: this.c.resources.max_memory_percent,
          },
          used,
          p,
        )
      )
        throw new Error("Insufficient verified local capacity");
      this.state.db
        .prepare("INSERT INTO runners VALUES(?,?,?,?,?,?,'starting')")
        .run(
          p.name,
          command.id,
          p.cpu,
          p.memoryMb,
          p.diskGb,
          Date.now() + p.timeoutMinutes * 60000,
        );
      const createStartedAt = Date.now();
      await this.broker.call({
        op: "create",
        name: p.name,
        profile: p.profile,
        cpu: p.cpu,
        memoryMb: p.memoryMb,
        diskGb: p.diskGb,
        low: p.low,
      });
      const createdAt = Date.now();
      if (command.expiresAt <= createdAt)
        throw new Error("Provisioning expired during creation");
      await this.broker.call({ op: "start", name: p.name, jit: p.jit });
      this.state.db
        .prepare("UPDATE runners SET state='running' WHERE name=?")
        .run(p.name);
      this.state.event({
        name: p.name,
        type: "runner.started",
        detail: JSON.stringify({
          receivedAt,
          createStartedAt,
          createdAt,
          startedAt: Date.now(),
        }),
      });
    } else if (p.type === "UPDATE_CONFIGURATION") {
      if (this.state.runners().length)
        throw new Error("Drain runners before configuration changes");
      const applied = await this.broker.call<{
        profiles: Config["profiles"];
        resources: Config["resources"];
        maximum: number;
      }>({ op: "apply-policy", policy: p.policy });
      this.c.profiles = applied.profiles;
      this.c.resources = applied.resources;
      this.c.scheduler.maximum = applied.maximum;
    } else if (p.type === "PRELOAD_IMAGE")
      await this.broker.call({ op: "preload", image: p.image });
    else if (p.type === "COLLECT_RUNNER_LOGS") {
      if (!this.state.runners().some((r) => r.name === p.name))
        throw new Error("Runner is not locally tracked");
      const output = await this.broker.call<string>({
        op: "logs",
        name: p.name,
        tail: 100,
      });
      const safe = output
        .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, "[REDACTED]")
        .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
        .replace(/[A-Za-z0-9+/=_-]{120,}/g, "[REDACTED]");
      this.state.event({
        type: "runner.logs",
        name: p.name,
        commandId: command.id,
        detail: safe.slice(-1900),
      });
    } else if (p.type === "TERMINATE_MANAGED_RUNNER") {
      if (!this.state.runners().some((r) => r.name === p.name)) {
        // The broker independently enforces ownership; cleanup may follow a crash before local persistence.
        await this.broker.call({ op: "remove", name: p.name });
        this.state.event({ name: p.name, type: "runner.destroyed" });
      } else await this.cleanup(p.name);
    } else if (p.type === "PAUSE_SCHEDULING")
      this.setMeta("scheduling", "paused");
    else if (p.type === "DRAIN") this.setMeta("scheduling", "draining");
    else if (p.type === "RESUME") this.setMeta("scheduling", "enabled");
    else if (p.type === "PREPARE_UPGRADE") {
      // Upgrades are staged only on an idle, non-scheduling worker. A root-owned path unit applies them.
      if (this.scheduling() === "enabled" || this.state.runners().length)
        throw new Error(
          "Pause or drain and clean up runners before staging an upgrade",
        );
      try {
        const staged = await this.upgrade(
          p.release,
          command.id,
          p.rollbackFrom,
        );
        this.setMeta(
          "upgrade",
          JSON.stringify({
            id: staged.id,
            version: staged.version,
            state: "staged",
          }),
        );
      } catch (e) {
        this.setMeta(
          "upgrade",
          JSON.stringify({
            id: p.release.document.id,
            version: p.release.document.version,
            state: "failed",
          }),
        );
        throw e;
      }
    } else if (p.type === "RECONCILE") await this.reconcile();
    else if (p.type === "VERIFY_IMAGES")
      await this.broker.call({ op: "images", refresh: true });
    else await this.broker.call({ op: "doctor" });
  }
}
