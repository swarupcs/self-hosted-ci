import { describe, it, expect, vi } from "vitest";
import { Store } from "../../src/database/client.js";
import { Manager } from "../../src/scheduler/scheduler.service.js";
import type { GitHub } from "../../src/github/github.client.js";
import type { Broker } from "../../src/runtime/broker.client.js";
import { config, lowResource } from "../fixtures.js";
function setup() {
  const c = config();
  const s = new Store(":memory:");
  s.setState("paused", "false");
  s.db
    .prepare(
      "INSERT INTO repositories(id,name,eligible) VALUES (1,?,1),(2,?,1)",
    )
    .run("app", "other");
  s.db
    .prepare(
      "INSERT INTO jobs VALUES (1,1,1,'queued','node',NULL,1,1),(2,2,2,'queued','node',NULL,2,2)",
    )
    .run();
  const github = {
    jit: vi.fn().mockResolvedValue({
      runner: { id: 10 },
      encoded_jit_config: "abcdefghijklmnop",
    }),
    runners: vi.fn().mockResolvedValue([]),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const broker = {
    call: vi.fn().mockResolvedValue("container-id"),
    list: vi.fn().mockResolvedValue([]),
  };
  return {
    s,
    c,
    github,
    broker,
    m: new Manager(
      c,
      s,
      github as unknown as GitHub,
      broker as unknown as Broker,
      ".",
    ),
  };
}
describe("demand and failure recovery", () => {
  it("does not starve a third repository behind two continuous queues", async () => {
    const { s, m } = setup();
    s.db
      .prepare("INSERT INTO repositories(id,name,eligible) VALUES (3,?,1)")
      .run("third");
    s.db
      .prepare("INSERT INTO jobs VALUES (3,3,3,'queued','node',NULL,3,3)")
      .run();
    try {
      const served: number[] = [];
      for (let i = 0; i < 3; i++) {
        await m.schedule(lowResource);
        const r = s.active()[0]!;
        served.push(r.repoId);
        s.release(r.name, "destroyed");
      }
      expect(served).toEqual([1, 2, 3]);
    } finally {
      s.close();
    }
  });
  it("creates a single low-resource runner without storing its secret", async () => {
    const { s, m, github, broker } = setup();
    try {
      await m.schedule(lowResource);
      expect(s.active()).toHaveLength(1);
      expect(github.jit).toHaveBeenCalledTimes(1);
      expect(broker.call.mock.calls[1]?.[0]).toMatchObject({
        op: "start",
        jit: "abcdefghijklmnop",
      });
      expect(
        JSON.stringify(s.db.prepare("SELECT * FROM runners").all()),
      ).not.toContain("abcdefghijklmnop");
      await m.schedule(lowResource);
      expect(github.jit).toHaveBeenCalledTimes(1);
    } finally {
      s.close();
    }
  });
  it("pauses under pressure and honors administrative pause", async () => {
    const { s, m, github } = setup();
    try {
      await m.schedule({ ...lowResource, pressure: true });
      s.setState("paused", "true");
      await m.schedule(lowResource);
      expect(github.jit).not.toHaveBeenCalled();
    } finally {
      s.close();
    }
  });
  it("gives the next repository a turn after a runner exits", async () => {
    const { s, m } = setup();
    try {
      await m.schedule(lowResource);
      s.release(s.active()[0]!.name, "destroyed");
      await m.schedule(lowResource);
      expect(s.active()[0]?.repoId).toBe(2);
    } finally {
      s.close();
    }
  });
  it("keeps capacity reserved if container destruction cannot be confirmed", async () => {
    const { s, m, broker } = setup();
    try {
      await m.schedule(lowResource);
      const r = s.active()[0]!;
      broker.list.mockResolvedValue([{ name: r.name, running: true }]);
      broker.call.mockRejectedValue(new Error("runtime down"));
      await expect(m.cleanup(r)).rejects.toThrow();
      expect(s.active()[0]?.status).toBe("terminating");
      expect(s.db.prepare("SELECT * FROM reservations").all()).toHaveLength(1);
    } finally {
      s.close();
    }
  });
  it("removes expired containers even when GitHub is unavailable", async () => {
    const { s, m, github, broker } = setup();
    try {
      await m.schedule(lowResource);
      const r = s.active()[0]!;
      s.db.prepare("UPDATE runners SET created=?").run(Date.now() - 7200000);
      broker.list.mockResolvedValue([{ name: r.name, running: true }]);
      github.runners.mockRejectedValue(new Error("API unavailable"));
      await m.reconcile();
      expect(broker.call).toHaveBeenCalledWith({ op: "remove", name: r.name });
      expect(s.active()).toHaveLength(0);
      const key = `cleanup:${r.name}`;
      const pending = JSON.parse(s.state(key)!);
      expect(pending.attempt).toBe(1);
      s.setState(key, JSON.stringify({ ...pending, after: 0 }));
      github.runners.mockResolvedValue([{ name: r.name, id: 123 }]);
      await m.retryRemoteCleanup();
      expect(github.remove).toHaveBeenCalledWith("app", 123, 1);
      expect(s.state(key)).toBeUndefined();
    } finally {
      s.close();
    }
  });
  it("retains a reservation only until an inaccessible repo's container is removed", async () => {
    const { s, m, github, broker } = setup();
    try {
      await m.schedule(lowResource);
      const r = s.active()[0]!;
      broker.list.mockResolvedValue([{ name: r.name, running: true }]);
      github.runners.mockRejectedValue(
        Object.assign(new Error("Gone"), { status: 404 }),
      );
      await m.reconcile();
      expect(broker.call).toHaveBeenCalledWith({ op: "remove", name: r.name });
      expect(s.active()).toHaveLength(0);
    } finally {
      s.close();
    }
  });
  it("stops reserving capacity if paused during provisioning", async () => {
    const { s, m, github } = setup();
    try {
      github.jit.mockImplementationOnce(async () => {
        s.setState("paused", "true");
        return { runner: { id: 10 }, encoded_jit_config: "abcdefghijklmnop" };
      });
      await m.schedule({ ...lowResource, cpu: 6 });
      expect(github.jit).toHaveBeenCalledTimes(1);
      expect(s.active()).toHaveLength(1);
    } finally {
      s.close();
    }
  });
  it("rolls back failed JIT registration and applies bounded backoff", async () => {
    const { s, m, github } = setup();
    try {
      github.jit.mockRejectedValue(new Error("unavailable"));
      await m.schedule(lowResource);
      expect(s.active()).toHaveLength(0);
      expect(JSON.parse(s.state("failure:1:node")!)).toMatchObject({
        count: 1,
      });
      expect(s.db.prepare("SELECT * FROM reservations").all()).toHaveLength(0);
    } finally {
      s.close();
    }
  });
  it("reconciles a container created before its ID was persisted", async () => {
    const { s, m, broker } = setup();
    try {
      await m.schedule(lowResource);
      const r = s.active()[0]!;
      s.patch(r.name, { containerId: null });
      s.db.prepare("UPDATE runners SET created=?").run(Date.now() - 30000);
      broker.list.mockResolvedValue([
        { name: r.name, running: false, exitCode: 0, oom: false },
      ]);
      await m.reconcile();
      expect(broker.call).toHaveBeenCalledWith({ op: "remove", name: r.name });
      expect(s.active()).toHaveLength(0);
    } finally {
      s.close();
    }
  });
});
