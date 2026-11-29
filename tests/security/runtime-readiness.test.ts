import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../../src/runtime/broker.client.js";
import { serveBroker } from "../../src/runtime/broker.server.js";
import { Docker } from "../../src/runtime/docker.adapter.js";
import { parseAttestation, RuntimeError } from "../../src/runtime/readiness.js";
import { config } from "../fixtures.js";

it("rejects old, cross-boot, malformed and stale attestations", () => {
  const bootId = randomUUID();
  const dockerHost = "unix:///run/user/9001/docker.sock";
  const hash = "a".repeat(64);
  const proof = {
    version: 2,
    bootId,
    dockerHost,
    verifiedAt: 1000,
    checkedAt: 1020,
    enforcement: true,
    network: true,
    runnerDns: ["1.1.1.1"],
    networkFingerprint: hash,
    networkInputs: { firewall: hash, dns: hash, routes: hash, addresses: hash },
  };
  expect(parseAttestation(proof, bootId, dockerHost, 1030)).toEqual(proof);
  expect(() =>
    parseAttestation({ ...proof, version: 1 }, bootId, dockerHost, 1030),
  ).toThrow("VERIFICATION_SCHEMA_UNSUPPORTED");
  expect(() => parseAttestation(proof, randomUUID(), dockerHost, 1030)).toThrow(
    "VERIFICATION_RECORD_INVALID",
  );
  expect(() =>
    parseAttestation({ ...proof, checkedAt: 1001.5 }, bootId, dockerHost, 1030),
  ).toThrow("VERIFICATION_RECORD_INVALID");
  expect(() => parseAttestation(proof, bootId, dockerHost, 1140)).toThrow(
    "VERIFICATION_RECORD_EXPIRED",
  );
});

it.skipIf(process.platform === "win32")(
  "keeps a restricted broker responsive while verification is missing",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-runtime-"));
    const c = config();
    c.runtime.socket = join(dir, "broker.sock");
    const doctor = vi
      .spyOn(Docker.prototype, "doctor")
      .mockRejectedValue(new RuntimeError("VERIFICATION_RECORD_MISSING"));
    const server = await serveBroker(c);
    const client = new Broker(c.runtime.socket);
    try {
      await expect(client.call({ op: "status" }, 1000)).resolves.toBe(true);
      await expect(client.call({ op: "doctor" }, 1000)).rejects.toMatchObject({
        code: "VERIFICATION_RECORD_MISSING",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      doctor.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
