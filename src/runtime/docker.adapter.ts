import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { statfsSync } from "node:fs";
import { runtimeAttestation, RuntimeError } from "./readiness.js";
import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Config } from "../config/config.schema.js";
import {
  runnerName,
  type BrokerRequest,
  type ContainerInfo,
} from "./broker.schema.js";
import { architecture } from "../hardware/hardware.service.js";
import { Management } from "./management.js";
const exec = promisify(execFile);
export function dockerBytePair(value: unknown) {
  if (typeof value !== "string") return;
  const units: Record<string, number> = {
    B: 1,
    kB: 1000,
    MB: 1e6,
    GB: 1e9,
    TB: 1e12,
    KiB: 1024,
    MiB: 1048576,
    GiB: 1073741824,
    TiB: 1099511627776,
  };
  const fields = value.split("/").map((field) => {
    const match =
      /^([0-9]+(?:\.[0-9]+)?)\s*(B|kB|MB|GB|TB|KiB|MiB|GiB|TiB)$/.exec(
        field.trim(),
      );
    return match ? Math.round(Number(match[1]) * units[match[2]!]!) : NaN;
  });
  if (fields.length === 2 && fields.every(Number.isSafeInteger)) return fields;
}

export function cpuThrottleCounters(contents: string) {
  const periods = Number(/^nr_throttled (\d+)$/m.exec(contents)?.[1]);
  const micros = Number(/^throttled_usec (\d+)$/m.exec(contents)?.[1]);
  if (Number.isSafeInteger(periods) && Number.isSafeInteger(micros))
    return { throttledPeriods: periods, throttledMicros: micros };
}

async function readThrottle(container: { id: string; pid?: number }) {
  if (
    !container.pid ||
    !Number.isSafeInteger(container.pid) ||
    container.pid <= 1 ||
    !/^[a-f0-9]{64}$/.test(container.id)
  )
    return;
  try {
    const membership = await readFile(`/proc/${container.pid}/cgroup`, "utf8");
    const path = membership
      .split("\n")
      .find((line) => line.startsWith("0::"))
      ?.slice(3);
    // Trust only the kernel-reported unified cgroup for this exact Docker ID.
    if (
      !path ||
      !/^\/[a-zA-Z0-9._@/-]+$/.test(path) ||
      path.split("/").some((segment) => segment === ".." || segment === ".") ||
      ![container.id, `docker-${container.id}.scope`].includes(
        path.split("/").at(-1) ?? "",
      )
    )
      return;
    const stat = join("/sys/fs/cgroup", path, "cpu.stat");
    if ((await realpath(stat)) !== stat) return;
    return cpuThrottleCounters(await readFile(stat, "utf8"));
  } catch {
    // Hosts can hide process membership or cgroup controllers from the broker.
    return undefined;
  }
}

export class Docker {
  readonly host: string;
  readonly management: Management;
  private imageReports = new Map<
    string,
    { checkedAt: number; verified: boolean }
  >();
  private verificationEpoch?: number;

  invalidateImages() {
    this.imageReports.clear();
  }
  constructor(readonly c: Config) {
    this.management = new Management(c, architecture());
    this.host =
      c.runtime.docker_host === "auto"
        ? `unix:///run/user/${process.getuid?.() ?? 0}/docker.sock`
        : c.runtime.docker_host;
  }
  async command(args: string[], timeout = 60000) {
    try {
      return (
        await exec("docker", ["--host", this.host, ...args], {
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        })
      ).stdout.trim();
    } catch {
      throw new Error(`Docker ${args[0]} failed; diagnostics withheld`);
    }
  }
  async doctor() {
    let proof;
    try {
      proof = runtimeAttestation(this.host);
    } catch (error) {
      this.invalidateImages();
      throw error;
    }
    const { runnerDns, verifiedAt, checkedAt } = proof;
    if (this.verificationEpoch !== verifiedAt) {
      this.invalidateImages();
      this.verificationEpoch = verifiedAt;
    }
    let info;
    try {
      info = JSON.parse(
        await this.command(["info", "--format", "{{json .}}"], 5000),
      );
    } catch {
      this.invalidateImages();
      throw new RuntimeError("ROOTLESS_DOCKER_UNAVAILABLE");
    }
    if (
      !info.SecurityOptions?.some((s: string) => s.includes("rootless")) ||
      info.CgroupVersion !== "2" ||
      info.CgroupDriver !== "systemd"
    ) {
      this.invalidateImages();
      throw new RuntimeError("ROOTLESS_DOCKER_UNSUPPORTED");
    }
    const disk = statfsSync(info.DockerRootDir, { bigint: true });
    const storage = {
      totalBytes: Number(disk.blocks * disk.bsize),
      availableBytes: Number(disk.bavail * disk.bsize),
      freeInodes: Number(disk.ffree),
      totalInodes: Number(disk.files),
    };
    return {
      rootless: true,
      cgroupV2: true,
      verified: true,
      runnerDns,
      verifiedAt,
      checkedAt,
      diskGb: storage.availableBytes / 1073741824,
      storage,
    };
  }
  async list(
    includePid = false,
  ): Promise<(ContainerInfo & { pid?: number })[]> {
    const ids = (
      await this.command([
        "ps",
        "-aq",
        "--filter",
        `label=io.self-hosted-ci.instance=${this.c.instance.name}`,
      ])
    )
      .split(/\s+/)
      .filter(Boolean);
    if (!ids.length) return [];
    const rows = JSON.parse(await this.command(["inspect", ...ids]));
    return rows
      .filter((r: any) => this.ownsName(r.Name.replace(/^\//, "")))
      .map((r: any) => ({
        name: r.Name.replace(/^\//, ""),
        id: r.Id,
        running: r.State.Running,
        exitCode: r.State.ExitCode,
        oom: r.State.OOMKilled,
        created: Date.parse(r.Created),
        ...(includePid ? { pid: r.State.Pid } : {}),
      }));
  }
  ownsName(name: string) {
    return (
      runnerName.safeParse(name).success &&
      name
        .replace(/^personal-ci-[0-9]+-/, "")
        .replace(/-(amd64|arm64)-[a-f0-9]{12}$/, "") === this.c.instance.name
    );
  }
  async resources(names: string[], includeIO = false) {
    const requested = new Set(names);
    const running = (await this.list(includeIO)).filter(
      (container) => container.running && requested.has(container.name),
    );
    if (!running.length) return [];
    const owned = new Map(
      running.map((container) => [container.name, container]),
    );
    const output = await this.command(
      [
        "stats",
        "--no-stream",
        "--format",
        "{{json .}}",
        ...running.map(({ id }) => id),
      ],
      5000,
    );
    const samples = await Promise.all(
      output.split("\n").map(async (line) => {
        if (!line) return null;
        const row = JSON.parse(line);
        const container = owned.get(row.Name);
        if (!container) return null;
        const memory = /^([\d.]+)(B|KiB|MiB|GiB|TiB)/.exec(row.MemUsage);
        const powers: Record<string, number> = {
          B: 0,
          KiB: 1,
          MiB: 2,
          GiB: 3,
          TiB: 4,
        };
        const cpuPercent = Number.parseFloat(row.CPUPerc);
        if (!memory || !Number.isFinite(cpuPercent)) return null;
        const sample = {
          name: container.name,
          memoryMb: Number(memory[1]) * 1024 ** (powers[memory[2]!]! - 2),
          cpuPercent,
        };
        if (!includeIO) return sample;
        const network = dockerBytePair(row.NetIO);
        const disk = dockerBytePair(row.BlockIO);
        const throttling = await readThrottle(container);
        return {
          ...sample,
          io: {
            receivedBytes: network?.[0],
            sentBytes: network?.[1],
            diskReadBytes: disk?.[0],
            diskWrittenBytes: disk?.[1],
            ...throttling,
          },
        };
      }),
    );
    return samples.filter((sample) => sample !== null);
  }
  async owned(name: string) {
    const row = (await this.list()).find((r) => r.name === name);
    if (!row) throw new Error("Unknown managed container");
    return row;
  }
  async approvedImage(reference: string) {
    const rows = JSON.parse(
      await this.command(["image", "inspect", reference], 5000),
    );
    const image = rows[0];
    return (
      image?.Os === "linux" &&
      image?.Architecture === architecture() &&
      image?.Config?.User === "1000:1000" &&
      !Object.keys(image?.Config?.Volumes ?? {}).length
    );
  }
  async preload(image: string) {
    if (!Object.values(this.c.profiles).some((p) => p.image === image))
      throw new Error("Image is not approved");
    await this.doctor();
    this.invalidateImages();
    if (await this.approvedImage(image).catch(() => false))
      return { image, verified: true };
    await this.command(
      ["pull", "--platform", `linux/${architecture()}`, image],
      60000,
    );
    if (!(await this.approvedImage(image)))
      throw new Error("Pulled image failed native non-root verification");
    return { image, verified: true };
  }
  async logs(name: string, tail: number) {
    const row = await this.owned(name);
    return this.command(["logs", "--tail", String(tail), row.id], 5000);
  }
  async images(refresh = false) {
    if (refresh) this.invalidateImages();
    const profiles = Object.values(this.c.profiles);
    return Promise.all(
      [...new Set(profiles.map((profile) => profile.image))].map(
        async (image) => {
          const cached = this.imageReports.get(image);
          // Heartbeat observations are advisory. Admission still inspects
          // the exact approved digest before creating every container.
          if (cached && Date.now() - cached.checkedAt < 15000)
            return { image, verified: cached.verified };
          const verified = await this.approvedImage(image).catch(() => false);
          this.imageReports.set(image, { checkedAt: Date.now(), verified });
          return { image, verified };
        },
      ),
    );
  }
  async create(r: Extract<BrokerRequest, { op: "create" }>) {
    const p = this.c.profiles[r.profile];
    if (
      !this.ownsName(r.name) ||
      !r.name.endsWith(`-${architecture()}-${r.name.slice(-12)}`) ||
      !p ||
      r.cpu > p.cpu ||
      r.memoryMb !== p.memory_mb ||
      r.diskGb !== p.disk_gb
    )
      throw new Error("Unapproved resource profile");
    const { runnerDns } = await this.doctor();
    if (!(await this.approvedImage(p.image)))
      throw new Error(
        "Runner image must be native, non-root and have no declared volumes",
      );
    const workspaceMb =
      p.workspace_mb ??
      Math.min(p.disk_gb * 1024, Math.floor(p.memory_mb * 0.75));
    return this.command([
      "create",
      "--name",
      r.name,
      "--label",
      `io.self-hosted-ci.instance=${this.c.instance.name}`,
      "--label",
      `io.self-hosted-ci.profile=${r.profile}`,
      "--platform",
      `linux/${architecture()}`,
      "--cpus",
      String(r.cpu),
      "--memory",
      `${r.memoryMb}m`,
      "--memory-swap",
      `${r.memoryMb}m`,
      "--pids-limit",
      String(this.c.runtime.pids_limit),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--read-only",
      "--tmpfs",
      `/runner:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=${workspaceMb}m`,
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=256m",
      "--shm-size",
      "512m",
      "--dns-search",
      ".",
      ...runnerDns.flatMap((resolver) => ["--dns", resolver]),
      "--init",
      "--interactive",
      "--log-driver",
      "local",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=2",
      "--env",
      `CI_LOW_RESOURCE_MODE=${r.low}`,
      "--env",
      `CI_RUNNER_ARCH=${architecture()}`,
      "--env",
      `CI_RUNNER_CPU_LIMIT=${r.cpu}`,
      "--env",
      `CI_RUNNER_MEMORY_MB=${r.memoryMb}`,
      p.image,
    ]);
  }
  async start(name: string, jit: string) {
    const row = await this.owned(name);
    if (row.running) throw new Error("Container already running");
    await this.doctor();
    // Deliver the credential over stdin and confirm the owned container reached Running.
    const child = spawn(
      "docker",
      ["--host", this.host, "start", "--attach", "--interactive", row.id],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    let stopped = false;
    let written = false;
    child.once("error", () => {
      stopped = true;
    });
    child.once("exit", () => {
      stopped = true;
    });
    child.stdin.once("error", () => {
      stopped = true;
    });
    child.stdin.end(jit + "\n", () => {
      written = true;
    });
    const deadline = Date.now() + 15000;
    try {
      while (!stopped && Date.now() < deadline) {
        const running = await this.command(
          ["inspect", "--format", "{{.State.Running}}", row.id],
          3000,
        );
        if (!stopped && written && running === "true") return;
        await delay(200);
      }
      throw new Error("Docker runner did not reach Running");
    } catch {
      child.kill();
      throw new Error("Docker runner startup could not be confirmed");
    }
  }

  async remove(name: string, stoppedOnly = false) {
    const row = (await this.list()).find(
      (container) => container.name === name,
    );
    if (!row || (stoppedOnly && row.running)) return;
    await this.command([
      "rm",
      ...(stoppedOnly ? [] : ["--force"]),
      "--volumes",
      row.id,
    ]);
    if ((await this.list()).some((c) => c.name === name))
      throw new Error("Removal not confirmed");
  }
}
