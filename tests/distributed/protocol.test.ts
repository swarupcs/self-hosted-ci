import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  commandSchema,
  compatible,
  fits,
} from "../../packages/shared/src/index.js";
import {
  cipher,
  passwordHash,
  verifyPassword,
} from "../../apps/api/src/crypto.js";
import { AgentState } from "../../apps/agent/src/state.js";
import { Worker } from "../../apps/agent/src/worker.js";
import { config } from "../fixtures.js";
import type { Broker } from "../../src/runtime/broker.client.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
describe("distributed protocol and local durability", () => {
  it("reopens SQLite without losing commands, reservations or pending events", () => {
    const directory = mkdtempSync(join(tmpdir(), "ci-agent-")),
      path = join(directory, "state.db");
    try {
      let state = new AgentState(path);
      const id = randomUUID();
      state.db
        .prepare("INSERT INTO commands VALUES(?,?,?,?)")
        .run(id, "fingerprint", "accepted", Date.now());
      state.event({ commandId: id, type: "command.completed" });
      state.close();
      state = new AgentState(path);
      expect(state.events()).toHaveLength(1);
      expect(
        state.db.prepare("SELECT state FROM commands WHERE id=?").get(id),
      ).toEqual({ state: "accepted" });
      state.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("keeps local runner reservations when broker cleanup cannot be confirmed", async () => {
    const state = new AgentState(":memory:"),
      id = randomUUID(),
      name = "personal-ci-1-personal-ci-arm64-aaaaaaaaaaaa";
    state.db
      .prepare("INSERT INTO commands VALUES(?,?,?,?)")
      .run(id, "fingerprint", "completed", Date.now());
    state.db
      .prepare("INSERT INTO runners VALUES(?,?,?,?,?,?,?)")
      .run(name, id, 1.5, 2048, 8, Date.now() - 1000, "running");
    const broker = {
      call: async () => {
        throw new Error("Broker unavailable");
      },
      list: async () => [],
    } as unknown as Broker;
    const worker = new Worker(randomUUID(), config(), state, broker, ".");
    await expect(worker.enforceDeadlines()).rejects.toThrow();
    expect(state.runners()).toHaveLength(1);
    expect(state.events()).toHaveLength(0);
    state.close();
  });
  it("rejects arbitrary shell operations and unknown properties", () => {
    expect(
      commandSchema.safeParse({
        version: 1,
        id: randomUUID(),
        serverId: randomUUID(),
        generation: 1,
        expiresAt: Date.now() + 60000,
        payload: { type: "SHELL", command: "whoami" },
      }).success,
    ).toBe(false);
    expect(
      compatible(
        ["self-hosted", "linux", "personal-ci", "node", "x64"],
        "node",
        "arm64",
      ),
    ).toBe(false);
    expect(
      compatible(
        ["self-hosted", "linux", "personal-ci", "node"],
        "node",
        "arm64",
      ),
    ).toBe(true);
  });
  it("authenticates encrypted command data and securely verifies passwords", async () => {
    const c = cipher("12".repeat(32)),
      value = c.seal({ jit: "secret" });
    expect(value).not.toContain("secret");
    expect(c.open(value)).toEqual({ jit: "secret" });
    expect(() => cipher("13".repeat(32)).open(value)).toThrow();
    const h = await passwordHash("long administrator password");
    expect(await verifyPassword("long administrator password", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
  it("deduplicates commands, rejects other server identities and fences stale generations", async () => {
    const state = new AgentState(":memory:"),
      id = randomUUID();
    let calls = 0;
    const broker = {
      call: async () => {
        calls++;
      },
      list: async () => [],
    } as unknown as Broker;
    const worker = new Worker(id, config(), state, broker, ".");
    const command = {
      version: 1,
      id: randomUUID(),
      serverId: id,
      generation: 2,
      expiresAt: Date.now() + 60000,
      payload: { type: "RUN_DIAGNOSTICS" },
    };
    await worker.execute(command);
    await worker.execute(command);
    expect(calls).toBe(1);
    await expect(
      worker.execute({ ...command, id: randomUUID(), serverId: randomUUID() }),
    ).rejects.toThrow("another server");
    await expect(
      worker.execute({ ...command, id: randomUUID(), generation: 1 }),
    ).rejects.toThrow("Stale");
    await expect(
      worker.execute({
        ...command,
        id: randomUUID(),
        expiresAt: Date.now() - 1,
      }),
    ).rejects.toThrow("expired");
    state.close();
  });
  it("retains unacknowledged events and removes only acknowledged IDs", () => {
    const state = new AgentState(":memory:");
    state.event({ type: "command.completed", commandId: randomUUID() });
    state.event({ type: "command.failed", commandId: randomUUID() });
    const events = state.events();
    state.ack([events[0]!.id]);
    expect(state.events()).toHaveLength(1);
    state.close();
  });
  it("fails closed for stale security and caps small native workers", () => {
    const cap = {
      architecture: "arm64" as const,
      cpu: 2,
      memoryMb: 12288,
      availableMemoryMb: 10000,
      diskGb: 100,
      cpuPercent: 1,
      memoryPercent: 20,
      pressure: false,
      linux: true,
      cgroupV2: true,
      verified: true,
      images: [],
    };
    const cfg = {
      maximum: 4,
      reserveCpu: 0.5,
      reserveMemoryMb: 1536,
      minimumFreeDiskGb: 15,
      maxCpuPercent: 85,
      maxMemoryPercent: 80,
    };
    const used = { count: 0, cpu: 0, memoryMb: 0, diskGb: 0 },
      job = { cpu: 1.5, memoryMb: 4096, diskGb: 8 };
    expect(fits(cap, cfg, used, job)).toBe(true);
    expect(fits({ ...cap, verified: false }, cfg, used, job)).toBe(false);
    expect(fits(cap, cfg, { ...used, count: 1 }, job)).toBe(false);
  });
});
