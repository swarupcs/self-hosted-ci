import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { Broker } from "../../src/runtime/broker.client.js";
import { serveBroker } from "../../src/runtime/broker.server.js";
import { Docker } from "../../src/runtime/docker.adapter.js";
import {
  dockerSocketIdentity,
  parseAttestation,
  RuntimeError,
} from "../../src/runtime/readiness.js";
import { config } from "../fixtures.js";

function attestation(
  bootId: string,
  dockerHost: string,
  socketIdentity: string,
) {
  const hash = "a".repeat(64);
  return {
    version: 3,
    bootId,
    dockerHost,
    socketIdentity,
    verifiedAt: 1000,
    checkedAt: 1020,
    enforcement: true,
    network: true,
    runnerDns: ["1.1.1.1"],
    networkFingerprint: hash,
    networkInputs: { firewall: hash, dns: hash, routes: hash, addresses: hash },
  };
}

it("rejects old, cross-boot, malformed and stale attestations", () => {
  const bootId = randomUUID();
  const dockerHost = "unix:///run/user/9001/docker.sock";
  const identity = () => "8:39056:1766010000000000000";
  const proof = attestation(bootId, dockerHost, identity());
  expect(parseAttestation(proof, bootId, dockerHost, 1030, identity)).toEqual(
    proof,
  );
  expect(() =>
    parseAttestation(
      { ...proof, version: 2 },
      bootId,
      dockerHost,
      1030,
      identity,
    ),
  ).toThrow("VERIFICATION_SCHEMA_UNSUPPORTED");
  expect(() =>
    parseAttestation(proof, randomUUID(), dockerHost, 1030, identity),
  ).toThrow("VERIFICATION_RECORD_INVALID");
  expect(() =>
    parseAttestation(
      { ...proof, checkedAt: 1001.5 },
      bootId,
      dockerHost,
      1030,
      identity,
    ),
  ).toThrow("VERIFICATION_RECORD_INVALID");
  expect(() =>
    parseAttestation(proof, bootId, dockerHost, 1140, identity),
  ).toThrow("VERIFICATION_RECORD_EXPIRED");
});

it.skipIf(process.platform !== "linux")(
  "rejects a replacement Unix socket at the exact same path until it is verified",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "ci-socket-"));
    const path = join(directory, "docker.sock");
    const host = "unix://" + path;
    const boot = randomUUID();
    const listener = createServer();
    const listen = () =>
      new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(path, () => {
          listener.off("error", reject);
          resolve();
        });
      });
    const close = () =>
      new Promise<void>((resolve) => listener.close(() => resolve()));
    try {
      await listen();
      const proof = attestation(boot, host, dockerSocketIdentity(host));
      expect(parseAttestation(proof, boot, host, 1030)).toEqual(proof);
      await close();
      expect(() => parseAttestation(proof, boot, host, 1030)).toThrow(
        "ROOTLESS_DOCKER_UNAVAILABLE",
      );
      await listen();
      const replacement = dockerSocketIdentity(host);
      expect(replacement).not.toBe(proof.socketIdentity);
      expect(() => parseAttestation(proof, boot, host, 1030)).toThrow(
        "VERIFICATION_RECORD_INVALID",
      );
      expect(
        parseAttestation(
          { ...proof, socketIdentity: replacement },
          boot,
          host,
          1030,
        ).socketIdentity,
      ).toBe(replacement);
    } finally {
      if (listener.listening) await close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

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
