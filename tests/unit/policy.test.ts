import { describe, it, expect } from "vitest";
import { config, lowResource } from "../fixtures.js";
import {
  architecture,
  effectiveCpu,
  effectiveMemory,
  capacity,
} from "../../src/hardware/hardware.service.js";
import {
  eligible,
  matchProfile,
  trustedRun,
} from "../../src/security/repository-policy.js";
import { configSchema } from "../../src/config/config.schema.js";
import { requestSchema } from "../../src/runtime/broker.schema.js";
describe("hardware and budgets", () => {
  it("maps both native architectures and rejects unsupported hosts", () => {
    expect(architecture("x64")).toBe("amd64");
    expect(architecture("arm64")).toBe("arm64");
    expect(() => architecture("ia32")).toThrow();
  });
  it("honors fractional cgroup CPU quotas", () => {
    expect(effectiveCpu(6, "150000 100000")).toBe(1.5);
    expect(effectiveCpu(2, "max 100000")).toBe(2);
  });
  it("honors memory quotas without increasing physical capacity", () => {
    expect(effectiveMemory(12, "8")).toBe(8);
    expect(effectiveMemory(12, "max")).toBe(12);
    expect(effectiveMemory(12, "24")).toBe(12);
  });
  it("limits a low-resource host to one runner and 1.5 CPUs", () => {
    expect(capacity(config(), lowResource)).toMatchObject({
      low: true,
      maximum: 1,
      cpu: 1.5,
      memoryMb: 10752,
    });
  });
  it("allows three runners on a larger host", () => {
    expect(
      capacity(config(), { ...lowResource, cpu: 6, memoryMb: 16384 }),
    ).toMatchObject({ low: false, maximum: 3, cpu: 5.5 });
  });
});
describe("trust and routing", () => {
  const repo = {
    id: 1,
    name: "app",
    owner: { login: "your-github-username" },
    private: true,
    archived: false,
    disabled: false,
    fork: false,
  };
  it("admits only explicitly trusted private owner repositories", () => {
    expect(eligible(config(), repo)).toBe(true);
    expect(eligible(config(), { ...repo, name: "new" })).toBe(false);
  });
  it.each([
    { private: false },
    { archived: true },
    { disabled: true },
    { fork: true },
    { owner: { login: "someone" } },
  ])("rejects unsafe repositories: %j", (patch) =>
    expect(eligible(config(), { ...repo, ...patch })).toBe(false),
  );
  it("requires trusted event, branch and source repository", () => {
    const run = {
      event: "push",
      head_branch: "main",
      head_repository: { id: 1 },
    };
    expect(trustedRun(config(), run, 1)).toBe(true);
    expect(
      trustedRun(config(), { ...run, event: "pull_request_target" }, 1),
    ).toBe(false);
    expect(trustedRun(config(), { ...run, head_branch: "feature" }, 1)).toBe(
      false,
    );
    expect(trustedRun(config(), run, 2)).toBe(false);
  });
  it("matches every requested label and honors native architecture", () => {
    const labels = ["self-hosted", "Linux", "personal-ci", "node"];
    expect(matchProfile(config(), labels, "arm64")).toBe("node");
    expect(matchProfile(config(), [...labels, "X64"], "arm64")).toBeUndefined();
    expect(
      matchProfile(config(), [...labels, "docker"], "amd64"),
    ).toBeUndefined();
    expect(matchProfile(config(), ["ubuntu-latest"], "amd64")).toBeUndefined();
  });
});
describe("configuration and broker boundary", () => {
  it("rejects unknown and misleading security settings", () =>
    expect(() =>
      configSchema.parse({
        ...config(),
        security: { ...config().security, privileged: true },
      }),
    ).toThrow());
  it("rejects mutable image tags", () => {
    const c = config();
    c.profiles.node!.image = "personal-ci/node:latest";
    expect(() => configSchema.parse(c)).toThrow();
  });
  it("rejects arbitrary Docker flags, mounts and commands", () => {
    expect(
      requestSchema.safeParse({
        op: "create",
        name: "../../x",
        privileged: true,
      }).success,
    ).toBe(false);
    expect(
      requestSchema.safeParse({ op: "list", command: "rm -rf /" }).success,
    ).toBe(false);
  });
  it("rejects newline injection into credential delivery", () =>
    expect(
      requestSchema.safeParse({
        op: "start",
        name: "personal-ci-1-personal-ci-arm64-abcdef123456",
        jit: "abcdefghijk\ncommand",
      }).success,
    ).toBe(false));
});
