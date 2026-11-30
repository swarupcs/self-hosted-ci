import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  fkey,
  identity,
  int8,
  oneOf,
  tz,
  updatedAt,
} from "./columns.js";

type Json = Record<string, unknown>;

export const githubOperationKinds = [
  "dispatch",
  "cancel",
  "rerun",
  "rerun-failed",
  "enable",
  "disable",
] as const;
export const githubOperationStates = [
  "requested",
  "pending",
  "confirmed",
  "failed",
  "unconfirmed",
] as const;

/** Database default; the API always validates policies with `policySchema` before writing. */
export const defaultRepositoryPolicy = {
  trusted: false,
  enabled: false,
  branches: ["main"],
  events: ["push", "workflow_dispatch"],
  serverId: null,
  architectures: ["amd64", "arm64"],
  maximum: 1,
};

export const repositories = pgTable("repositories", {
  id: int8("id").primaryKey(),
  name: text("name").notNull(),
  eligible: boolean("eligible").notNull().default(false),
  policy: jsonb("policy")
    .$type<Json>()
    .notNull()
    .default(defaultRepositoryPolicy),
  metadata: jsonb("metadata").$type<Json>().notNull(),
  updatedAt: updatedAt(),
  lastServedAt: tz("last_served_at"),
  nextPollAt: tz("next_poll_at").notNull().defaultNow(),
});

export const repositoryTrustHistory = pgTable(
  "repository_trust_history",
  {
    id: identity(),
    repoId: int8("repo_id").notNull(),
    policy: jsonb("policy").$type<Json>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [fkey(t.repoId, repositories.id)],
);

export const workflows = pgTable(
  "workflows",
  {
    id: int8("id").primaryKey(),
    repoId: int8("repo_id").notNull(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    state: text("state").notNull(),
  },
  (t) => [fkey(t.repoId, repositories.id)],
);

export const workflowRuns = pgTable(
  "workflow_runs",
  {
    id: int8("id").primaryKey(),
    repoId: int8("repo_id").notNull(),
    workflowId: int8("workflow_id"),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    branch: text("branch"),
    event: text("event").notNull(),
    headRepoId: int8("head_repo_id"),
    metadata: jsonb("metadata").$type<Json>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [fkey(t.repoId, repositories.id)],
);

/** Maintained by the `run_attempt_history` trigger (custom SQL in migration 002). */
export const workflowRunAttempts = pgTable(
  "workflow_run_attempts",
  {
    runId: int8("run_id").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    metadata: jsonb("metadata").$type<Json>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "workflow_run_attempts_pkey",
      columns: [t.runId, t.attempt],
    }),
    fkey(t.runId, workflowRuns.id),
  ],
);

/** Metadata observed through the GitHub App at a specific run attempt. */
export const runProvenance = pgTable(
  "run_provenance",
  {
    runId: int8("run_id").notNull(),
    attempt: integer("attempt").notNull(),
    evidence: jsonb("evidence").$type<Json>().notNull(),
    collectedAt: tz("collected_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "run_provenance_pkey", columns: [t.runId, t.attempt] }),
    fkey(t.runId, workflowRuns.id).onDelete("cascade"),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: int8("id").primaryKey(),
    repoId: int8("repo_id").notNull(),
    runId: int8("run_id").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    labels: jsonb("labels").$type<string[]>().notNull(),
    runnerId: int8("runner_id"),
    metadata: jsonb("metadata").$type<Json>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    fkey(t.repoId, repositories.id),
    fkey(t.runId, workflowRuns.id),
    index("jobs_queue").on(t.status, t.updatedAt),
  ],
);

/** Maintained by the `job_attempt_history` trigger (custom SQL in migration 002). */
export const jobAttempts = pgTable(
  "job_attempts",
  {
    jobId: int8("job_id").notNull(),
    attempt: integer("attempt").notNull(),
    runId: int8("run_id").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    runnerId: int8("runner_id"),
    metadata: jsonb("metadata").$type<Json>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "job_attempts_pkey", columns: [t.jobId, t.attempt] }),
    fkey(t.runId, workflowRuns.id),
  ],
);

/** Appended by the `job_attempt_history` trigger on status or conclusion changes. */
export const jobStatusEvents = pgTable(
  "job_status_events",
  {
    id: identity(),
    jobId: int8("job_id").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    conclusion: text("conclusion"),
    createdAt: createdAt(),
  },
  (t) => [index("job_status_history").on(t.jobId, t.createdAt)],
);

export const githubWebhookDeliveries = pgTable("github_webhook_deliveries", {
  id: uuid("id").primaryKey(),
  event: text("event").notNull(),
  receivedAt: tz("received_at").notNull().defaultNow(),
});

/** Coalesced, authenticated workflow_job wake-ups. GitHub REST supplies job authority. */
export const githubJobHints = pgTable(
  "github_job_hints",
  {
    jobId: int8("job_id").primaryKey(),
    repoId: int8("repo_id").notNull(),
    runId: int8("run_id").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    stage: integer("stage").notNull(),
    receivedAt: tz("received_at").notNull().defaultNow(),
    queuedWebhookAt: tz("queued_webhook_at"),
    nextAttemptAt: tz("next_attempt_at").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    fkey(t.repoId, repositories.id),
    index("github_job_hints_due").on(t.nextAttemptAt, t.jobId),
  ],
);

export const githubSyncState = pgTable("github_sync_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: updatedAt(),
});

export const githubOperations = pgTable(
  "github_operations",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind", { enum: githubOperationKinds }).notNull(),
    target: text("target").notNull(),
    repoId: int8("repo_id"),
    state: text("state", { enum: githubOperationStates })
      .notNull()
      .default("requested"),
    detail: jsonb("detail").$type<Json>().notNull().default({}),
    error: text("error"),
    actor: text("actor").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    fkey(t.repoId, repositories.id),
    check("github_operations_kind_check", oneOf(t.kind, githubOperationKinds)),
    check(
      "github_operations_state_check",
      oneOf(t.state, githubOperationStates),
    ),
    index("github_operation_state").on(t.state, t.createdAt),
  ],
);
