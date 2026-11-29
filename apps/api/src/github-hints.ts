import type { PoolClient } from "pg";
import { z } from "zod";
import { privateAdmission } from "./repository-policy.js";
import { notifyQueue } from "./queue-signals.js";

const id = z.number().int().positive();
const workflowJob = z.object({
  action: z.enum(["queued", "in_progress", "completed"]),
  installation: z.object({ id }),
  repository: z.object({
    id,
    private: z.literal(true),
    fork: z.literal(false),
    owner: z.object({ login: z.string() }),
  }),
  workflow_job: z.object({ id, run_id: id }),
});

export function jobStage(status: string | null | undefined) {
  return status === "completed"
    ? 3
    : status === "in_progress"
      ? 2
      : status === "queued"
        ? 1
        : 0;
}

export async function recordJobHint(
  c: PoolClient,
  raw: Buffer,
  delivery: string,
  installation: { owner: string; installation_id: number },
) {
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  const parsed = workflowJob.safeParse(payload);
  if (!parsed.success) return;
  const { action, repository, workflow_job } = parsed.data;
  if (
    parsed.data.installation.id !== installation.installation_id ||
    repository.owner.login.toLowerCase() !== installation.owner.toLowerCase()
  )
    return;
  const result = await c.query(
    `INSERT INTO github_job_hints(job_id,repo_id,run_id,delivery_id,stage,queued_webhook_at)
     SELECT $1,r.id,$3,$4,$5,CASE WHEN $5=1 THEN now() END
     FROM repositories r WHERE r.id=$2 AND ${privateAdmission}
     ON CONFLICT(job_id) DO UPDATE SET
       stage=greatest(github_job_hints.stage,excluded.stage),
       queued_webhook_at=least(github_job_hints.queued_webhook_at,excluded.queued_webhook_at),
       delivery_id=excluded.delivery_id, next_attempt_at=now(), attempts=0
     WHERE github_job_hints.repo_id=excluded.repo_id AND github_job_hints.run_id=excluded.run_id
       AND (excluded.stage>github_job_hints.stage OR
            (github_job_hints.queued_webhook_at IS NULL AND excluded.queued_webhook_at IS NOT NULL))
     RETURNING job_id`,
    [
      workflow_job.id,
      repository.id,
      workflow_job.run_id,
      delivery,
      jobStage(action),
    ],
  );
  if (result.rowCount) await notifyQueue(c, "github");
}
