import { describe, it, expect, vi } from "vitest";
import { createHmac, randomUUID, generateKeyPairSync, sign } from "node:crypto";
import {
  inspectWorkflowFile,
  onboardingSnippet,
} from "../../apps/api/src/inventory.js";
import {
  signNotification,
  notificationTarget,
} from "../../apps/api/src/maintenance.js";
import { permissionGaps } from "../../apps/api/src/actions.js";
import { signS3, s3Target } from "../../apps/api/src/s3.js";
import { openapi } from "../../apps/api/src/openapi.js";
import { eligibilityReasons } from "../../apps/api/src/github.js";
import {
  commandSchema,
  commandTypes,
} from "../../packages/shared/src/index.js";
import { AgentState } from "../../apps/agent/src/state.js";
import { Worker } from "../../apps/agent/src/worker.js";
import { config } from "../fixtures.js";
import type { Broker } from "../../src/runtime/broker.client.js";

describe("workflow onboarding inspection", () => {
  it("reports triggers, unsafe events, legacy labels and unsupported platforms", () => {
    const report = inspectWorkflowFile(`on: [push, pull_request_target]
jobs:
  legacy:
    runs-on: [self-hosted, linux, existing-runner]
    steps: [{run: pnpm test}]
  mac:
    runs-on: macos-latest
  docker:
    runs-on: [self-hosted, linux, personal-ci, node]
    steps: [{run: docker build .}]
  ok:
    runs-on: [self-hosted, linux, personal-ci, playwright]
`);
    expect(report.triggers).toEqual(["push", "pull_request_target"]);
    expect(report.warnings[0]).toMatch(/pull_request_target/);
    expect(report.jobs[0]!.runner).toBe("legacy-self-hosted");
    expect(report.jobs[1]!.reasons.join()).toMatch(/macOS/);
    expect(report.jobs[1]!.runner).toBe("github-hosted");
    expect(report.jobs[2]!.reasons.join()).toMatch(/Docker/);
    expect(report.jobs[3]!.status).toBe("labels-compatible");
    expect(onboardingSnippet("node")).toBe(
      "runs-on: [self-hosted, linux, personal-ci, node]",
    );
  });
  it("rejects oversized workflow files", () => {
    expect(() => inspectWorkflowFile("x".repeat(1024 * 1024 + 1))).toThrow();
  });
});
describe("repository eligibility", () => {
  const base = {
    private: true,
    fork: false,
    archived: false,
    disabled: false,
    name: "app",
    owner: { login: "Owner" },
  };
  it("accepts only private, owned, active, non-fork repositories and excludes the control plane", () => {
    expect(eligibilityReasons(base, "owner")).toEqual([]);
    expect(
      eligibilityReasons({ ...base, private: false }, "owner"),
    ).toHaveLength(1);
    expect(
      eligibilityReasons({ ...base, fork: true, archived: true }, "owner"),
    ).toHaveLength(2);
    expect(
      eligibilityReasons({ ...base, owner: { login: "other" } }, "owner")[0],
    ).toMatch(/another account/);
    expect(
      eligibilityReasons(
        { ...base, name: "self-hosted-ci" },
        "owner",
        "self-hosted-ci",
      )[0],
    ).toMatch(/control-plane/);
  });
});
describe("notification signing and destinations", () => {
  it("signs timestamped bodies and rejects insecure destinations", () => {
    const sig = signNotification('{"a":1}', "secret", 100);
    expect(sig).toBe(
      "sha256=" +
        createHmac("sha256", "secret").update('100.{"a":1}').digest("hex"),
    );
    expect(() => notificationTarget("http://example.com/hook")).toThrow();
    expect(() =>
      notificationTarget("https://user:pass@example.com/hook"),
    ).toThrow();
    expect(notificationTarget("https://example.com/hook")?.hostname).toBe(
      "example.com",
    );
    expect(notificationTarget("")).toBeNull();
  });
});
describe("GitHub App permission gaps", () => {
  it("identifies operations that need additional permissions", () => {
    expect(permissionGaps(null)).toBeNull();
    const gaps = permissionGaps({
      actions: "read",
      administration: "write",
      metadata: "read",
    })!.map((g) => g.operation);
    expect(gaps).toContain("dispatch");
    expect(gaps).toContain("inspect");
    expect(gaps).not.toContain("monitor");
    expect(
      permissionGaps({
        actions: "write",
        administration: "write",
        contents: "read",
      }),
    ).toEqual([]);
  });
});
describe("S3-compatible off-host storage signing", () => {
  it("requires HTTPS and credentials and produces a stable SigV4 header", () => {
    expect(s3Target({})).toBeNull();
    expect(() =>
      s3Target({
        BACKUP_S3_BUCKET: "bucket",
        BACKUP_S3_ENDPOINT: "http://minio:9000",
        BACKUP_S3_ACCESS_KEY_ID: "a",
        BACKUP_S3_SECRET_ACCESS_KEY: "b",
      }),
    ).toThrow();
    const t = s3Target({
      BACKUP_S3_BUCKET: "ci-backups",
      BACKUP_S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
      BACKUP_S3_ACCESS_KEY_ID: "AKID",
      BACKUP_S3_SECRET_ACCESS_KEY: "secret",
      BACKUP_S3_REGION: "auto",
    })!;
    const at = new Date("2026-01-02T03:04:05Z");
    const one = signS3(t, "PUT", "self-hosted-ci/x.dump.enc", "e3b0", at),
      two = signS3(t, "PUT", "self-hosted-ci/x.dump.enc", "e3b0", at);
    expect(one.headers.authorization).toBe(two.headers.authorization);
    expect(one.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/20260102\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
    );
    expect(one.canonical.split("\n")).toEqual([
      "PUT",
      "/ci-backups/self-hosted-ci/x.dump.enc",
      "",
      "host:account.r2.cloudflarestorage.com",
      "x-amz-content-sha256:e3b0",
      "x-amz-date:20260102T030405Z",
      "",
      "host;x-amz-content-sha256;x-amz-date",
      "e3b0",
    ]);
    expect(one.url).toBe(
      "https://account.r2.cloudflarestorage.com/ci-backups/self-hosted-ci/x.dump.enc",
    );
  });
});
describe("OpenAPI document", () => {
  it("documents agent and administrator authentication separately", () => {
    const doc = openapi();
    expect(doc.paths["/api/v1/agent/heartbeat"]!.post).toMatchObject({
      security: [{ agentBearer: [] }],
    });
    expect(doc.paths["/api/v1/switches/{id}/force"]!.post).toMatchObject({
      "x-recent-authentication": true,
    });
    expect(Object.keys(doc.paths).length).toBeGreaterThan(60);
  });
});
describe("agent command allowlist and local scheduling gate", () => {
  const serverId = randomUUID();
  const command = (payload: unknown) => ({
    version: 1,
    id: randomUUID(),
    serverId,
    generation: 1,
    expiresAt: Date.now() + 60000,
    payload,
  });
  it("accepts only allowlisted command types", () => {
    for (const type of ["PAUSE_SCHEDULING", "DRAIN", "RESUME"])
      expect(commandSchema.safeParse(command({ type })).success).toBe(true);
    expect(
      commandSchema.safeParse(command({ type: "RUN_SHELL", script: "id" }))
        .success,
    ).toBe(false);
    expect(commandTypes).toContain("PREPARE_UPGRADE");
  });
  const broker = () =>
    ({
      call: vi.fn(async () => ({ verified: true })),
      list: async () => [],
    }) as unknown as Broker;
  it("persists pause and drain locally and rejects provisioning until resumed", async () => {
    const state = new AgentState(":memory:"),
      b = broker(),
      worker = new Worker(serverId, config(), state, b, ".");
    const p = config().profiles.node!;
    const provision = () =>
      command({
        type: "PROVISION_RUNNER",
        name: "personal-ci-1-personal-ci-amd64-aaaaaaaaaaaa",
        profile: "node",
        cpu: p.cpu,
        memoryMb: p.memory_mb,
        diskGb: p.disk_gb,
        low: false,
        jit: "abcdefghijklmnop",
        timeoutMinutes: p.timeout_minutes,
        image: p.image,
      });
    await worker.execute(command({ type: "DRAIN" }));
    expect(worker.scheduling()).toBe("draining");
    await worker.execute(provision());
    expect(state.events().some((e) => e.type === "command.failed")).toBe(true);
    expect(
      (b.call as ReturnType<typeof vi.fn>).mock.calls.some(
        (c) => (c[0] as { op: string }).op === "create",
      ),
    ).toBe(false);
    await worker.execute(command({ type: "RESUME" }));
    expect(worker.scheduling()).toBe("enabled");
    expect(worker.agentReport()).toEqual({
      scheduling: "enabled",
      upgrade: null,
    });
    state.close();
  });
  it("stages upgrades only on a paused idle worker and records the outcome", async () => {
    const keys = generateKeyPairSync("ed25519");
    const document = {
      id: randomUUID(),
      version: "1.2.3",
      sequence: 1,
      architecture: "amd64" as const,
      sha256: "a".repeat(64),
      artifactUrl:
        "https://github.com/o/r/releases/download/v1.2.3/agent.tar.gz",
    };
    const release = {
      document,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(document)),
        keys.privateKey,
      ).toString("base64"),
    };
    const state = new AgentState(":memory:"),
      staged = vi.fn(async () => ({ id: document.id, version: "1.2.3" })),
      worker = new Worker(serverId, config(), state, broker(), ".", staged);
    await worker.execute(command({ type: "PREPARE_UPGRADE", release }));
    expect(staged).not.toHaveBeenCalled();
    await worker.execute(command({ type: "PAUSE_SCHEDULING" }));
    await worker.execute(command({ type: "PREPARE_UPGRADE", release }));
    expect(staged).toHaveBeenCalledOnce();
    expect(worker.agentReport().upgrade).toEqual({
      id: document.id,
      version: "1.2.3",
      state: "staged",
    });
    state.close();
  });
});
