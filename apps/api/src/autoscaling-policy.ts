import { z } from "zod";
import type { PoolClient } from "pg";
import { policySchema, type SchedulerSettings } from "@self-hosted-ci/shared";
import { desiredRouting } from "./runner-routing.js";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";

const autoscaleSettings = z.strictObject({
  apply: z.boolean().default(false),
  hourlyBudgetCents: z.number().int().positive().max(1_000_000),
  workerHourlyCents: z
    .record(z.uuid(), z.number().int().positive().max(100_000))
    .refine((rates) => {
      const count = Object.keys(rates).length;
      return count > 0 && count <= 50;
    }),
  waitSeconds: z.number().int().min(30).max(3600).default(120),
  idleMinutes: z.number().int().min(5).max(1440).default(20),
});

export function parseAutoscaling(raw: string | undefined) {
  return raw ? autoscaleSettings.parse(JSON.parse(raw)) : undefined;
}

type ScaleJob = {
  id: string;
  repo_id: string;
  labels: string[];
  refreshed_at: Date;
  running: number;
  failures: number | null;
  policy: Record<string, unknown>;
  metadata: Record<string, unknown>;
  workflow_id: number | undefined;
  branch: string;
  event: string;
};

export async function loadAutoscaleJobs(
  c: PoolClient,
  settings: SchedulerSettings,
  minimumWait: number,
  instance: string,
  jobId?: string,
  lockJob = false,
) {
  const queued = await c.query<ScaleJob>(
    `SELECT j.id::text,j.repo_id::text,j.labels,j.updated_at AS refreshed_at,f.attempts AS failures,(SELECT count(*)::int FROM runner_instances ri WHERE ri.repo_id=j.repo_id AND ri.state NOT IN ('destroyed','failed','orphaned')) AS running,r.policy,r.metadata,wr.workflow_id,wr.branch,wr.event
       FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
       LEFT JOIN registration_failures f ON f.job_id=j.id
       WHERE ($4::bigint IS NULL OR j.id=$4) AND j.status='queued' AND j.attempt=wr.attempt AND wr.head_repo_id=r.id
         AND ${privateAdmission} AND ${runAfterRepositoryReview}
         AND j.labels ? 'self-hosted' AND j.labels ? $1
         AND (f.retry_after IS NULL OR f.retry_after<=now())
         AND NOT EXISTS(SELECT 1 FROM job_reservations jr WHERE jr.job_id=j.id)
         AND coalesce(CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz')
           THEN (j.metadata->>'queued_at')::timestamptz END,j.updated_at)
           BETWEEN now()-$3::int*interval '1 hour' AND now()-$2::int*interval '1 second'
       ORDER BY j.updated_at,j.id LIMIT 100 ${lockJob ? "FOR SHARE OF j,wr,r" : ""}`,
    [instance, minimumWait, settings.maxQueueAgeHours, jobId ?? null],
  );
  return queued.rows.flatMap((job) => {
    const policy = policySchema.safeParse(job.policy).data;
    return policy?.trusted &&
      policy.enabled &&
      !policy.paused &&
      job.running < policy.maximum &&
      (job.failures == null || job.failures < (policy.provisionRetries ?? 3)) &&
      policy.branches.includes(job.branch) &&
      policy.events.some((event) => event === job.event) &&
      desiredRouting(job.policy, true, job.workflow_id, job.metadata) ===
        "self-hosted"
      ? [{ job, policy }]
      : [];
  });
}

export type ScaleDemandJob = Awaited<
  ReturnType<typeof loadAutoscaleJobs>
>[number];
