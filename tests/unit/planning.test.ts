import { expect, it } from "vitest";
import { replaySchedule } from "../../apps/api/src/planning.js";
import {
  policySchema,
  schedulerSettingsSchema,
  serverConfigSchema,
  capabilitiesSchema,
} from "../../packages/shared/src/index.js";

it("replays queue wait and keeps a dedicated placement inside repository constraints", () => {
  const image = "ghcr.io/example/runner@sha256:" + "a".repeat(64);
  const capacity = capabilitiesSchema.parse({
    architecture: "amd64",
    cpu: 4,
    memoryMb: 8192,
    availableMemoryMb: 7168,
    diskGb: 100,
    cpuPercent: 1,
    memoryPercent: 10,
    pressure: false,
    linux: true,
    cgroupV2: true,
    verified: true,
    images: [{ image, verified: true }],
  });
  const configuration = serverConfigSchema.parse({
    maximum: 1,
    reserveCpu: 1,
    reserveMemoryMb: 1024,
    minimumFreeDiskGb: 10,
  });
  const first = {
    id: "d326d053-2ab1-4e39-850e-ba50f27ce0d0",
    name: "first",
    state: "active",
    priority: 1,
    healthy: true,
    architecture: "amd64",
    load: 0,
    capacity,
    configuration,
  };
  const second = { ...first, id: "scenario-clone", dedicatedProfile: "node" };
  const settings = schedulerSettingsSchema.parse({
    mode: "automatic",
    paused: false,
    maximum: 5,
  });
  const policy = policySchema.parse({
    trusted: true,
    enabled: true,
    branches: ["main"],
    events: ["push"],
  });
  const jobs = ["1", "2"].map((id) => ({
    id,
    repo: id,
    policy,
    labels: ["self-hosted", "linux", "personal-ci", "node"],
    queued: 0,
    duration: 60_000,
    priority: 1,
    eligible: true,
  }));
  const profiles = [
    {
      name: "node",
      architecture: "amd64",
      image,
      cpu: 1,
      memoryMb: 2048,
      diskGb: 4,
    },
  ];
  expect(
    replaySchedule(settings, [first], profiles, jobs, "personal-ci").jobs.map(
      (j) => j.waitSeconds,
    ),
  ).toEqual([0, 60]);
  expect(
    replaySchedule(
      settings,
      [first, second],
      profiles,
      jobs,
      "personal-ci",
    ).jobs.map((j) => j.waitSeconds),
  ).toEqual([0, 0]);
  const pinned = jobs.map((j) => ({
    ...j,
    policy: policySchema.parse({
      ...policy,
      assignment: "dedicated",
      serverId: first.id,
    }),
  }));
  expect(
    replaySchedule(
      settings,
      [first, second],
      profiles,
      pinned,
      "personal-ci",
    ).jobs.map((j) => j.worker),
  ).toEqual([first.id, first.id]);
});
