import { z } from "zod";
import { policyEnvelope } from "@self-hosted-ci/engine/runtime/management.schema";
import { runtimeErrorCode } from "@self-hosted-ci/engine/runtime/readiness";
import { releaseEnvelope } from "@self-hosted-ci/engine/security/releases";
export {
  repositorySettingsSchema,
  type RepositorySettings,
} from "./repository-settings.js";
export const architecture = z.enum(["amd64", "arm64"]);
export const runnerName = z
  .string()
  .regex(/^personal-ci-[0-9]+-[a-z0-9-]{1,24}-(amd64|arm64)-[a-f0-9]{12}$/);
export const image = z.string().regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/);
export const resources = z.strictObject({
  cpu: z.number().positive().max(64),
  memoryMb: z.number().int().min(512).max(131072),
  diskGb: z.number().min(1).max(100),
});
export const profileSchema = resources.extend({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/),
  image,
  architecture,
  timeoutMinutes: z.number().int().min(1).max(360),
});
export const workerProfilesSchema = z
  .array(profileSchema.omit({ architecture: true }))
  .max(50)
  .refine(
    (profiles) =>
      new Set(profiles.map(({ name }) => name)).size === profiles.length,
    "Duplicate worker profile",
  );
export const commandPayload = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("PROVISION_RUNNER"),
    name: runnerName,
    profile: z.string().max(24),
    ...resources.shape,
    low: z.boolean(),
    jit: z.string().regex(/^[A-Za-z0-9+/=_-]{10,65536}$/),
    timeoutMinutes: z.number().int().min(1).max(360),
    image,
  }),
  z.strictObject({
    type: z.literal("TERMINATE_MANAGED_RUNNER"),
    name: runnerName,
  }),
  z.strictObject({
    type: z.literal("UPDATE_CONFIGURATION"),
    policy: policyEnvelope,
  }),
  z.strictObject({ type: z.literal("PRELOAD_IMAGE"), image }),
  z.strictObject({ type: z.literal("COLLECT_RUNNER_LOGS"), name: runnerName }),
  z.strictObject({
    type: z.literal("PREPARE_UPGRADE"),
    release: releaseEnvelope,
    rollbackFrom: z.uuid().optional(),
  }),
  z.strictObject({
    type: z.enum([
      "RUN_DIAGNOSTICS",
      "VERIFY_IMAGES",
      "RECONCILE",
      "PAUSE_SCHEDULING",
      "DRAIN",
      "RESUME",
    ]),
  }),
]);
export type CommandPayload = z.infer<typeof commandPayload>;
/** Commands an agent accepts. Anything else is rejected by schema validation. */
export const commandTypes = [
  "PROVISION_RUNNER",
  "TERMINATE_MANAGED_RUNNER",
  "UPDATE_CONFIGURATION",
  "PRELOAD_IMAGE",
  "COLLECT_RUNNER_LOGS",
  "PREPARE_UPGRADE",
  "RUN_DIAGNOSTICS",
  "VERIFY_IMAGES",
  "RECONCILE",
  "PAUSE_SCHEDULING",
  "DRAIN",
  "RESUME",
] as const;
export const commandSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  serverId: z.uuid(),
  generation: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  payload: commandPayload,
});
export type Command = z.infer<typeof commandSchema>;
const networkInput = z.enum(["firewall", "routes", "addresses", "dns"]);
export const runtimeVerificationFailureSchema = z.strictObject({
  invalidatedAt: z.iso.datetime(),
  changedInputs: z.array(networkInput).max(4),
  unreadableInputs: z.array(networkInput).max(4),
});
const epoch = z.number().int().positive().max(4102444800);
export const recoveryStatusSchema = z.strictObject({
  phase: z.enum(["recovering", "backoff", "exhausted", "recovered"]),
  code: z.enum([
    "VERIFIED",
    "NETWORK_FINGERPRINT_CHANGED",
    "NETWORK_FINGERPRINT_FAILED",
    "VERIFICATION_RECORD_MISSING",
    "VERIFICATION_RECORD_INVALID",
    "VERIFICATION_SCHEMA_UNSUPPORTED",
    "VERIFICATION_RECORD_EXPIRED",
    "ISOLATION_QUARANTINE_FAILED",
    "RUNNER_CONTAINMENT_FAILED",
    "ROOTLESS_DOCKER_UNAVAILABLE",
    "SECURITY_POLICY_FAILED",
    "SECURITY_VERIFICATION_FAILED",
  ]),
  attempt: z.number().int().min(1).max(5),
  lastAttemptAt: epoch,
  nextAttemptAt: epoch.nullable(),
  lastVerifiedAt: epoch.nullable(),
  lastCheckedAt: epoch.nullable(),
});
const runtimeStatusSchema = z.strictObject({
  brokerResponsive: z.boolean(),
  issue: z
    .union([runtimeErrorCode, z.literal("AGENT_RECONCILIATION_FAILED")])
    .optional(),
  verifiedAt: epoch.optional(),
  checkedAt: epoch.optional(),
  recovery: recoveryStatusSchema.optional(),
});
export const capabilitiesSchema = z.strictObject({
  architecture,
  cpu: z.number().positive().max(1024),
  memoryMb: z.number().int().positive(),
  availableMemoryMb: z.number().int().nonnegative(),
  diskGb: z.number().nonnegative(),
  cpuPercent: z.number().min(0).max(100),
  memoryPercent: z.number().min(0).max(100),
  pressure: z.boolean(),
  linux: z.boolean(),
  cgroupV2: z.boolean(),
  verified: z.boolean(),
  runtimeVerificationFailure: runtimeVerificationFailureSchema.optional(),
  runtimeStatus: runtimeStatusSchema.optional(),
  system: z
    .strictObject({
      os: z.string().max(200),
      release: z.string().max(100),
      uptimeSeconds: z.number().nonnegative(),
      agentVersion: z.string().max(40),
      runtimeVersion: z.string().max(100),
    })
    .optional(),
  images: z.array(z.strictObject({ image, verified: z.boolean() })).max(100),
});
export const eventSchema = z.strictObject({
  id: z.uuid(),
  commandId: z.uuid().optional(),
  name: runnerName.optional(),
  type: z.enum([
    "command.completed",
    "command.failed",
    "runner.started",
    "runner.destroyed",
    "runner.logs",
  ]),
  detail: z.string().max(2000).default(""),
});
export const runnerResourceSample = z.strictObject({
  name: runnerName,
  memoryMb: z.number().min(0).max(1048576),
  cpuPercent: z.number().min(0).max(102400),
  io: z
    .strictObject({
      receivedBytes: z.number().int().nonnegative().optional(),
      sentBytes: z.number().int().nonnegative().optional(),
      diskReadBytes: z.number().int().nonnegative().optional(),
      diskWrittenBytes: z.number().int().nonnegative().optional(),
      throttledPeriods: z.number().int().nonnegative().optional(),
      throttledMicros: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
const resourceCount = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const pressurePercent = z.number().min(0).max(100);
const resourceTimestamp = z.number().int().positive().max(4102444800000);
export const hostResourcesSchema = z
  .strictObject({
    sampledAt: resourceTimestamp,
    bootTime: resourceTimestamp.optional(),
    logicalCpus: z.number().int().min(1).max(4096),
    load: z.tuple([
      z.number().min(0).max(1e6),
      z.number().min(0).max(1e6),
      z.number().min(0).max(1e6),
    ]),
    ioWaitPercent: pressurePercent.optional(),
    memory: z.strictObject({
      total: resourceCount,
      available: resourceCount,
      cached: resourceCount,
      buffers: resourceCount,
      reclaimable: resourceCount,
    }),
    swap: z.strictObject({
      total: resourceCount,
      free: resourceCount,
      inPagesPerSecond: z.number().min(0).max(1e9).optional(),
      outPagesPerSecond: z.number().min(0).max(1e9).optional(),
    }),
    disk: z
      .strictObject({
        total: resourceCount,
        free: resourceCount,
        available: resourceCount,
        inodes: resourceCount,
        freeInodes: resourceCount,
      })
      .optional(),
    pressure: z.strictObject({
      cpu: pressurePercent.optional(),
      memory: pressurePercent.optional(),
      io: pressurePercent.optional(),
    }),
    network: z
      .strictObject({
        receivedBytes: resourceCount,
        sentBytes: resourceCount,
        receiveBytesPerSecond: z.number().min(0).max(1e13).optional(),
        sendBytesPerSecond: z.number().min(0).max(1e13).optional(),
      })
      .optional(),
    oomKills: resourceCount.optional(),
  })
  .refine(
    ({ memory, swap, disk }) =>
      memory.total > 0 &&
      memory.available <= memory.total &&
      swap.free <= swap.total &&
      (!disk ||
        (disk.available <= disk.free &&
          disk.free <= disk.total &&
          disk.freeInodes <= disk.inodes)),
  );
export type HostResources = z.infer<typeof hostResourcesSchema>;
export const runtimeStorageSchema = z
  .strictObject({
    totalBytes: resourceCount,
    availableBytes: resourceCount,
    totalInodes: resourceCount,
    freeInodes: resourceCount,
  })
  .refine(
    (disk) =>
      disk.availableBytes <= disk.totalBytes &&
      disk.freeInodes <= disk.totalInodes,
  );
export type RuntimeStorage = z.infer<typeof runtimeStorageSchema>;
export const heartbeatSchema = z.strictObject({
  version: z.literal(1),
  capabilities: capabilitiesSchema,
  hostResources: hostResourcesSchema.optional(),
  runtimeStorage: runtimeStorageSchema.optional(),
  workerProfiles: workerProfilesSchema.optional(),
  runnerResources: z.array(runnerResourceSample).max(32).optional(),
  events: z.array(eventSchema).max(100),
  runners: z
    .array(z.strictObject({ name: runnerName, running: z.boolean() }))
    .max(100),
  agent: z
    .strictObject({
      scheduling: z.enum(["enabled", "paused", "draining"]),
      upgradeReady: z.literal(true).optional(),
      rollbackReady: z.literal(true).optional(),
      installedRelease: z
        .strictObject({
          id: z.uuid(),
          version: z.string().max(40),
          commit: z.string().regex(/^[a-f0-9]{40}$/),
          sequence: z.number().int().positive(),
          pending: z.literal(true).optional(),
        })
        .optional(),
      upgrade: z
        .strictObject({
          id: z.uuid(),
          version: z.string().max(40),
          state: z.enum(["staged", "failed"]),
        })
        .nullable()
        .default(null),
    })
    .optional(),
});
export const assignmentModes = [
  "global",
  "preferred",
  "dedicated",
  "pool",
  "architecture",
] as const;
export const runnerRoutingOverride = z.enum([
  "default",
  "self-hosted",
  "github-hosted",
]);
export const repositoryEligibilityOverride = z.enum([
  "inherit",
  "allow",
  "deny",
]);
export const publicTrustInput = z.strictObject({
  workflows: z.array(z.number().int().positive()).min(1).max(50),
  branches: z.array(z.string().min(1).max(255)).min(1).max(50),
});
const priority = z.enum(["low", "normal", "high", "critical"]);
const priorityRules = z
  .record(z.string().min(1).max(255), priority)
  .refine((rules) => Object.keys(rules).length <= 50);
export const policySchema = z
  .strictObject({
    priority: priority.optional(),
    provisionRetries: z.number().int().min(0).max(3).optional(),
    branchPriorities: priorityRules.optional(),
    workflowPriorities: priorityRules.optional(),
    jobPriorities: priorityRules.optional(),
    eligibilityOverride: repositoryEligibilityOverride.optional(),
    publicTrust: publicTrustInput
      .extend({
        approvedBy: z.string().min(1),
        approvedAt: z.iso.datetime(),
      })
      .optional(),
    runnerRouting: runnerRoutingOverride.optional(),
    workflowRouting: z
      .record(z.string().regex(/^\d+$/), runnerRoutingOverride)
      .optional(),
    trusted: z.boolean(),
    enabled: z.boolean(),
    paused: z.boolean().default(false),
    branches: z.array(z.string().min(1).max(255)).min(1).max(50),
    events: z.array(z.enum(["push", "workflow_dispatch"])).min(1),
    /** Legacy pin; read as a dedicated assignment when `assignment` is global. */
    serverId: z.uuid().nullable().default(null),
    assignment: z.enum(assignmentModes).default("global"),
    serverIds: z.array(z.uuid()).max(16).default([]),
    fallbackServerId: z.uuid().nullable().default(null),
    architectures: z.array(architecture).min(1).default(["amd64", "arm64"]),
    maximum: z.number().int().min(1).max(16).default(1),
    profile: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,23}$/)
      .nullable()
      .default(null),
    timeoutMinutes: z.number().int().min(1).max(360).nullable().default(null),
  })
  .superRefine((p, ctx) => {
    if (["preferred", "dedicated"].includes(p.assignment) && !p.serverId)
      ctx.addIssue({
        code: "custom",
        path: ["serverId"],
        message: "Preferred and dedicated assignment require a server",
      });
    if (p.assignment === "pool" && !p.serverIds.length)
      ctx.addIssue({
        code: "custom",
        path: ["serverIds"],
        message: "Pool assignment requires at least one server",
      });
  });
export type RepositoryPolicy = z.infer<typeof policySchema>;
export const schedulerSettingsSchema = z.strictObject({
  paused: z.boolean(),
  mode: z.enum(["single", "automatic", "repository"]),
  placementStrategy: z
    .enum(["priority", "least-loaded", "headroom"])
    .optional(),
  activeServerId: z.uuid().nullable().default(null),
  maximum: z.number().int().min(1).max(64),
  failover: z
    .strictObject({
      enabled: z.boolean(),
      fallbackServerId: z.uuid().nullable(),
    })
    .default({ enabled: false, fallbackServerId: null }),
  defaultProfile: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,23}$/)
    .nullable()
    .default(null),
  maxQueueAgeHours: z.number().int().min(1).max(720).default(24),
});
export type SchedulerSettings = z.infer<typeof schedulerSettingsSchema>;
export const switchStates = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "activating",
  "completed",
  "failed",
  "cancelled",
  "blocked",
  "rolled_back",
] as const;
export const pendingSwitchStates = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "activating",
  "blocked",
] as const;
/** States from which a switch may still be cancelled without an irreversible cutover. */
export const cancellableSwitchStates = [
  "requested",
  "validating",
  "draining",
  "waiting_for_cleanup",
  "blocked",
] as const;
export interface CandidateServer {
  id: string;
  name: string;
  state: string;
  priority: number;
  healthy: boolean;
  architecture: string | null;
  load: number;
  headroom?: number;
}
/**
 * Orders the servers that may receive work for one repository, or explains why none may.
 * Precedence: server health and state, then the global mode, then repository assignment.
 * A strict single-active policy is never overridden by repository assignment.
 */
export function selectCandidates(
  settings: SchedulerSettings,
  policy: RepositoryPolicy,
  servers: CandidateServer[],
): { servers: CandidateServer[]; reason: string | null } {
  const usable = servers.filter(
    (s) =>
      s.healthy &&
      ["active", "standby"].includes(s.state) &&
      (!s.architecture ||
        policy.architectures.includes(s.architecture as "amd64" | "arm64")),
  );
  const byId = (id: string | null) =>
    id ? usable.find((s) => s.id === id) : undefined;
  const ordered = (list: CandidateServer[]) =>
    [...list].sort((a, b) => {
      const priority = a.priority - b.priority;
      const load = a.load - b.load;
      if (settings.placementStrategy === "least-loaded")
        return load || priority;
      if (settings.placementStrategy === "headroom")
        return (b.headroom ?? 0) - (a.headroom ?? 0) || load || priority;
      return priority || load;
    });
  const assignment =
    policy.assignment === "global" && policy.serverId
      ? "dedicated"
      : policy.assignment;
  const active = byId(settings.activeServerId);
  const failover =
    settings.failover.enabled && !active
      ? byId(settings.failover.fallbackServerId)
      : undefined;
  const globalTarget = active ?? failover;
  if (settings.mode === "single") {
    if (!settings.activeServerId)
      return { servers: [], reason: "No active execution server is selected" };
    if (
      assignment === "dedicated" &&
      policy.serverId !== settings.activeServerId
    )
      return {
        servers: [],
        reason:
          "Repository is dedicated to another server; strict single-active mode does not allow overrides",
      };
    if (
      assignment === "pool" &&
      !policy.serverIds.includes(settings.activeServerId)
    )
      return {
        servers: [],
        reason:
          "Active server is outside the repository pool; strict single-active mode does not allow overrides",
      };
    if (!globalTarget)
      return {
        servers: [],
        reason:
          "Active server is offline, unhealthy, paused or architecture-incompatible",
      };
    return { servers: [globalTarget], reason: null };
  }
  let list: CandidateServer[];
  if (settings.mode === "automatic" || assignment === "architecture")
    list = ordered(usable);
  else if (assignment === "global") list = globalTarget ? [globalTarget] : [];
  else if (assignment === "preferred")
    list = [byId(policy.serverId), globalTarget].filter(
      (s): s is CandidateServer => !!s,
    );
  else if (assignment === "dedicated")
    list = [byId(policy.serverId)].filter((s): s is CandidateServer => !!s);
  else list = ordered(usable.filter((s) => policy.serverIds.includes(s.id)));
  if (settings.mode === "automatic") {
    if (assignment === "dedicated")
      list = list.filter((s) => s.id === policy.serverId);
    else if (assignment === "pool")
      list = list.filter((s) => policy.serverIds.includes(s.id));
    else if (assignment === "preferred")
      list = [
        ...list.filter((s) => s.id === policy.serverId),
        ...list.filter((s) => s.id !== policy.serverId),
      ];
  }
  const fallback = byId(policy.fallbackServerId);
  if (fallback && !list.some((s) => s.id === fallback.id)) list.push(fallback);
  const unique = list.filter(
    (s, i) => list.findIndex((x) => x.id === s.id) === i,
  );
  return unique.length
    ? { servers: unique, reason: null }
    : {
        servers: [],
        reason:
          assignment === "dedicated"
            ? "Dedicated server is offline, unhealthy, paused or incompatible"
            : "No healthy compatible server satisfies the repository assignment",
      };
}
/** Connection state derived from enrollment, heartbeat freshness and runtime verification. */
export function connectionState(
  server: {
    state: string;
    credential_expires_at?: string | Date | null;
    heartbeat_at?: string | Date | null;
    capabilities?: { verified?: boolean } | null;
  },
  offlineSeconds = 90,
  now = Date.now(),
) {
  if (["revoked", "decommissioned"].includes(server.state)) return server.state;
  if (!server.credential_expires_at) return "pending";
  if (!server.heartbeat_at) return "enrolling";
  if (now - new Date(server.heartbeat_at).getTime() > offlineSeconds * 1000)
    return "offline";
  if (!server.capabilities?.verified) return "unhealthy";
  return "online";
}
export const serverConfigSchema = z.strictObject({
  maximum: z.number().int().min(1).max(16),
  reserveCpu: z.number().min(0.25).max(64),
  reserveMemoryMb: z.number().int().min(512),
  minimumFreeDiskGb: z.number().min(1),
  maxCpuPercent: z.number().min(1).max(100).default(85),
  maxMemoryPercent: z.number().min(1).max(100).default(80),
});
export function compatible(
  labels: string[],
  profile: string,
  arch: string,
  instance = "personal-ci",
) {
  const l = labels.map((x) => x.toLowerCase());
  return (
    ["self-hosted", "linux", instance, profile].every((x) => l.includes(x)) &&
    l.every((x) =>
      [
        "self-hosted",
        "linux",
        instance,
        profile,
        arch === "amd64" ? "x64" : "arm64",
      ].includes(x),
    )
  );
}
export function fits(
  cap: z.infer<typeof capabilitiesSchema>,
  cfg: z.infer<typeof serverConfigSchema>,
  reserved: z.infer<typeof resources> & { count: number },
  request: z.infer<typeof resources>,
) {
  const low = cap.cpu <= 2;
  return (
    cap.verified &&
    cap.linux &&
    cap.cgroupV2 &&
    !cap.pressure &&
    cap.cpuPercent < cfg.maxCpuPercent &&
    cap.memoryPercent < cfg.maxMemoryPercent &&
    reserved.count < Math.min(cfg.maximum, low ? 1 : 16) &&
    reserved.cpu + request.cpu <=
      Math.min(cap.cpu - cfg.reserveCpu, low ? 1.5 : 64) + 1e-6 &&
    reserved.memoryMb + request.memoryMb <=
      cap.memoryMb - cfg.reserveMemoryMb &&
    request.memoryMb <= cap.availableMemoryMb - cfg.reserveMemoryMb &&
    cap.diskGb - reserved.diskGb - request.diskGb >= cfg.minimumFreeDiskGb
  );
}
