import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import { conflict, notFound } from "./errors.js";
import { privateAdmission } from "./repository-policy.js";

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const attempt = z.coerce.number().int().min(1).max(2147483647);
const target = `
  SELECT wr.id,wr.repo_id,wr.workflow_id FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
  WHERE wr.id=$1 AND wr.head_repo_id=r.id AND ${privateAdmission}`;
const sameWorkflow = `w.repo_id=t.repo_id AND w.head_repo_id=t.repo_id
  AND (w.id=t.id OR (t.workflow_id IS NOT NULL AND w.workflow_id=t.workflow_id))`;

type Attempt = {
  id: string;
  attempt: number;
  status: string;
  conclusion: string | null;
  branch: string | null;
};
type Job = {
  name: string | null;
  status: string;
  conclusion: string | null;
  queued: string | null;
  started: string | null;
  completed: string | null;
};

function seconds(from: string | null, to: string | null) {
  if (!from || !to) return null;
  const result = (Date.parse(to) - Date.parse(from)) / 1000;
  return Number.isFinite(result) && result >= 0 ? result : null;
}
function measurements(job: Job) {
  return {
    outcome: job.conclusion ?? job.status,
    queueSeconds: seconds(job.queued, job.started),
    runSeconds: seconds(job.started, job.completed),
  };
}
function jobNames(jobs: Job[]) {
  const names = new Map<string, Job | null>();
  for (const job of jobs) {
    if (job.name) names.set(job.name, names.has(job.name) ? null : job);
  }
  return names;
}
export function compareJobs(current: Job[], baseline: Job[]) {
  const after = jobNames(current);
  const before = jobNames(baseline);
  const rows = [...new Set([...after.keys(), ...before.keys()])]
    .sort()
    .map((name) => {
      const a = after.get(name);
      const b = before.get(name);
      if (a === null || b === null)
        return {
          name,
          match: "ambiguous" as const,
          current: null,
          baseline: null,
        };
      return {
        name,
        match:
          a && b
            ? ("matched" as const)
            : a
              ? ("added" as const)
              : ("removed" as const),
        current: a ? measurements(a) : null,
        baseline: b ? measurements(b) : null,
      };
    });
  return {
    rows,
    unnamed:
      current.filter((job) => !job.name).length +
      baseline.filter((job) => !job.name).length,
  };
}

export function runComparisonRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/runs/:id/comparison/options", async (req, res) => {
    const runId = id.parse(req.params.id);
    const result = (
      await db.pool.query<{ attempts: Attempt[] }>(
        `
      WITH target AS (${target})
      SELECT coalesce((SELECT jsonb_agg(to_jsonb(options)-'same'-'updated' ORDER BY same DESC,updated DESC,id DESC,attempt DESC)
      FROM (
        SELECT w.id::text,a.attempt,a.status,a.conclusion,w.branch,(w.id=t.id) AS same,a.updated_at AS updated
        FROM workflow_runs w JOIN workflow_run_attempts a ON a.run_id=w.id
        WHERE ${sameWorkflow}
        ORDER BY same DESC,updated DESC,w.id DESC,a.attempt DESC LIMIT 60
      ) options),'[]') AS attempts
      FROM target t`,
        [runId],
      )
    ).rows[0];
    if (!result) throw notFound("Comparable private workflow run unavailable");
    res.json(result);
  });
  router.get("/runs/:id/comparison", async (req, res) => {
    const runId = id.parse(req.params.id);
    const query = z
      .strictObject({ attempt, baseline: id, baselineAttempt: attempt })
      .parse(req.query);
    if (runId === query.baseline && query.attempt === query.baselineAttempt)
      throw conflict("Select two different workflow run attempts");
    const { rows } = await db.pool.query<
      Attempt & { side: number; jobs: Job[] }
    >(
      `
      WITH target AS (${target}), requested(side,run_id,attempt) AS (
        VALUES (0,$1::bigint,$2::int),(1,$3::bigint,$4::int)
      )
      SELECT x.side,w.id::text,a.attempt,a.status,a.conclusion,w.branch,coalesce((
        SELECT jsonb_agg(to_jsonb(j)-'job_id' ORDER BY j.job_id) FROM (
          SELECT j.job_id,j.metadata->>'name' AS name,j.status,j.conclusion,
            j.metadata->>'queued_at' AS queued,j.metadata->>'started_at' AS started,j.metadata->>'completed_at' AS completed
          FROM job_attempts j WHERE j.run_id=w.id AND j.attempt=a.attempt
          ORDER BY j.job_id LIMIT 501
        ) j
      ),'[]') AS jobs
      FROM target t CROSS JOIN requested x JOIN workflow_runs w ON w.id=x.run_id
      JOIN workflow_run_attempts a ON a.run_id=w.id AND a.attempt=x.attempt
      WHERE ${sameWorkflow} ORDER BY x.side`,
      [runId, query.attempt, query.baseline, query.baselineAttempt],
    );
    const [current, baseline] = rows;
    if (!current || !baseline)
      throw notFound("Both attempts must belong to the same private workflow");
    const summarize = ({
      id,
      attempt,
      status,
      conclusion,
      branch,
      jobs,
    }: Attempt & { jobs: Job[] }) => ({
      id,
      attempt,
      status,
      conclusion,
      branch,
      count: Math.min(jobs.length, 500),
    });
    const capped = current.jobs.length > 500 || baseline.jobs.length > 500;
    res.json({
      current: summarize(current),
      baseline: summarize(baseline),
      capped,
      ...(capped
        ? { rows: [], unnamed: 0 }
        : compareJobs(current.jobs, baseline.jobs)),
    });
  });
  return router;
}
