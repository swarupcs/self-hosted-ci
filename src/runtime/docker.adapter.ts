import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "../config/config.schema.js";
import type { BrokerRequest, ContainerInfo } from "./broker.schema.js";
import { architecture } from "../hardware/hardware.service.js";
const exec = promisify(execFile);
export class Docker {
  constructor(readonly c: Config) {}
  async command(args: string[]) {
    try {
      return (
        await exec("docker", ["--host", this.c.runtime.docker_host, ...args], {
          timeout: 60000,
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
    if (st.uid !== 0 || (st.mode & 0o022) !== 0)
      throw new Error(
        "Runtime attestation must be root-owned and immutable to service users",
      );
    const attestation = JSON.parse(readFileSync(path, "utf8"));
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (
      attestation.bootId !== boot ||
      attestation.dockerHost !== this.c.runtime.docker_host ||
      !attestation.enforcement ||
      !attestation.network
    )
      throw new Error(
        "Run sudo bash scripts/verify-runtime.sh after each reboot or network change",
      );
    const disk = statfsSync(info.DockerRootDir);
    return {
      rootless: true,
      cgroupV2: true,
      verified: true,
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
    return rows.map((r: any) => ({
      name: r.Name.replace(/^\//, ""),
      id: r.Id,
      running: r.State.Running,
      exitCode: r.State.ExitCode,
      oom: r.State.OOMKilled,
      created: Date.parse(r.Created),
    }));
  }
  async owned(name: string) {
    const row = (await this.list()).find((r) => r.name === name);
    if (!row) throw new Error("Unknown managed container");
    return row;
  }
  async create(r: Extract<BrokerRequest, { op: "create" }>) {
    const p = this.c.profiles[r.profile];
    if (
      !p ||
      r.cpu > p.cpu ||
      r.memoryMb !== p.memory_mb ||
      r.diskGb !== p.disk_gb
    )
      throw new Error("Unapproved resource profile");
    await this.doctor();
    const image = JSON.parse(await this.command(["image", "inspect", p.image]));
    if (
      image[0]?.Architecture !== architecture() ||
      image[0]?.Config.User !== "1000:1000"
    )
      throw new Error("Runner image must be native and run as 1000:1000");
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
      `/runner:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=${r.diskGb}g`,
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=256m",
      "--shm-size",
      "512m",
      "--dns",
      "1.1.1.1",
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
    // Deliver the credential over stdin, never Docker metadata, environment or logs.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "docker",
        [
          "--host",
          this.c.runtime.docker_host,
          "start",
          "--attach",
          "--interactive",
          name,
        ],
        { stdio: ["pipe", "ignore", "ignore"] },
      );
      child.on("error", () => reject(new Error("Docker start failed")));
      child.stdin.on("error", () => {});
      child.stdin.end(jit + "\n");
      child.on("spawn", () => resolve());
      child.on("exit", () => {});
    });
  }
  async remove(name: string) {
    await this.owned(name);
    await this.command(["rm", "--force", "--volumes", name]);
    if ((await this.list()).some((c) => c.name === name))
      throw new Error("Removal not confirmed");
  }
}
