import { z } from "zod";

const profile = z
  .strictObject({
    image: z.string().regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/),
    cpu: z.number().positive().max(64),
    memory_mb: z.number().int().min(512).max(131072),
    workspace_mb: z.number().int().min(512).optional(),
    disk_gb: z.number().int().min(1).max(100).default(8),
    timeout_minutes: z.number().int().min(1).max(360),
  })
  .refine(
    (p) => p.workspace_mb === undefined || p.workspace_mb <= p.memory_mb * 0.75,
    {
      path: ["workspace_mb"],
      message:
        "tmpfs workspace must leave at least 25% of the memory budget available",
    },
  );
export const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  instance: z
    .strictObject({
      name: z
        .string()
        .regex(/^[a-z0-9-]{1,24}$/)
        .default("personal-ci"),
    })
    .default({ name: "personal-ci" }),
  github: z.strictObject({
    owner: z.string().regex(/^[a-zA-Z0-9-]+$/),
    installation_id: z.number().int().positive(),
  }),
  repositories: z
    .strictObject({
      include: z.array(z.string()).default(["*"]),
      exclude: z.array(z.string()).default(["self-hosted-ci"]),
      trusted: z.array(z.string()).default([]),
    })
    .default({ include: ["*"], exclude: ["self-hosted-ci"], trusted: [] }),
  scheduler: z
    .strictObject({
      maximum: z.number().int().min(1).max(16).default(3),
      max_jobs_per_repository: z.number().int().positive().default(1),
      low_resource: z.enum(["auto", "always"]).default("auto"),
      idle_timeout_seconds: z.number().int().min(30).default(300),
      startup_timeout_seconds: z.number().int().min(30).default(120),
      max_attempts: z.number().int().min(1).max(10).default(3),
    })
    .default({
      maximum: 3,
      max_jobs_per_repository: 1,
      low_resource: "auto",
      idle_timeout_seconds: 300,
      startup_timeout_seconds: 120,
      max_attempts: 3,
    }),
  resources: z
    .strictObject({
      reserve_cpu: z.number().min(0.25).default(0.5),
      reserve_memory_mb: z.number().int().min(512).default(1536),
      minimum_free_disk_gb: z.number().min(1).default(15),
      max_cpu_percent: z.number().min(1).max(100).default(90),
      max_memory_percent: z.number().min(1).max(100).default(85),
    })
    .default({
      reserve_cpu: 0.5,
      reserve_memory_mb: 1536,
      minimum_free_disk_gb: 15,
      max_cpu_percent: 90,
      max_memory_percent: 85,
    }),
  retention: z
    .strictObject({
      jobs_days: z.number().int().min(1).default(30),
      runners_days: z.number().int().min(1).default(30),
      audit_days: z.number().int().min(1).default(90),
    })
    .default({ jobs_days: 30, runners_days: 30, audit_days: 90 }),
  polling: z
    .strictObject({
      active_seconds: z.number().int().min(10).default(30),
      idle_seconds: z.number().int().min(30).default(300),
      discovery_seconds: z.number().int().min(60).default(300),
    })
    .default({ active_seconds: 30, idle_seconds: 300, discovery_seconds: 300 }),
  security: z
    .strictObject({
      trusted_branches: z.array(z.string()).min(1).default(["main"]),
      allowed_events: z
        .array(z.enum(["push", "workflow_dispatch"]))
        .min(1)
        .default(["push", "workflow_dispatch"]),
    })
    .default({
      trusted_branches: ["main"],
      allowed_events: ["push", "workflow_dispatch"],
    }),
  runtime: z
    .strictObject({
      socket: z
        .string()
        .startsWith("/")
        .default("/run/self-hosted-ci-runtime/broker.sock"),
      docker_host: z
        .string()
        .regex(/^(auto|unix:\/\/\/run\/user\/[1-9][0-9]*\/docker\.sock)$/)
        .default("auto"),
      workspace: z.literal("tmpfs").default("tmpfs"),
      pids_limit: z.number().int().min(64).max(1024).default(512),
    })
    .default({
      socket: "/run/self-hosted-ci-runtime/broker.sock",
      docker_host: "auto",
      pids_limit: 512,
      workspace: "tmpfs",
    }),
  profiles: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), profile)
    .refine((v) => Object.keys(v).length > 0, "At least one profile required"),
});
export type Config = z.infer<typeof configSchema>;
export type Profile = z.infer<typeof profile>;
