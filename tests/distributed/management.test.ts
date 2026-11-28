import { it, expect } from "vitest";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import { config } from "../fixtures.js";
import { managementDocument } from "../../src/runtime/management.schema.js";
import { validateManagement } from "../../src/runtime/management.js";
import { verifyWebhook, csrfToken } from "../../apps/api/src/auth.js";
import { validateRestoreTarget } from "../../apps/api/src/backups.js";
it("validates signed policies against server identity, architecture, image repositories and host ceilings", () => {
  const keys = generateKeyPairSync("ed25519"),
    base = config(),
    serverId = randomUUID(),
    trust = {
      serverId,
      publicKey: keys.publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      imageRepositories: [base.profiles.node!.image.split("@")[0]!],
    },
    d = managementDocument.parse({
      version: 1,
      serverId,
      architecture: "arm64",
      profiles: { node: base.profiles.node },
      resources: base.resources,
      maximum: base.scheduler.maximum,
    });
  const envelope = (document: typeof d) => ({
    document,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(document)),
      keys.privateKey,
    ).toString("base64"),
  });
  expect(
    validateManagement(envelope(d), trust, base, "arm64").document.version,
  ).toBe(1);
  expect(() =>
    validateManagement(
      envelope(d),
      { ...trust, serverId: randomUUID() },
      base,
      "arm64",
    ),
  ).toThrow();
  expect(() => validateManagement(envelope(d), trust, base, "amd64")).toThrow();
  expect(() =>
    validateManagement(
      envelope({ ...d, maximum: base.scheduler.maximum + 1 }),
      trust,
      base,
      "arm64",
    ),
  ).toThrow("safety");
  expect(() =>
    validateManagement(
      envelope({ ...d, resources: { ...d.resources, reserve_cpu: 0.25 } }),
      trust,
      base,
      "arm64",
    ),
  ).toThrow("safety");
  const malicious = {
    ...d,
    profiles: {
      node: {
        ...d.profiles.node!,
        image: "ghcr.io/attacker/runner@sha256:" + "a".repeat(64),
      },
    },
  };
  expect(() =>
    validateManagement(envelope(malicious), trust, base, "arm64"),
  ).toThrow("safety");
  expect(() =>
    validateManagement(
      { ...envelope(d), document: { ...d, version: 2 } },
      trust,
      base,
      "arm64",
    ),
  ).toThrow("signature");
});
it("rejects malformed webhook signatures and production restore targets", () => {
  expect(
    verifyWebhook(Buffer.from("{}"), "sha256=not-valid", "private-test-secret"),
  ).toBe(false);
  expect(csrfToken("session", "key")).toBe(csrfToken("session", "key"));
  expect(csrfToken("different", "key")).not.toBe(csrfToken("session", "key"));
  expect(() =>
    validateRestoreTarget(
      "postgresql://localhost/ci",
      "postgresql://localhost/ci",
    ),
  ).toThrow();
  expect(() =>
    validateRestoreTarget(
      "postgresql://localhost/ci",
      "postgresql://localhost/production",
    ),
  ).toThrow();
  expect(() =>
    validateRestoreTarget(
      "postgresql://localhost/ci",
      "postgresql://localhost/ci_restore_test",
    ),
  ).not.toThrow();
});
