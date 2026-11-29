import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, fkey, int8, tz, updatedAt } from "./columns.js";
import { jobs } from "./github.js";

export const jobFailures = pgTable(
  "job_failures",
  {
    jobId: int8("job_id").notNull(),
    attempt: integer("attempt").notNull(),
    category: text("category").notNull(),
    fingerprint: text("fingerprint").notNull(),
    title: text("title").notNull(),
    evidence: text("evidence"),
    nextAction: text("next_action").notNull(),
    retryable: boolean("retryable").notNull().default(false),
    logExcerpt: text("log_excerpt"),
    logFetchedAt: tz("log_fetched_at"),
    state: text("state").notNull().default("new"),
    notes: text("notes"),
    fixingCommit: text("fixing_commit"),
    resolutionUrl: text("resolution_url"),
    resolvedAt: tz("resolved_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.attempt] }),
    fkey(t.jobId, jobs.id),
    index("job_failures_fingerprint").on(t.fingerprint, t.createdAt),
    index("job_failures_recent").on(t.createdAt, t.jobId),
  ],
);

export const failureAnalyses = pgTable(
  "failure_analyses",
  {
    id: uuid("id").primaryKey(),
    jobId: int8("job_id").notNull(),
    contextHash: text("context_hash").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    state: text("state").notNull(),
    result: text("result"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    fkey(t.jobId, jobs.id),
    index("failure_analyses_context").on(t.contextHash, t.createdAt),
    index("failure_analyses_job").on(t.jobId, t.createdAt),
    index("failure_analyses_recent").on(t.createdAt),
  ],
);
