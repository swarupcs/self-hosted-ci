import { transaction, type DB } from "@self-hosted-ci/database";
import { z } from "zod";

const numericId = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
export const stagingRun = z.strictObject({
  repository: numericId,
  run: numericId,
  attempt: z.coerce.number().int().min(1).max(2147483647),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  worker: z.uuid(),
  architecture: z.enum(["amd64", "arm64"]),
});

type StagingRun = z.infer<typeof stagingRun>;
export const stagingMatrix = z
  .tuple([stagingRun, stagingRun])
  .refine(
    ([first, second]) =>
      first.repository === second.repository &&
      first.commit === second.commit &&
      first.architecture !== second.architecture &&
      first.run !== second.run &&
      first.worker.toLowerCase() !== second.worker.toLowerCase(),
  );
export const stagingWorkflowPath =
  ".github/workflows/self-hosted-ci-staging.yml";
const smokeStep = "Verify managed runner";
export const stagingIsolationStep = "Verify runner isolation";

type RunRow = {
  eligible: boolean;
  visibility: string | null;
  quarantined: boolean;
  default_branch: string | null;
  attempt: number;
  branch: string | null;
  event: string;
  head_repo_id: string | null;
  commit: string | null;
  status: string;
  conclusion: string | null;
  path: string | null;
};

type JobRow = {
  id: string;
  runner_id: string | null;
  status: string;
  conclusion: string | null;
  labels: string[];
  smoke_passed: boolean;
  isolation_completed: boolean;
  isolation_passed: boolean;
};

type RunnerRow = {
  name: string;
  server_id: string;
  requested_job: string;
  actual_job: string | null;
  architecture: string;
  state: string;
  reserved_at: Date | null;
  registered_at: Date | null;
  worker_started_at: Date | null;
  worker_removed_at: Date | null;
  reconciled_at: Date | null;
  has_reservation: boolean;
};

export async function inspectStagingRun(
  db: DB,
  expected: StagingRun,
  requireIsolation = false,
) {
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    reason,
    ...expected,
  });
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const {
      rows: [run],
    } = await client.query<RunRow>(
      `SELECT r.eligible,r.metadata->>'visibility' AS visibility,
       (r.metadata->>'visibilityPending') IS NOT DISTINCT FROM 'true' AS quarantined,
       r.metadata->>'default_branch' AS default_branch,wr.attempt,wr.branch,
       wr.event,wr.head_repo_id::text,wr.metadata->>'head_sha' AS commit,
       wr.status,wr.conclusion,w.path
       FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
       LEFT JOIN workflows w ON w.id=wr.workflow_id AND w.repo_id=r.id
       WHERE wr.id=$1 AND r.id=$2`,
      [expected.run, expected.repository],
    );
    if (!run || run.attempt < expected.attempt)
      return report(
        "pending",
        "Waiting for GitHub to synchronize the requested run attempt",
      );
    if (run.attempt > expected.attempt)
      return report(
        "failed",
        "The requested attempt was superseded by a rerun",
      );
    if (
      !run.eligible ||
      run.visibility !== "private" ||
      run.quarantined ||
      run.head_repo_id !== expected.repository ||
      run.commit !== expected.commit ||
      run.event !== "workflow_dispatch" ||
      !run.branch ||
      run.branch !== run.default_branch
    )
      return report(
        "failed",
        "The run did not match the eligible private repository, reviewed commit, default branch, and manual dispatch",
      );
    if (run.path && run.path !== stagingWorkflowPath)
      return report(
        "failed",
        "The run was dispatched from a different workflow file",
      );
    if (run.status === "completed" && run.conclusion !== "success")
      return report("failed", "The staging workflow completed without success");
    if (!run.path || run.status !== "completed")
      return report(
        "pending",
        "Waiting for workflow inventory and a successful completion",
      );

    const { rows: jobs } = await client.query<JobRow>(
      `SELECT id::text,runner_id::text,status,conclusion,labels,
       coalesce(metadata->'steps' @> jsonb_build_array(jsonb_build_object(
         'name',$5::text,'status','completed','conclusion','success')),false) AS smoke_passed,
       coalesce(metadata->'steps' @> jsonb_build_array(jsonb_build_object(
         'name',$6::text,'status','completed')),false) AS isolation_completed,
       coalesce(metadata->'steps' @> jsonb_build_array(jsonb_build_object(
         'name',$6::text,'status','completed','conclusion','success')),false) AS isolation_passed
       FROM jobs WHERE repo_id=$1 AND run_id=$2 AND attempt=$3 AND metadata->>'name'=$4
       ORDER BY id LIMIT 2`,
      [
        expected.repository,
        expected.run,
        expected.attempt,
        `Managed worker smoke (${expected.architecture})`,
        smokeStep,
        stagingIsolationStep,
      ],
    );
    if (!jobs.length || jobs[0]?.status !== "completed")
      return report("pending", "Waiting for the completed managed-worker job");
    const job = jobs[0];
    const architectureLabel =
      expected.architecture === "amd64" ? "x64" : "arm64";
    if (
      jobs.length !== 1 ||
      job.conclusion !== "success" ||
      !job.runner_id ||
      !["self-hosted", "linux", architectureLabel].every((label) =>
        job.labels.some((actual) => actual.toLowerCase() === label),
      )
    )
      return report(
        "failed",
        "The smoke job was ambiguous, unsuccessful, or assigned without the expected self-hosted architecture labels",
      );
    if (!job.smoke_passed)
      return report(
        "pending",
        "Waiting for GitHub's successful smoke-step evidence",
      );
    if (requireIsolation && !job.isolation_passed)
      return report(
        job.isolation_completed ? "failed" : "pending",
        job.isolation_completed
          ? "The assigned runner's isolation step completed without success"
          : "Waiting for GitHub's successful runner isolation step. Use the current staging smoke workflow.",
      );

    const { rows: runners } = await client.query<RunnerRow>(
      `SELECT ri.name,ri.server_id,ri.job_id::text AS requested_job,
       ri.actual_job_id::text AS actual_job,p.architecture,ri.state,
       (SELECT min(e.created_at) FROM runner_lifecycle_events e WHERE e.runner_name=ri.name AND e.state='reserved') AS reserved_at,
       (SELECT min(e.created_at) FROM runner_lifecycle_events e WHERE e.runner_name=ri.name AND e.state='registered') AS registered_at,
       (SELECT min(e.created_at) FROM agent_events e WHERE e.runner_name=ri.name AND e.server_id=ri.server_id AND e.type='runner.started') AS worker_started_at,
       (SELECT min(e.created_at) FROM agent_events e WHERE e.runner_name=ri.name AND e.server_id=ri.server_id AND e.type='runner.destroyed') AS worker_removed_at,
       (SELECT max(e.created_at) FROM runner_lifecycle_events e WHERE e.runner_name=ri.name AND e.state='destroyed') AS reconciled_at,
       EXISTS(SELECT 1 FROM job_reservations WHERE runner_name=ri.name OR job_id=$3) AS has_reservation
       FROM runner_instances ri JOIN runner_profiles p ON p.id=ri.profile_id
       WHERE ri.repo_id=$1 AND ri.github_id=$2
       ORDER BY ri.created_at LIMIT 2`,
      [expected.repository, job.runner_id, job.id],
    );
    if (!runners.length)
      return report(
        "pending",
        "Waiting for a managed runner matching the GitHub assignment",
      );
    const runner = runners[0]!;
    if (
      runners.length !== 1 ||
      runner.server_id !== expected.worker ||
      runner.architecture !== expected.architecture ||
      runner.requested_job !== job.id ||
      (runner.actual_job !== null && runner.actual_job !== job.id) ||
      ["orphaned", "failed"].includes(runner.state)
    )
      return report(
        "failed",
        "The assigned runner did not match the intended job, worker and profile",
      );
    if (runner.state !== "destroyed" || runner.has_reservation)
      return report(
        "pending",
        "Waiting for runner cleanup, GitHub reconciliation and reservation release",
      );
    if (
      runner.actual_job !== job.id ||
      !runner.reserved_at ||
      !runner.registered_at ||
      !runner.worker_started_at ||
      !runner.worker_removed_at ||
      !runner.reconciled_at ||
      runner.reserved_at > runner.registered_at ||
      runner.registered_at > runner.worker_started_at ||
      runner.worker_started_at > runner.worker_removed_at ||
      runner.worker_removed_at > runner.reconciled_at
    )
      return report(
        "failed",
        "The removed runner lacks a complete reservation, registration, assignment and cleanup record",
      );
    return {
      ...expected,
      status: "passed" as const,
      jobId: job.id,
      githubRunnerId: job.runner_id,
      ...(requireIsolation ? { isolationVerified: true as const } : {}),
      runnerName: runner.name,
      reservedAt: runner.reserved_at,
      registeredAt: runner.registered_at,
      workerStartedAt: runner.worker_started_at,
      workerRemovedAt: runner.worker_removed_at,
      reconciledAt: runner.reconciled_at,
    };
  });
}
