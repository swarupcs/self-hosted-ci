import { describe, expect, it } from "vitest";
import type { HostResources } from "../../packages/shared/src/index.js";
import {
  resourceAdmission,
  resourcePolicySchema,
} from "../../apps/api/src/resource-policy.js";

const now = 1_800_000_000_000;
const sample: HostResources = {
  sampledAt: now - 1000,
  logicalCpus: 6,
  load: [1, 1, 1],
  memory: {
    total: 16 * 1024 ** 3,
    available: 8 * 1024 ** 3,
    cached: 0,
    buffers: 0,
    reclaimable: 0,
  },
  swap: {
    total: 5 * 1024 ** 3,
    free: 0,
    inPagesPerSecond: 0,
    outPagesPerSecond: 0,
  },
  pressure: {},
  disk: {
    total: 2000,
    free: 1000,
    available: 500,
    inodes: 1000,
    freeInodes: 90,
  },
};
const base = {
  now,
  limit: 4,
  used: { count: 2, cpu: 2, memoryMb: 2048 },
  request: { cpu: 1, memoryMb: 1024 },
  availableMemoryMb: 8192,
  current: sample,
  policy: resourcePolicySchema.parse({ mode: "adaptive" }),
};

describe("worker admission policy", () => {
  it("holds fixed hard caps and minimum infrastructure reserves", () => {
    const fixed = (values: object) => resourcePolicySchema.parse(values);
    expect(
      resourceAdmission({ ...base, policy: fixed({ maxCiCpu: 2.5 }) }),
    ).toMatch(/CPU limit/);
    expect(
      resourceAdmission({ ...base, policy: fixed({ maxCiMemoryMb: 3000 }) }),
    ).toMatch(/memory limit/);
    expect(
      resourceAdmission({
        ...base,
        policy: fixed({ minimumAvailableMemoryMb: 8000 }),
      }),
    ).toMatch(/memory floor/);
    expect(
      resourceAdmission({ ...base, policy: fixed({ minimumFreeInodes: 100 }) }),
    ).toMatch(/inode floor/);
  });

  it("reduces concurrency only for a sustained common pressure signal", () => {
    const current = { ...sample, pressure: { memory: 20 } };
    const old = { ...current, sampledAt: now - 60_000 };
    expect(resourceAdmission({ ...base, current })).toBeUndefined();
    expect(
      resourceAdmission({
        ...base,
        current,
        prior: { ...old, pressure: { cpu: 20 } },
      }),
    ).toBeUndefined();
    expect(resourceAdmission({ ...base, current, prior: old })).toMatch(
      /adaptive concurrency/,
    );
    expect(
      resourceAdmission({
        ...base,
        current,
        prior: old,
        used: { ...base.used, count: 1 },
      }),
    ).toBeUndefined();
  });

  it("allows full inactive swap and rejects only stale adaptive telemetry", () => {
    const old = { ...sample, sampledAt: now - 120_000 };
    expect(resourceAdmission({ ...base, prior: old })).toBeUndefined();
    expect(resourceAdmission({ ...base, current: old })).toMatch(
      /fresh worker resource/,
    );
    expect(
      resourceAdmission({
        ...base,
        current: old,
        policy: resourcePolicySchema.parse({}),
      }),
    ).toBeUndefined();
  });
});
