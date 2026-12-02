import { isIP } from "node:net";
import { z } from "zod";

type Architecture = "amd64" | "arm64";
export const runnerDnsSchema = z
  .array(z.string().refine((ip) => isIP(ip) !== 0))
  .min(1)
  .max(3);

const image = z.object({
  Os: z.literal("linux"),
  Architecture: z.enum(["amd64", "arm64"]),
  Config: z.object({
    User: z.literal("1000:1000"),
    Volumes: z.record(z.string(), z.unknown()).nullish(),
  }),
});

export function approvedRunnerImage(
  value: unknown,
  architecture: Architecture,
) {
  const result = image.safeParse(value).data;
  return (
    result?.Architecture === architecture &&
    !Object.keys(result.Config.Volumes ?? {}).length
  );
}

/** The broker and root-only verification probe use the same confinement settings. */
export function runnerIsolationArgs({
  architecture,
  cpu,
  memoryMb,
  pids,
  workspaceMb,
  dns,
}: {
  architecture: Architecture;
  cpu: number;
  memoryMb: number;
  pids: number;
  workspaceMb: number;
  dns: string[];
}) {
  return [
    "--platform",
    "linux/" + architecture,
    "--cpus",
    String(cpu),
    "--memory",
    `${memoryMb}m`,
    "--memory-swap",
    `${memoryMb}m`,
    "--pids-limit",
    String(pids),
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
    ...dns.flatMap((resolver) => ["--dns", resolver]),
    "--init",
    "--interactive",
    "--log-driver",
    "local",
    "--log-opt",
    "max-size=10m",
    "--log-opt",
    "max-file=2",
  ];
}
