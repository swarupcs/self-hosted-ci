import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { hostResourcesSchema } from "@self-hosted-ci/shared";

type Network = { receivedBytes: number; sentBytes: number };
type Counters = {
  monotonicMs: number;
  cpuTotal?: number;
  cpuIoWait?: number;
  swapIn?: number;
  swapOut?: number;
  network?: Network;
};

const read = (name: string) => readFile(name, "utf8").catch(() => "");
const fields = (text: string) =>
  new Map(
    text
      .trim()
      .split("\n")
      .map((line): [string, number] => {
        const [key, value] = line.trim().split(/\s+/);
        return [key!.replace(/:$/, ""), Number(value)];
      }),
  );

function networkCounters(text: string): Network | undefined {
  const counters = { receivedBytes: 0, sentBytes: 0 };
  let count = 0;
  for (const line of text.split("\n").slice(2)) {
    const [name, data] = line.trim().split(":");
    if (!data || name === "lo") continue;
    const words = data.trim().split(/\s+/);
    if (!words[0] || !words[8]) continue;
    counters.receivedBytes += Number(words[0]);
    counters.sentBytes += Number(words[8]);
    count++;
  }
  return count ? counters : undefined;
}

function delta(current?: number, previous?: number) {
  if (current == null || previous == null || current < previous) return;
  return current - previous;
}

function average10(text: string) {
  const value = /^some\s+avg10=(\d+(?:\.\d+)?)/m.exec(text)?.[1];
  return value === undefined ? undefined : Number(value);
}

export function hostResourceSampler(storage: string) {
  let previous: Counters | undefined;
  return async () => {
    if (process.platform !== "linux") return undefined;
    const [stat, mem, vm, net, cpuPressure, memPressure, ioPressure, disk] =
      await Promise.all([
        read("/proc/stat"),
        read("/proc/meminfo"),
        read("/proc/vmstat"),
        read("/proc/net/dev"),
        read("/proc/pressure/cpu"),
        read("/proc/pressure/memory"),
        read("/proc/pressure/io"),
        statfs(storage).catch(() => undefined),
      ]);
    const meminfo = fields(mem),
      vmstat = fields(vm);
    if (!meminfo.has("MemAvailable")) return undefined;
    const bytes = (key: string) => (meminfo.get(key) ?? 0) * 1024;
    const cpu = /^cpu\s+(.+)$/m
      .exec(stat)?.[1]
      ?.trim()
      .split(/\s+/)
      .map(Number);
    const network = networkCounters(net);
    const current: Counters = {
      monotonicMs: performance.now(),
      cpuTotal: cpu?.slice(0, 8).reduce((sum, time) => sum + time, 0),
      cpuIoWait: cpu?.[4],
      swapIn: vmstat.get("pswpin"),
      swapOut: vmstat.get("pswpout"),
      network,
    };
    const prior = previous;
    previous = current;
    const elapsed = prior
      ? (current.monotonicMs - prior.monotonicMs) / 1000
      : 0;
    const rate = (now?: number, before?: number) => {
      const change = delta(now, before);
      return elapsed > 0 && change !== undefined ? change / elapsed : undefined;
    };
    const cpuTicks = delta(current.cpuTotal, prior?.cpuTotal);
    const ioTicks = delta(current.cpuIoWait, prior?.cpuIoWait);
    const boot = /^btime (\d+)$/m.exec(stat)?.[1];
    const value = hostResourcesSchema.safeParse({
      sampledAt: Date.now(),
      bootTime: boot ? Number(boot) * 1000 : undefined,
      logicalCpus: (stat.match(/^cpu\d+\s/gm) ?? []).length || os.cpus().length,
      load: os.loadavg(),
      ioWaitPercent:
        cpuTicks && ioTicks !== undefined
          ? Math.min(100, (ioTicks / cpuTicks) * 100)
          : undefined,
      memory: {
        total: bytes("MemTotal"),
        available: bytes("MemAvailable"),
        cached: bytes("Cached"),
        buffers: bytes("Buffers"),
        reclaimable: bytes("SReclaimable"),
      },
      swap: {
        total: bytes("SwapTotal"),
        free: bytes("SwapFree"),
        inPagesPerSecond: rate(current.swapIn, prior?.swapIn),
        outPagesPerSecond: rate(current.swapOut, prior?.swapOut),
      },
      disk: disk
        ? {
            total: disk.blocks * disk.bsize,
            free: disk.bfree * disk.bsize,
            available: disk.bavail * disk.bsize,
            inodes: disk.files,
            freeInodes: disk.ffree,
          }
        : undefined,
      pressure: {
        cpu: average10(cpuPressure),
        memory: average10(memPressure),
        io: average10(ioPressure),
      },
      network: network
        ? {
            ...network,
            receiveBytesPerSecond: rate(
              network.receivedBytes,
              prior?.network?.receivedBytes,
            ),
            sendBytesPerSecond: rate(
              network.sentBytes,
              prior?.network?.sentBytes,
            ),
          }
        : undefined,
      oomKills: vmstat.get("oom_kill"),
    });
    return value.success ? value.data : undefined;
  };
}
