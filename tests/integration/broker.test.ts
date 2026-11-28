import { it, expect, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveBroker } from "../../src/runtime/broker.server.js";
import { Broker } from "../../src/runtime/broker.client.js";
import { Docker } from "../../src/runtime/docker.adapter.js";
import { config } from "../fixtures.js";
it.skipIf(process.platform !== "linux")(
  "enforces schema and permissions across a real Unix socket",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-broker-"));
    const c = config();
    c.runtime.socket = join(dir, "broker.sock");
    const doctor = vi.spyOn(Docker.prototype, "doctor").mockResolvedValue({
      rootless: true,
      cgroupV2: true,
      verified: true,
      runnerDns: ["1.1.1.1"],
    });
    const list = vi.spyOn(Docker.prototype, "list").mockResolvedValue([]);
    const server = await serveBroker(c);
    try {
      expect(statSync(c.runtime.socket).mode & 0o777).toBe(0o660);
      const client = new Broker(c.runtime.socket);
      expect(await client.list()).toEqual([]);
      await expect(
        client.call({ op: "list", command: "arbitrary shell" } as any),
      ).rejects.toThrow("rejected");
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      doctor.mockRestore();
      list.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "refuses a socket in a writable shared directory",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-broker-shared-"));
    try {
      chmodSync(dir, 0o770);
      const c = config();
      c.runtime.socket = join(dir, "broker.sock");
      await expect(serveBroker(c)).rejects.toThrow("non-group-writable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
