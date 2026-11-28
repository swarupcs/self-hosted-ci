import os from "node:os";
import { readFileSync, statfsSync } from "node:fs";
import { posix } from "node:path";
import type { Config } from "../config/config.schema.js";
const read = (p: string) => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};
export function architecture(arch: string = process.arch): "amd64" | "arm64" {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new Error(`Unsupported architecture: ${arch}`);
}
export function effectiveCpu(cores: number, quota: string) {
  const [q, p] = quota.split(/\s+/).map(Number);
  return q && p && Number.isFinite(q) ? Math.min(cores, q / p) : cores;
}
export function effectiveMemory(total: number, max: string) {
  const n = Number(max);
  return n > 0 && Number.isFinite(n) ? Math.min(total, n) : total;
}
export interface Hardware {
  architecture: "amd64" | "arm64";
  cpu: number;
  memoryMb: number;
  availableMemoryMb: number;
  diskGb: number;
  cgroupV2: boolean;
  linux: boolean;
  cpuPercent: number;
  memoryPercent: number;
  pressure: boolean;
}
let previousCpu = os.cpus();
export function detectHardware(storage: string): Hardware {
  const cg =
    read("/proc/self/cgroup")
      .split("\n")
      .find((s) => s.startsWith("0::"))
      ?.slice(3) ?? "";
  // A namespaced cgroup root may already be mounted at /sys/fs/cgroup.
  const paths = ["/sys/fs/cgroup"];
  let currentPath = posix.resolve("/sys/fs/cgroup", "." + cg);
  while (currentPath.startsWith("/sys/fs/cgroup/")) {
    paths.push(currentPath);
    currentPath = posix.dirname(currentPath);
  }
  const cpu = Math.min(
    ...paths.map((p) =>
      effectiveCpu(os.availableParallelism(), read(`${p}/cpu.max`)),
    ),
  );
  const bytes = Math.min(
    ...paths.map((p) =>
      effectiveMemory(os.totalmem(), read(`${p}/memory.max`)),
    ),
  );
  const mem = read("/proc/meminfo").match(/MemAvailable:\s+(\d+)/);
  let available = mem ? Number(mem[1]) * 1024 : os.freemem();
  for (const p of paths) {
    const max = Number(read(`${p}/memory.max`)),
      used = Number(read(`${p}/memory.current`));
    if (max > 0 && used >= 0) available = Math.min(available, max - used);
  }
  const stat = statfsSync(storage);
  const current = os.cpus();
  let all = 0,
    idle = 0;
  current.forEach((c, i) => {
    const old = previousCpu[i];
    if (!old) return;
    for (const k of Object.keys(c.times) as (keyof typeof c.times)[])
      all += c.times[k] - old.times[k];
    idle += c.times.idle - old.times.idle;
  });
  previousCpu = current;
  const pressure = ["cpu", "memory", "io"].some((k) => {
    const n = read(`/proc/pressure/${k}`).match(/some avg10=([\d.]+)/);
    return Number(n?.[1] ?? 0) > 25;
  });
  return {
    architecture: architecture(),
    cpu,
    memoryMb: Math.floor(bytes / 1048576),
    availableMemoryMb: Math.max(0, Math.floor(available / 1048576)),
    diskGb: (Number(stat.bavail) * Number(stat.bsize)) / 1073741824,
    cgroupV2: !!read("/sys/fs/cgroup/cgroup.controllers"),
    linux: process.platform === "linux",
    cpuPercent: all ? 100 * (1 - idle / all) : 0,
    memoryPercent: 100 * (1 - available / bytes),
    pressure,
  };
}
export function capacity(c: Config, h: Hardware) {
  const low = c.scheduler.low_resource === "always" || h.cpu <= 2;
  return {
    low,
    maximum: low ? 1 : c.scheduler.maximum,
    cpu: Math.max(
      0,
      Math.min(h.cpu - c.resources.reserve_cpu, low ? 1.5 : Infinity),
    ),
    memoryMb: Math.max(0, h.memoryMb - c.resources.reserve_memory_mb),
  };
}
