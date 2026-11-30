import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { audit } from "./queue.js";
import { privateAdmission } from "./repository-policy.js";
import { conflict, notFound } from "./errors.js";
import type { GitHubSync } from "./github.js";
import type { Environment } from "./config.js";

const jobId = z.string().regex(/^\d{1,18}$/);
const sha = /^[a-f0-9]{40}$/i;
const imageDigest = /@(sha256:[a-f0-9]{64})$/;
const checksum = /^sha256:[a-f0-9]{64}$/i;
const workflowPath = /^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/;
type Run = { runId: string; attempt: number; repoId: string; repo: string };
type Job = Run & {
  sourceCommit: string | null;
  image: string | null;
  status: string;
  workflowStatus: string | null;
};
type Artifact = {
  id: string;
  name: string;
  digest: string | null;
  expired: boolean;
};
type Evidence = {
  sourceCommit: string | null;
  workflow: { path: string; blob: string; commit: string } | null;
  referencedWorkflows: { path: string; sha: string }[];
  artifacts: Artifact[];
  artifactStatus: "available" | "partial" | "unavailable";
};

export function githubChecksum(value: unknown) {
  return typeof value === "string" && checksum.test(value)
    ? value.toLowerCase()
    : null;
}

async function lookup(db: DB, id: string, attempt?: number) {
  const { rows } = await db.pool.query<Job>(
    `SELECT j.run_id::text AS "runId",ja.attempt,r.id::text AS "repoId",r.name AS repo,
      ja.status, wa.status AS "workflowStatus", wa.metadata->>'head_sha' AS "sourceCommit", ri.image_reference AS image
    FROM jobs j
    JOIN job_attempts ja ON ja.job_id=j.id AND ja.attempt=coalesce($2::int,j.attempt)
    JOIN repositories r ON r.id=j.repo_id
    LEFT JOIN workflow_run_attempts wa ON wa.run_id=j.run_id AND wa.attempt=ja.attempt
    LEFT JOIN LATERAL (
      SELECT ri.image_reference FROM runner_instances ri
      WHERE ri.actual_job_id=ja.job_id AND ri.github_id=ja.runner_id AND ri.repo_id=r.id
      ORDER BY ri.created_at DESC LIMIT 1
    ) ri ON true
    WHERE j.id=$1 AND ${privateAdmission}`,
    [id, attempt ?? null],
  );
  if (!rows[0]) throw notFound("Job attempt provenance is unavailable");
  return rows[0];
}

async function observe(sync: GitHubSync, run: Run): Promise<Evidence> {
  const params = {
    owner: sync.github.c.github.owner,
    repo: run.repo,
    run_id: Number(run.runId),
  };
  const api = sync.github.api.rest;
  const { data } = await api.actions.getWorkflowRunAttempt({
    ...params,
    attempt_number: run.attempt,
  });
  if (
    String(data.repository?.id) !== run.repoId ||
    data.repository.private !== true ||
    String(data.id) !== run.runId ||
    data.run_attempt !== run.attempt ||
    data.status !== "completed"
  )
    throw conflict("The completed GitHub run attempt could not be verified");

  const sourceCommit = sha.test(data.head_sha) ? data.head_sha : null;
  const provenance: Evidence = {
    sourceCommit,
    workflow: null,
    referencedWorkflows: [],
    artifacts: [],
    artifactStatus: "unavailable",
  };
  for (const reference of (data.referenced_workflows ?? []).slice(0, 100)) {
    if (reference.path && sha.test(reference.sha))
      provenance.referencedWorkflows.push({
        path: reference.path.slice(0, 512),
        sha: reference.sha,
      });
  }
  const path = data.path;
  const workflowCommit =
    sourceCommit &&
    String(data.head_repository?.id) === run.repoId &&
    ["push", "workflow_dispatch"].includes(data.event) &&
    workflowPath.test(path)
      ? sourceCommit
      : null;
  const [contents, artifacts] = await Promise.allSettled([
    workflowCommit
      ? api.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path,
          ref: workflowCommit,
        })
      : Promise.resolve(null),
    api.actions.listWorkflowRunArtifacts({ ...params, per_page: 100 }),
  ]);
  if (contents.status === "fulfilled" && contents.value && workflowCommit) {
    const file = contents.value.data;
    if (!Array.isArray(file) && file.type === "file" && sha.test(file.sha))
      provenance.workflow = { path, blob: file.sha, commit: workflowCommit };
  }
  if (artifacts.status === "fulfilled") {
    const list = artifacts.value.data;
    provenance.artifactStatus =
      list.total_count > list.artifacts.length ? "partial" : "available";
    provenance.artifacts = list.artifacts.flatMap((artifact) => {
      if (
        artifact.workflow_run?.repository_id !== undefined &&
        String(artifact.workflow_run.repository_id) !== run.repoId
      )
        return [];
      return [
        {
          id: String(artifact.id),
          name: artifact.name.slice(0, 256),
          expired: artifact.expired,
          digest: githubChecksum(artifact.digest),
        },
      ];
    });
  }
  return provenance;
}

function mergeEvidence(previous: Evidence, current: Evidence): Evidence {
  const artifacts = new Map(
    previous.artifacts.map((artifact) => [artifact.id, artifact]),
  );
  for (const artifact of current.artifacts) {
    const original = artifacts.get(artifact.id);
    if (!original && artifacts.size >= 100) {
      current.artifactStatus = "partial";
      continue;
    }
    artifacts.set(artifact.id, {
      ...artifact,
      digest: original?.digest ?? artifact.digest,
    });
  }
  return {
    sourceCommit: previous.sourceCommit ?? current.sourceCommit,
    workflow: previous.workflow ?? current.workflow,
    referencedWorkflows: previous.referencedWorkflows.length
      ? previous.referencedWorkflows
      : current.referencedWorkflows,
    artifacts: [...artifacts.values()],
    artifactStatus:
      current.artifactStatus === "unavailable"
        ? previous.artifactStatus
        : current.artifactStatus,
  };
}

async function collect(db: DB, sync: GitHubSync, run: Run, actor: string) {
  const evidence = await observe(sync, run);
  await transaction(db, async (c) => {
    // Lock the run before writing so concurrent refreshes cannot replace known evidence.
    const valid = await c.query(
      `SELECT 1 FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
       WHERE wr.id=$1 AND r.id=$2 AND r.name=$3 AND ${privateAdmission} FOR UPDATE OF wr FOR SHARE OF r`,
      [run.runId, run.repoId, run.repo],
    );
    if (!valid.rowCount)
      throw conflict("Repository access changed during collection");
    const prior = (
      await c.query<{ evidence: Evidence }>(
        "SELECT evidence FROM run_provenance WHERE run_id=$1 AND attempt=$2",
        [run.runId, run.attempt],
      )
    ).rows[0];
    await c.query(
      `INSERT INTO run_provenance(run_id,attempt,evidence) VALUES($1,$2,$3)
       ON CONFLICT(run_id,attempt) DO UPDATE SET evidence=excluded.evidence,collected_at=now()`,
      [
        run.runId,
        run.attempt,
        JSON.stringify(
          prior ? mergeEvidence(prior.evidence, evidence) : evidence,
        ),
      ],
    );
    await audit(c, actor, "provenance.collected", run.runId, {
      attempt: run.attempt,
    });
  });
}

export async function autoCollectProvenance(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
) {
  if (
    !sync ||
    !env.BUILD_PROVENANCE_REPOS ||
    Date.now() < sync.github.blockedUntil
  )
    return;
  // One sweeper across manager replicas. Release the connection only after unlocking.
  const c = await db.pool.connect();
  let locked = false;
  try {
    locked = (await c.query("SELECT pg_try_advisory_lock(3458082) AS locked"))
      .rows[0].locked;
    if (!locked) return;
    const runs = await c.query<Run>(
      `SELECT wr.id::text AS "runId",wr.attempt,r.id::text AS "repoId",r.name AS repo
      FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
      WHERE wr.status='completed' AND wr.updated_at>now()-interval '48 hours'
        AND r.id=ANY($1::bigint[]) AND ${privateAdmission}
        AND NOT EXISTS (SELECT 1 FROM run_provenance p WHERE p.run_id=wr.id AND p.attempt=wr.attempt)
      AND NOT EXISTS (SELECT 1 FROM scheduler_state retry
        WHERE retry.key='provenance-retry:'||wr.id||':'||wr.attempt
          AND retry.updated_at>now()-interval '15 minutes')
      ORDER BY wr.updated_at DESC,wr.id DESC LIMIT 3`,
      [env.BUILD_PROVENANCE_REPOS.split(",")],
    );
    await c.query(
      "DELETE FROM scheduler_state WHERE key LIKE 'provenance-retry:%' AND updated_at < now()-interval '48 hours'",
    );
    let unsuccessful = false;
    for (const run of runs.rows) {
      if (Date.now() < sync.github.blockedUntil) break;
      try {
        await collect(db, sync, run, "scheduler");
      } catch {
        await c.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'{}') ON CONFLICT(key) DO UPDATE SET updated_at=now()",
          [`provenance-retry:${run.runId}:${run.attempt}`],
        );
        unsuccessful = true;
      }
    }
    if (unsuccessful) throw new Error("GitHub provenance collection deferred");
  } finally {
    try {
      if (locked) await c.query("SELECT pg_advisory_unlock(3458082)");
      c.release();
    } catch {
      c.release(true);
    }
  }
}

export function provenanceRoutes(db: DB, sync?: GitHubSync): express.Router {
  const router = express.Router();
  router.get("/jobs/:id/provenance", async (req, res) => {
    const id = jobId.parse(req.params.id);
    const attempt = z.coerce
      .number()
      .int()
      .min(1)
      .max(2147483647)
      .optional()
      .parse(req.query.attempt);
    const job = await lookup(db, id, attempt);
    const record = (
      await db.pool.query<{ evidence: Evidence; collected_at: Date }>(
        "SELECT evidence,collected_at FROM run_provenance WHERE run_id=$1 AND attempt=$2",
        [job.runId, job.attempt],
      )
    ).rows[0];
    const owner = sync?.github.c.github.owner;
    const repo = owner
      ? `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(job.repo)}`
      : null;
    const workflow = record?.evidence.workflow ?? null;
    res.json({
      jobId: id,
      runId: job.runId,
      attempt: job.attempt,
      sourceCommit:
        record?.evidence.sourceCommit ??
        (job.sourceCommit && sha.test(job.sourceCommit)
          ? job.sourceCommit
          : null),
      runnerImage: job.image,
      runnerImageDigest: job.image?.match(imageDigest)?.[1] ?? null,
      workflow,
      workflowUrl:
        workflow && repo
          ? `${repo}/blob/${workflow.commit}/${workflow.path}`
          : null,
      runUrl: repo
        ? `${repo}/actions/runs/${job.runId}/attempts/${job.attempt}`
        : null,
      referencedWorkflows: record?.evidence.referencedWorkflows ?? [],
      artifacts: record?.evidence.artifacts ?? [],
      artifactStatus: record?.evidence.artifactStatus ?? "unavailable",
      collectedAt: record?.collected_at ?? null,
      canCollect:
        !!sync &&
        job.status === "completed" &&
        job.workflowStatus === "completed",
    });
  });
  router.post("/jobs/:id/provenance", async (req, res) => {
    if (!sync) throw conflict("Configure the GitHub App to collect provenance");
    const id = jobId.parse(req.params.id);
    const { attempt } = z
      .strictObject({ attempt: z.number().int().positive().max(2147483647) })
      .parse(req.body);
    const job = await lookup(db, id, attempt);
    if (job.status !== "completed" || job.workflowStatus !== "completed")
      throw conflict("Wait for the job and workflow to complete");
    await collect(db, sync, job, res.locals.session.userId);
    res.sendStatus(204);
  });
  return router;
}
