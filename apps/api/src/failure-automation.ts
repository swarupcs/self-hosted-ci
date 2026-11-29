import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";
import { randomUUID } from "node:crypto";
import { transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import type { Environment } from "./config.js";
import { runFailureAnalysis } from "./failure-ai.js";
import type { GitHubSync } from "./github.js";
import { audit } from "./queue.js";
import { desiredRouting } from "./runner-routing.js";

const automatic = "failure-automation";
export const rerunnableRunnerErrors = [
  "WORKER_DISCONNECTED",
  "WORKER_OFFLINE",
  "RUNTIME_BROKER_UNAVAILABLE",
  "ROOTLESS_DOCKER_UNAVAILABLE",
];
const aiCategories = [
  "typescript",
  "test",
  "browser",
  "dependency",
  "lockfile",
  "runtime",
  "worker_connectivity",
  "resource_oom",
  "resource_disk",
  "migration",
  "github_rate_limit",
];

export function permitsAutomation(
  row: {
    policy: unknown;
    eligible: boolean;
    branch: string;
    event: "push" | "workflow_dispatch";
    workflow_id: string;
    repo_metadata?: Record<string, unknown>;
  },
  rerun = false,
) {
  const policy = policySchema.safeParse(row.policy);
  return !!(
    row.eligible &&
    policy.success &&
    policy.data.trusted &&
    policy.data.enabled &&
    !policy.data.paused &&
    policy.data.branches.includes(row.branch) &&
    policy.data.events.includes(row.event) &&
    (!rerun ||
      desiredRouting(
        policy.data,
        row.eligible,
        Number(row.workflow_id),
        row.repo_metadata,
      ) === "self-hosted")
  );
}

async function automaticRerun(db: DB, sync: GitHubSync, repos: string[]) {
  if (!repos.length || Date.now() < sync.github.blockedUntil) return;
  const recovery = await transaction(db, async (client) => {
    // One active claim globally. Keep a durable audit record before calling
    // GitHub so a lost response cannot cause a duplicate request.
    await client.query("SELECT pg_advisory_xact_lock(192734,11)");
    const permissions = (
      await client.query(
        "SELECT value FROM github_sync_state WHERE key='permissions'",
      )
    ).rows[0]?.value;
    if (permissions?.actions !== "write") return;
    const scheduler = (
      await client.query(
        "SELECT value FROM system_settings WHERE key='scheduler'",
      )
    ).rows[0]?.value;
    if (scheduler?.paused !== false) return;
    const candidates = (
      await client.query(
        `SELECT j.id,j.repo_id,j.run_id,wr.attempt,wr.workflow_id,wr.branch,wr.event,r.name,r.policy,(${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,r.metadata AS repo_metadata,
         ri.failure_reason,ri.name AS runner
       FROM jobs j JOIN workflow_runs wr ON wr.id=j.run_id JOIN repositories r ON r.id=j.repo_id
       JOIN runner_instances ri ON ri.actual_job_id=j.id
       JOIN servers s ON s.id=ri.server_id
       WHERE j.repo_id=ANY($1::bigint[]) AND wr.head_repo_id=j.repo_id
       AND wr.status='completed' AND wr.attempt=j.attempt AND j.status='completed' AND j.conclusion='failure'
       AND j.updated_at BETWEEN now()-interval '24 hours' AND now()-interval '1 minute'
       AND j.labels ? 'self-hosted' AND j.labels ? $2 AND ri.state IN ('destroyed','failed')
       AND s.state IN ('active','standby') AND s.heartbeat_at>=now()-interval '45 seconds'
       AND s.capabilities->>'verified'='true' AND s.credential_expires_at>now()
       AND coalesce(s.capabilities->'runtimeStatus'->'recovery'->>'phase','recovered')='recovered'
       AND coalesce(s.capabilities->>'pressure','false')='false'
       AND coalesce(s.agent_state->>'scheduling','enabled')='enabled'
       AND ri.failure_reason=ANY($3::text[])
       AND NOT EXISTS(SELECT 1 FROM job_reservations jr JOIN jobs x ON x.id=jr.job_id WHERE x.run_id=wr.id)
       AND NOT EXISTS(SELECT 1 FROM github_operations o WHERE o.target=wr.id::text
         AND (o.actor=$4 OR (o.kind IN ('rerun','rerun-failed') AND o.state IN ('requested','pending'))))
       ORDER BY j.updated_at LIMIT 10`,
        [repos, sync.github.c.instance.name, rerunnableRunnerErrors, automatic],
      )
    ).rows;
    const job = candidates.find((row) => permitsAutomation(row, true));
    if (!job) return;
    const id = randomUUID();
    const detail = {
      attempt: job.attempt,
      jobId: Number(job.id),
      runner: job.runner,
      reason: job.failure_reason,
    };
    await client.query(
      "INSERT INTO github_operations(id,kind,target,repo_id,actor,state,detail) VALUES($1,'rerun',$2,$3,$4,'pending',$5)",
      [id, job.run_id, job.repo_id, automatic, JSON.stringify(detail)],
    );
    await audit(client, automatic, "run.rerun", job.run_id, detail);
    return { ...job, operation: id };
  });
  if (!recovery) return;
  try {
    await sync.github.api.request(
      "POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun",
      {
        owner: sync.github.c.github.owner,
        repo: recovery.name,
        job_id: Number(recovery.id),
      },
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status && status >= 400 && status < 500 && status !== 408)
      await db.pool.query(
        "UPDATE github_operations SET state='failed',error=$2,updated_at=now() WHERE id=$1",
        [recovery.operation, `GitHub rejected the automated rerun (${status})`],
      );
    // Unknown responses stay pending for ordinary operation reconciliation.
  }
}

export async function failureAutomation(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
) {
  const rerunRepos = env.CI_AUTO_RERUN_REPOS?.split(",") ?? [];
  if (sync && rerunRepos.length) await automaticRerun(db, sync, rerunRepos);
  const aiRepos = env.CI_AUTO_AI_REPOS?.split(",") ?? [];
  if (!process.env.CI_FAILURE_AI || !aiRepos.length) return;
  const rows = (
    await db.pool.query(
      `SELECT j.id,f.category,f.title,f.evidence,f.next_action,wr.branch,wr.event,wr.workflow_id,(${privateAdmission} AND ${runAfterRepositoryReview}) AS eligible,r.policy,r.metadata AS repo_metadata,
     runner.profile,runner.architecture
     FROM job_failures f JOIN jobs j ON j.id=f.job_id AND j.attempt=f.attempt
     JOIN workflow_runs wr ON wr.id=j.run_id JOIN repositories r ON r.id=j.repo_id
     LEFT JOIN LATERAL (
       SELECT p.name AS profile,p.architecture FROM runner_instances ri JOIN runner_profiles p ON p.id=ri.profile_id
       WHERE ri.actual_job_id=j.id ORDER BY ri.created_at DESC LIMIT 1
     ) runner ON true
     WHERE j.repo_id=ANY($1::bigint[]) AND r.id=wr.head_repo_id AND j.status='completed' AND j.conclusion='failure'
     AND f.category=ANY($2::text[]) AND f.created_at>=now()-interval '24 hours'
     AND NOT EXISTS(SELECT 1 FROM failure_analyses a WHERE a.job_id=j.id)
     ORDER BY f.created_at LIMIT 8`,
      [aiRepos, aiCategories],
    )
  ).rows;
  const row = rows.find((candidate) => permitsAutomation(candidate));
  if (row) {
    await runFailureAnalysis(
      db,
      String(row.id),
      {
        eligible: true,
        job: { profile: row.profile, architecture: row.architecture },
        failure: {
          category: row.category,
          title: row.title,
          evidence: row.evidence,
          next_action: row.next_action,
        },
      },
      automatic,
    ).catch(() => {
      /* Provider and budget failures are isolated from scheduling. */
    });
  }
}
