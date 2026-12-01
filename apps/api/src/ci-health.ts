import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import { privateAdmission } from "./repository-policy.js";

const day = 86_400_000;
const range = z.enum(["7", "30"]).default("7").transform(Number);

// Only called with fixed SQL column expressions. PostgreSQL accepts non-finite timestamps.
function timestamp(value: string) {
  return `CASE WHEN pg_input_is_valid(${value},'timestamptz')
    THEN CASE WHEN isfinite((${value})::timestamptz) THEN (${value})::timestamptz END END`;
}
const owned = `${privateAdmission} AND wr.head_repo_id=r.id`;
const workflowName =
  "left(coalesce(w.name,wr.metadata->>'name','Workflow '||wr.workflow_id::text),200)";
const observed = 5000;
const junitLimit = 120;

type Trend = {
  repository: string;
  workflow: string;
  repositoryId: string;
  workflowId: string;
  currentRuns: number;
  previousRuns: number;
  currentSuccesses: number;
  previousSuccesses: number;
  currentDuration: number | null;
  previousDuration: number | null;
  currentQueue: number | null;
  previousQueue: number | null;
};
export async function workflowTrends(db: DB, days: number, now: Date) {
  const current = new Date(+now - days * day);
  const previous = new Date(+now - 2 * days * day);
  const { rows } = await db.pool.query<
    Trend & { total: number; sampled: number }
  >(
    `
    WITH eligible AS (
      SELECT wr.id,wr.attempt,r.id AS repo_id,wr.workflow_id,r.name AS repository,
        ${workflowName} AS workflow,${timestamp("wr.metadata->>'created_at'")} AS created
      FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
      LEFT JOIN workflows w ON w.id=wr.workflow_id AND w.repo_id=r.id
      WHERE ${owned} AND wr.updated_at>=$1 AND wr.workflow_id IS NOT NULL
        AND wr.status='completed' AND wr.event='push' AND wr.branch=coalesce(r.metadata->>'default_branch','main')
    ), selected AS (
      SELECT e.*,wr.conclusion FROM eligible e JOIN workflow_runs wr ON wr.id=e.id
      WHERE created >= $1 AND created < $3 ORDER BY created DESC,e.id DESC LIMIT $4+1
    ), measured AS (
      SELECT s.*,s.created >= $2 AS recent,jobs.duration,jobs.queue
      FROM (SELECT * FROM selected ORDER BY created DESC,id DESC LIMIT $4) s
      LEFT JOIN LATERAL (
        SELECT extract(epoch FROM (max(finished) FILTER (WHERE finished>=started))
              -(min(started) FILTER (WHERE finished>=started)))::float8 AS duration,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM started-queued)::float8)
            FILTER (WHERE started>=queued) AS queue
        FROM (
          SELECT ${timestamp("j.metadata->>'completed_at'")} AS finished,
            ${timestamp("j.metadata->>'started_at'")} AS started,
            ${timestamp("j.metadata->>'queued_at'")} AS queued
          FROM jobs j WHERE j.run_id=s.id AND j.repo_id=s.repo_id AND j.attempt=s.attempt AND j.status='completed'
        ) timings
      ) jobs ON true
    ), grouped AS (
      SELECT repo_id::text AS "repositoryId",workflow_id::text AS "workflowId",
        max(repository) AS repository,max(workflow) AS workflow,
        count(*) FILTER (WHERE recent)::int AS "currentRuns",count(*) FILTER (WHERE NOT recent)::int AS "previousRuns",
        count(*) FILTER (WHERE recent AND conclusion='success')::int AS "currentSuccesses",
        count(*) FILTER (WHERE NOT recent AND conclusion='success')::int AS "previousSuccesses",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration) FILTER (WHERE recent) AS "currentDuration",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration) FILTER (WHERE NOT recent) AS "previousDuration",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY queue) FILTER (WHERE recent) AS "currentQueue",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY queue) FILTER (WHERE NOT recent) AS "previousQueue"
      FROM measured GROUP BY repo_id,workflow_id
    )
    SELECT *,count(*) OVER()::int AS total,(SELECT count(*)::int FROM selected) AS sampled FROM grouped
    ORDER BY "currentRuns"-"currentSuccesses" DESC,"currentRuns" DESC,"repositoryId","workflowId" LIMIT 50`,
    [previous, current, now, observed],
  );
  const result = rows.map(
    ({ total: _total, sampled: _sampled, ...row }) => row,
  );
  return {
    current,
    previous,
    to: now,
    workflows: result,
    capped:
      (rows[0]?.sampled ?? 0) > observed ||
      (rows[0]?.total ?? 0) > result.length,
  };
}

type Flake = {
  repository: string;
  workflow: string;
  source: string;
  name: string;
  occurrences: number;
  runId: string;
  failedAttempt: number;
  passedAttempt: number;
};
export async function flakyTests(db: DB, days: number, now: Date) {
  const result = (
    await db.pool.query<{ tests: Flake[]; sampled: number; total: number }>(
      `
    WITH selected AS (
      SELECT o.id,o.source,o.run_id,o.attempt,o.payload,o.created_at,wr.workflow_id,r.id AS repo_id,
        r.name AS repository,${workflowName} AS workflow
      FROM ci_observations o JOIN workflow_runs wr ON wr.id=o.run_id JOIN repositories r ON r.id=wr.repo_id
      JOIN workflow_run_attempts a ON a.run_id=o.run_id AND a.attempt=o.attempt AND a.status='completed'
      LEFT JOIN workflows w ON w.id=wr.workflow_id AND w.repo_id=r.id
      WHERE o.created_at >= $1 AND o.created_at < $2 AND o.kind='junit' AND wr.attempt>1 AND ${owned}
        AND wr.metadata->>'head_sha' ~ '^[a-fA-F0-9]{40}$'
        AND coalesce(a.metadata->>'head_sha',wr.metadata->>'head_sha')=wr.metadata->>'head_sha'
      ORDER BY o.created_at DESC,o.id DESC LIMIT $3+1
    ), observations AS (
      SELECT s.repo_id,s.repository,s.workflow_id,s.workflow,s.run_id,s.source,s.attempt,
        left(c->>'name',300) AS name,c->>'id' AS test,c->>'outcome' AS outcome,s.created_at
      FROM (SELECT * FROM selected ORDER BY created_at DESC,id DESC LIMIT $3) s
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'cases')='array' THEN s.payload->'cases' ELSE '[]' END) c
      WHERE c->>'id' ~ '^[a-f0-9]{64}$' AND c->>'outcome' IN ('failed','passed') AND nullif(c->>'name','') IS NOT NULL
    ), attempts AS (
      SELECT repo_id,repository,coalesce(workflow_id,-run_id) AS workflow_key,workflow,run_id,source,test,attempt,
        max(name) AS name,max(created_at) AS at,bool_or(outcome='failed') AS failed
      FROM observations GROUP BY repo_id,repository,workflow_key,workflow,run_id,source,test,attempt
    ), ordered AS (
      SELECT *, max(attempt) FILTER (WHERE failed) OVER(PARTITION BY run_id,source,test ORDER BY attempt
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS failed_attempt
      FROM attempts
    ), evidence AS (
      SELECT DISTINCT ON (run_id,source,test) * FROM ordered WHERE NOT failed AND failed_attempt IS NOT NULL
      ORDER BY run_id,source,test,attempt DESC
    ), latest AS (
      SELECT *,count(*) OVER(PARTITION BY repo_id,workflow_key,source,test)::int AS occurrences,
        row_number() OVER(PARTITION BY repo_id,workflow_key,source,test ORDER BY at DESC,run_id DESC) AS rank
      FROM evidence
    ), summary AS (
      SELECT repository,workflow,source,name,occurrences,run_id::text AS "runId",failed_attempt AS "failedAttempt",attempt AS "passedAttempt",at
      FROM latest WHERE rank=1
    )
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(list)-'at' ORDER BY occurrences DESC,at DESC,"runId",source,name)
        FROM (SELECT * FROM summary ORDER BY occurrences DESC,at DESC,"runId",source,name LIMIT 50) list),'[]') AS tests,
      (SELECT count(*)::int FROM summary) AS total,(SELECT count(*)::int FROM selected) AS sampled`,
      [new Date(+now - days * day), now, junitLimit],
    )
  ).rows[0]!;
  return {
    tests: result.tests,
    capped: result.sampled > junitLimit || result.total > result.tests.length,
  };
}

export function ciHealthRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/analytics/ci-health", async (req, res) => {
    const days = range.parse(req.query.days);
    const now = new Date();
    const [trends, flakes] = await Promise.all([
      workflowTrends(db, days, now),
      flakyTests(db, days, now),
    ]);
    res.json({ days, trends, flakes });
  });
  return router;
}
