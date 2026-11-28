import { isIP } from "node:net";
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
export class Docker {
  readonly host: string;
  readonly management: Management;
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
    const info = JSON.parse(
      await this.command(["info", "--format", "{{json .}}"]),
    );
    if (
      !info.SecurityOptions?.some((s: string) => s.includes("rootless")) ||
      info.CgroupVersion !== "2" ||
      info.CgroupDriver !== "systemd"
    )
      throw new Error("Rootless Docker with systemd cgroup v2 is required");
    // The installer records verification only after enforcement and network probes.
    const { readFileSync, statSync, statfsSync } = await import("node:fs");
    const path = "/etc/self-hosted-ci/runtime-verified.json";
    const st = statSync(path);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0)
      throw new Error(
        "Runtime attestation must be root-owned and immutable to service users",
      );
    const attestation = JSON.parse(readFileSync(path, "utf8"));
    const dns: unknown = attestation.runnerDns;
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (
      Date.now() - st.mtimeMs > 120_000 ||
      attestation.bootId !== boot ||
      attestation.dockerHost !== this.host ||
      !attestation.enforcement ||
      !attestation.network ||
      !Array.isArray(dns) ||
      dns.length < 1 ||
      dns.length > 3 ||
      !dns.every(
        (entry: unknown) => typeof entry === "string" && isIP(entry) !== 0,
      ) ||
      !/^[a-f0-9]{64}$/.test(attestation.networkFingerprint ?? "")
    )
      throw new Error(
        "Run sudo bash scripts/verify-runtime.sh after each reboot or network change",
      );
    const disk = statfsSync(info.DockerRootDir);
    return {
      rootless: true,
      cgroupV2: true,
      verified: true,
      runnerDns: dns as string[],
      diskGb: (Number(disk.bavail) * Number(disk.bsize)) / 1073741824,
    };
  }
  async list(): Promise<ContainerInfo[]> {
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
  async images() {
    const profiles = Object.values(this.c.profiles);
    return Promise.all(
      [...new Set(profiles.map((profile) => profile.image))].map(
        async (image) => ({
          image,
          verified: await this.approvedImage(image).catch(() => false),
        }),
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

  async remove(name: string) {
    const row = (await this.list()).find(
      (container) => container.name === name,
    );
    if (!row) return;
    await this.command(["rm", "--force", "--volumes", row.id]);
    if ((await this.list()).some((c) => c.name === name))
      throw new Error("Removal not confirmed");
  }
}
