import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  fkey,
  identity,
  int8,
  noneOf,
  oneOf,
  tz,
  updatedAt,
} from "./columns.js";
import { jobs, repositories } from "./github.js";
import { servers } from "./servers.js";

export const architectures = ["amd64", "arm64"] as const;
export const runnerStates = [
  "reserved",
  "registration_pending",
  "registered",
  "command_pending",
  "online",
  "busy",
  "terminating",
  "cleanup_pending",
  "destroyed",
  "failed",
  "orphaned",
] as const;
/** Runner states that no longer hold a job slot under `one_runner_per_job`. */
export const releasedRunnerStates = [
  "destroyed",
  "failed",
  "orphaned",
  "terminating",
  "cleanup_pending",
] as const;

export const runnerProfiles = pgTable(
  "runner_profiles",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    architecture: text("architecture", { enum: architectures }).notNull(),
    image: text("image").notNull(),
    cpu: real("cpu").notNull(),
    memoryMb: integer("memory_mb").notNull(),
    diskGb: real("disk_gb").notNull(),
    timeoutMinutes: integer("timeout_minutes").notNull(),
    approved: boolean("approved").notNull().default(false),
  },
  (t) => [
    unique("runner_profiles_name_architecture_key").on(t.name, t.architecture),
    check(
      "runner_profiles_architecture_check",
      oneOf(t.architecture, architectures),
    ),
    check("runner_profiles_cpu_check", sql`cpu > 0`),
    check("runner_profiles_memory_mb_check", sql`memory_mb >= 512`),
    check("runner_profiles_disk_gb_check", sql`disk_gb >= 1`),
    check(
      "runner_profiles_timeout_minutes_check",
      sql`timeout_minutes BETWEEN 1 AND 360`,
    ),
  ],
);

export const runnerProfileVersions = pgTable(
  "runner_profile_versions",
  {
    id: uuid("id").primaryKey(),
    profileId: uuid("profile_id").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [fkey(t.profileId, runnerProfiles.id)],
);

export const runnerInstances = pgTable(
  "runner_instances",
  {
    name: text("name").primaryKey(),
    serverId: uuid("server_id").notNull(),
    repoId: int8("repo_id").notNull(),
    /** Intended job; GitHub may assign another compatible job (`actual_job_id`). */
    jobId: int8("job_id").notNull(),
    actualJobId: int8("actual_job_id"),
    profileId: uuid("profile_id").notNull(),
    githubId: int8("github_id"),
    imageReference: text("image_reference"),
    state: text("state", { enum: runnerStates }).notNull(),
    cpu: real("cpu").notNull(),
    memoryMb: integer("memory_mb").notNull(),
    diskGb: real("disk_gb").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    resourceUsage: jsonb("resource_usage").$type<Record<string, unknown>>(),
    registrationAttempts: integer("registration_attempts").notNull().default(0),
    retryAfter: tz("retry_after"),
    failureReason: text("failure_reason"),
    startedAt: tz("started_at"),
    completedAt: tz("completed_at"),
  },
  (t) => [
    fkey(t.serverId, servers.id),
    fkey(t.repoId, repositories.id),
    fkey(t.jobId, jobs.id),
    fkey(t.actualJobId, jobs.id),
    fkey(t.profileId, runnerProfiles.id),
    uniqueIndex("one_runner_per_job")
      .on(t.jobId)
      .where(noneOf(t.state, releasedRunnerStates)),
    index("active_server_runners").on(t.serverId, t.state),
    index("runner_actual_job").on(t.actualJobId),
    index("runner_requested_job").on(t.jobId),
  ],
);

/** The primary key is the database-level guarantee against duplicate provisioning. */
export const jobReservations = pgTable(
  "job_reservations",
  {
    jobId: int8("job_id").primaryKey(),
    runnerName: text("runner_name")
      .notNull()
      .unique("job_reservations_runner_name_key"),
    serverId: uuid("server_id").notNull(),
  },
  (t) => [
    fkey(t.jobId, jobs.id),
    fkey(t.runnerName, runnerInstances.name),
    fkey(t.serverId, servers.id),
  ],
);

export const runnerLifecycleEvents = pgTable(
  "runner_lifecycle_events",
  {
    id: identity(),
    runnerName: text("runner_name").notNull(),
    state: text("state").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    fkey(t.runnerName, runnerInstances.name),
    index("runner_lifecycle_timing").on(t.runnerName, t.state, t.createdAt),
  ],
);

export const runnerLogChunks = pgTable(
  "runner_log_chunks",
  {
    id: identity(),
    serverId: uuid("server_id").notNull(),
    runnerName: text("runner_name").notNull(),
    sequence: integer("sequence").notNull(),
    text: text("text").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    fkey(t.serverId, servers.id),
    fkey(t.runnerName, runnerInstances.name),
    unique("runner_log_chunks_runner_name_sequence_key").on(
      t.runnerName,
      t.sequence,
    ),
    index("runner_log_history").on(t.runnerName, t.id),
  ],
);

export const registrationFailures = pgTable(
  "registration_failures",
  {
    jobId: int8("job_id").primaryKey(),
    attempts: integer("attempts").notNull().default(1),
    retryAfter: tz("retry_after").notNull(),
    lastError: text("last_error").notNull(),
  },
  (t) => [fkey(t.jobId, jobs.id)],
);

export const jobSchedulingDecisions = pgTable(
  "job_scheduling_decisions",
  {
    jobId: int8("job_id").primaryKey(),
    reason: text("reason").notNull(),
    unschedulable: boolean("unschedulable").notNull().default(false),
    serverId: uuid("server_id"),
    updatedAt: updatedAt(),
  },
  (t) => [
    fkey(t.jobId, jobs.id).onDelete("cascade"),
    fkey(t.serverId, servers.id),
  ],
);
