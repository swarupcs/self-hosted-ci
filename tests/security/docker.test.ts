import { spawnSync } from "node:child_process";
import { it, expect, vi } from "vitest";
import { Docker } from "../../src/runtime/docker.adapter.js";
import { architecture } from "../../src/hardware/hardware.service.js";
import { config } from "../fixtures.js";
it("restricts container options and keeps credentials out of creation metadata", async () => {
  const docker = new Docker(config());
  vi.spyOn(docker, "doctor").mockResolvedValue({
    rootless: true,
    cgroupV2: true,
    verified: true,
    verifiedAt: 123,
    checkedAt: 124,
    runnerDns: ["9.9.9.9", "2620:fe::fe"],
  });
  const command = vi
    .spyOn(docker, "command")
    .mockImplementation(async (args) =>
      args[0] === "image"
        ? JSON.stringify([
            {
              Os: "linux",
              Architecture: architecture(),
              Config: { User: "1000:1000" },
            },
          ])
        : "container-id",
    );
  await docker.create({
    op: "create",
    name: `personal-ci-1-personal-ci-${architecture()}-abcdef123456`,
    profile: "node",
    cpu: 1.5,
    memoryMb: 2048,
    diskGb: 8,
    low: true,
  });
  const args = command.mock.calls[1]![0];
  expect(
    args.slice(args.indexOf("--dns-search"), args.indexOf("--dns-search") + 6),
  ).toEqual(["--dns-search", ".", "--dns", "9.9.9.9", "--dns", "2620:fe::fe"]);
  expect(args).toContain("--read-only");
  expect(args).toContain("--cap-drop");
  expect(args).toContain("ALL");
  expect(args).toContain("no-new-privileges:true");
  expect(args).toContain("--memory-swap");
  expect(args).toContain("--pids-limit");
  expect(args).toContain(
    "/runner:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=1536m",
  );
  expect(args).toContain("/tmp:rw,nosuid,nodev,noexec,size=256m");
  const fixture = {
    Os: "linux",
    Architecture: architecture(),
    Config: { User: "1000:1000", Volumes: null },
  };
  const probe = spawnSync(
    process.execPath,
    [
      "scripts/runtime-probe-args.mjs",
      JSON.stringify(["9.9.9.9", "2620:fe::fe"]),
    ],
    { input: JSON.stringify(fixture), encoding: "utf8" },
  );
  expect(probe.status, probe.stderr).toBe(0);
  const expectedProbe = args.slice(
    args.indexOf("--platform"),
    args.indexOf("--env"),
  );
  for (const [flag, value] of [
    ["--cpus", "0.5"],
    ["--memory", "256m"],
    ["--memory-swap", "256m"],
    ["--pids-limit", "64"],
    ["--tmpfs", "/runner:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=2m"],
  ] as const)
    expectedProbe[expectedProbe.indexOf(flag) + 1] = value;
  expect(probe.stdout.split("\0")).toEqual([...expectedProbe, ""]);
  expect(args).not.toContain("--privileged");
  expect(args).not.toContain("--volume");
  expect(args.join(" ")).not.toMatch(
    /github-app|broker\.sock|docker\.sock|jitconfig|GITHUB_TOKEN/,
  );
});
it("fails the verifier argument compiler for invalid probe images or DNS", () => {
  const native = architecture();
  const valid = {
    Os: "linux",
    Architecture: native,
    Config: { User: "1000:1000" },
  };
  for (const [image, resolver] of [
    [valid, ["--privileged"]],
    [
      { ...valid, Architecture: native === "amd64" ? "arm64" : "amd64" },
      ["9.9.9.9"],
    ],
    [{ ...valid, Config: { User: "0:0" } }, ["9.9.9.9"]],
    [
      { ...valid, Config: { ...valid.Config, Volumes: { "/workspace": {} } } },
      ["9.9.9.9"],
    ],
  ]) {
    const output = spawnSync(
      process.execPath,
      ["scripts/runtime-probe-args.mjs", JSON.stringify(resolver)],
      { input: JSON.stringify(image), encoding: "utf8" },
    );
    expect(output.status).toBe(1);
    expect(output.stdout).toBe("");
  }
});
it("rejects unapproved budgets before reaching Docker", async () => {
  const docker = new Docker(config());
  const command = vi.spyOn(docker, "command");
  await expect(
    docker.create({
      op: "create",
      name: "personal-ci-1-personal-ci-arm64-abcdef123456",
      profile: "node",
      cpu: 99,
      memoryMb: 2048,
      diskGb: 8,
      low: false,
    }),
  ).rejects.toThrow("Unapproved");
  expect(command).not.toHaveBeenCalled();
});
it("never destroys containers outside the instance ownership label", async () => {
  const docker = new Docker(config());
  const command = vi.spyOn(docker, "command").mockResolvedValue("");
  await expect(docker.remove("manual-runner")).resolves.toBeUndefined();
  expect(command.mock.calls).toHaveLength(1);
  expect(command.mock.calls[0]![0]).toContain(
    "label=io.self-hosted-ci.instance=personal-ci",
  );
});

it("uses a non-forced deletion for stopped orphan reconciliation", async () => {
  const docker = new Docker(config());
  const row = {
    name: `personal-ci-1-personal-ci-${architecture()}-abcdef123456`,
    id: "fixture",
    running: true,
    exitCode: 0,
    oom: false,
    created: 0,
  };
  const list = vi
    .spyOn(docker, "list")
    .mockResolvedValueOnce([row])
    .mockResolvedValueOnce([{ ...row, running: false }])
    .mockResolvedValueOnce([]);
  const command = vi.spyOn(docker, "command").mockResolvedValue("");
  await docker.remove(row.name, true);
  expect(command).not.toHaveBeenCalled();
  await docker.remove(row.name, true);
  expect(list).toHaveBeenCalledTimes(3);
  expect(command).toHaveBeenCalledWith(["rm", "--volumes", "fixture"]);
});

it("rejects approved image references with anonymous Docker volumes", async () => {
  const docker = new Docker(config());
  vi.spyOn(docker, "command").mockResolvedValue(
    JSON.stringify([
      {
        Os: "linux",
        Architecture: architecture(),
        Config: { User: "1000:1000", Volumes: { "/runner": {} } },
      },
    ]),
  );
  const images = await docker.images();
  expect(images).toHaveLength(3);
  expect(images.every((image) => !image.verified)).toBe(true);
});

it("reuses advisory image reports and probes again after refresh or invalidation", async () => {
  const docker = new Docker(config());
  const inspect = vi.spyOn(docker, "approvedImage").mockResolvedValue(true);
  const initial = await docker.images();
  expect(initial.every(({ verified }) => verified)).toBe(true);
  expect(await docker.images()).toEqual(initial);
  expect(inspect).toHaveBeenCalledTimes(initial.length);
  inspect.mockResolvedValue(false);
  expect((await docker.images(true)).every(({ verified }) => !verified)).toBe(
    true,
  );
  docker.invalidateImages();
  inspect.mockResolvedValue(true);
  expect(await docker.images()).toEqual(initial);
  expect(inspect).toHaveBeenCalledTimes(initial.length * 3);
});

it("rejects starting a provisioned container after invalidation", async () => {
  const docker = new Docker(config());
  vi.spyOn(docker, "list").mockResolvedValue([
    {
      name: "personal-ci-1-personal-ci-amd64-abcdef123456",
      id: "abcdef123456",
      running: false,
      exitCode: 0,
      oom: false,
      created: 0,
    },
  ]);
  vi.spyOn(docker, "doctor").mockRejectedValue(
    new Error("VERIFICATION_RECORD_MISSING"),
  );
  await expect(
    docker.start(
      "personal-ci-1-personal-ci-amd64-abcdef123456",
      "test-only-jit",
    ),
  ).rejects.toThrow("VERIFICATION_RECORD_MISSING");
});

it("returns extra runner counters only when requested by the agent", async () => {
  const docker = new Docker(config());
  const name = "personal-ci-1-personal-ci-amd64-abcdef123456";
  vi.spyOn(docker, "list").mockResolvedValue([
    {
      name,
      id: "secure-id",
      running: true,
      exitCode: 0,
      oom: false,
      created: 0,
    },
  ]);
  vi.spyOn(docker, "command").mockResolvedValue(
    JSON.stringify({
      Name: name,
      MemUsage: "10MiB / 2GiB",
      CPUPerc: "5.25%",
      NetIO: "1kB / 25B",
      BlockIO: "20MB / 3MB",
    }),
  );
  expect(await docker.resources([name])).toEqual([
    { name, cpuPercent: 5.25, memoryMb: 10 },
  ]);
  expect(await docker.resources([name], true)).toEqual([
    {
      name,
      cpuPercent: 5.25,
      memoryMb: 10,
      io: {
        receivedBytes: 1000,
        sentBytes: 25,
        diskReadBytes: 20000000,
        diskWrittenBytes: 3000000,
      },
    },
  ]);
});
