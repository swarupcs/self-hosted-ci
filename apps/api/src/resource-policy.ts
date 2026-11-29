import {
  hostResourcesSchema,
  type HostResources,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import { z } from "zod";

export const resourcePolicySchema = z.strictObject({
  mode: z.enum(["fixed", "adaptive"]).default("fixed"),
  maxCiCpu: z.number().min(0.25).max(64).nullable().default(null),
  maxCiMemoryMb: z
    .number()
    .int()
    .min(512)
    .max(1048576)
    .nullable()
    .default(null),
  minimumAvailableMemoryMb: z.number().int().min(0).max(1048576).default(0),
  minimumFreeInodes: z.number().int().min(0).max(1e9).default(0),
  pressurePercent: z.number().min(1).max(100).default(10),
  swapPagesPerSecond: z.number().min(1).max(1e6).default(64),
});
export type ResourcePolicy = z.infer<typeof resourcePolicySchema>;
export const resourcePolicyKey = (serverId: string) =>
  "server.resourcePolicy:" + serverId;

export function resourcePolicy(value: unknown) {
  const parsed = resourcePolicySchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : undefined;
}

const MiB = 1024 ** 2;
type Allocation = { cpu: number; memoryMb: number };

export function resourceAdmission({
  policy,
  current,
  prior,
  now,
  limit,
  used,
  request,
  availableMemoryMb,
}: {
  policy: ResourcePolicy;
  current?: HostResources;
  prior?: HostResources;
  now: number;
  limit: number;
  used: Allocation & { count: number };
  request: Allocation;
  availableMemoryMb: number;
}) {
  if (
    policy.maxCiCpu !== null &&
    used.cpu + request.cpu > policy.maxCiCpu + 1e-6
  )
    return "Configured CI CPU limit reached";
  if (
    policy.maxCiMemoryMb !== null &&
    used.memoryMb + request.memoryMb > policy.maxCiMemoryMb
  )
    return "Configured CI memory limit reached";
  if (availableMemoryMb - request.memoryMb < policy.minimumAvailableMemoryMb)
    return "Configured available memory floor would be exceeded";
  if (policy.mode === "fixed" && !policy.minimumFreeInodes) return;

  if (
    !current ||
    now - current.sampledAt > 90_000 ||
    current.sampledAt > now + 10_000
  )
    return "Waiting for fresh worker resource measurements";
  if (
    policy.minimumFreeInodes &&
    (!current.disk?.inodes ||
      current.disk.freeInodes < policy.minimumFreeInodes)
  )
    return "Configured free inode floor is unmet on the agent state filesystem";
  if (policy.mode === "fixed") return;
  if (
    current.memory.available / MiB - request.memoryMb <
    policy.minimumAvailableMemoryMb
  )
    return "Physical host available memory floor would be exceeded";

  const signals = (sample: HostResources) => {
    const { cpu, io, memory } = sample.pressure;
    return [
      ...[cpu, io, memory].map(
        (value) => value !== undefined && value >= policy.pressurePercent,
      ),
      (sample.swap.inPagesPerSecond ?? 0) +
        (sample.swap.outPagesPerSecond ?? 0) >=
        policy.swapPagesPerSecond,
    ];
  };
  const interval = prior ? current.sampledAt - prior.sampledAt : 0;
  const currentSignals = signals(current);
  const sustained =
    prior &&
    interval >= 45_000 &&
    interval <= 180_000 &&
    signals(prior).some((active, index) => active && currentSignals[index]);
  if (sustained && used.count >= Math.floor(limit / 2))
    return "Sustained host resource pressure reduced adaptive concurrency";
}

export async function priorHostResources(
  c: PoolClient,
  serverId: string,
  sample: HostResources,
) {
  const { rows } = await c.query(
    `SELECT data->'hostResources' AS sample FROM server_metrics
      WHERE server_id=$1 AND created_at>=now()-interval '4 minutes'
      AND (data->'hostResources'->>'sampledAt')::bigint BETWEEN $2::bigint-180000 AND $2::bigint-45000
      ORDER BY created_at DESC LIMIT 1`,
    [serverId, sample.sampledAt],
  );
  return hostResourcesSchema.safeParse(rows[0]?.sample).data;
}
