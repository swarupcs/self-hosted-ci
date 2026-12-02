import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import { markdownText } from "./report-markdown.js";
import { notFound } from "./errors.js";
import {
  privateAdmission,
  privateRunAfterReview,
} from "./repository-policy.js";

const day = 86_400_000;
const range = z.enum(["7", "30"]).default("7").transform(Number);
const repositoryId = z
  .string()
  .regex(/^[1-9]\d{0,17}$/)
  .optional();
const reportQuery = z.object({ days: range, repository: repositoryId });
type RepositoryScope = { id: string; name: string } | null;

async function reportScope(
  db: DB,
  id: string | undefined,
): Promise<RepositoryScope> {
  if (!id) return null;
  const {
    rows: [repository],
  } = await db.pool.query<{ id: string; name: string }>(
    `SELECT r.id::text,r.name FROM repositories r WHERE r.id=$1 AND ${privateAdmission}`,
    [id],
  );
  if (!repository) throw notFound("CI report repository unavailable");
  return repository;
}

// Only called with fixed SQL column expressions. PostgreSQL accepts non-finite timestamps.
function timestamp(value: string) {
  return `CASE WHEN pg_input_is_valid(${value},'timestamptz')
    THEN CASE WHEN isfinite((${value})::timestamptz) THEN (${value})::timestamptz END END`;
}
const owned = `${privateAdmission} AND wr.head_repo_id=r.id`;
const workflowName =
  "left(coalesce(w.name,wr.metadata->>'name','Workflow '||wr.workflow_id::text,'Run #'||wr.id::text),200)";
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
async function workflowTrends(
  db: DB,
  days: number,
  now: Date,
  scope: RepositoryScope,
) {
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
      WHERE ${owned} AND ($5::bigint IS NULL OR r.id=$5) AND wr.updated_at>=$1 AND wr.workflow_id IS NOT NULL
        AND wr.status='completed' AND wr.event='push' AND wr.branch=coalesce(r.metadata->>'default_branch','main')
    ), selected AS (
      SELECT e.*,wr.conclusion FROM eligible e JOIN workflow_runs wr ON wr.id=e.id
      WHERE created >= $1 AND created < $3 ORDER BY created DESC,e.id DESC LIMIT $4+1
    ), sample AS MATERIALIZED (
      SELECT * FROM selected ORDER BY created DESC,id DESC LIMIT $4
    ), timings AS (
      SELECT j.run_id,${timestamp("j.metadata->>'completed_at'")} AS finished,
        ${timestamp("j.metadata->>'started_at'")} AS started,${timestamp("j.metadata->>'queued_at'")} AS queued
      FROM jobs j JOIN sample s ON j.run_id=s.id AND j.repo_id=s.repo_id AND j.attempt=s.attempt
      WHERE j.status='completed' AND j.updated_at >= $1
    ), runtime AS (
      SELECT run_id,extract(epoch FROM (max(finished) FILTER (WHERE finished>=started))
          -(min(started) FILTER (WHERE finished>=started)))::float8 AS duration,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM started-queued)::float8)
          FILTER (WHERE started>=queued) AS queue
      FROM timings GROUP BY run_id
    ), measured AS (
      SELECT s.*,s.created >= $2 AS recent,runtime.duration,runtime.queue
      FROM sample s LEFT JOIN runtime ON runtime.run_id=s.id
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
    [previous, current, now, observed, scope?.id ?? null],
  );
  let capped = false;
  const workflows = rows.map(({ total, sampled, ...row }) => {
    capped ||= sampled > observed || total > rows.length;
    return row;
  });
  return { current, previous, to: now, workflows, capped };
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
async function flakyTests(
  db: DB,
  days: number,
  now: Date,
  scope: RepositoryScope,
) {
  const result = (
    await db.pool.query<{ tests: Flake[]; sampled: number; total: number }>(
      `
    WITH selected AS (
      SELECT o.id,o.source,o.run_id,o.attempt,o.payload,o.created_at,wr.workflow_id,r.id AS repo_id,
        r.name AS repository,${workflowName} AS workflow,count(*) OVER(PARTITION BY o.run_id) AS reports
      FROM ci_observations o JOIN workflow_runs wr ON wr.id=o.run_id JOIN repositories r ON r.id=wr.repo_id
      JOIN workflow_run_attempts a ON a.run_id=o.run_id AND a.attempt=o.attempt AND a.status='completed'
      LEFT JOIN workflows w ON w.id=wr.workflow_id AND w.repo_id=r.id
      WHERE o.created_at >= $1 AND o.created_at < $2 AND o.kind='junit' AND wr.attempt>1 AND ${privateRunAfterReview} AND ($4::bigint IS NULL OR r.id=$4)
        AND wr.metadata->>'head_sha' ~ '^[a-fA-F0-9]{40}$'
        AND coalesce(a.metadata->>'head_sha',wr.metadata->>'head_sha')=wr.metadata->>'head_sha'
      ORDER BY o.created_at DESC,o.id DESC LIMIT $3+1
    ), observations AS (
      SELECT s.repo_id,s.repository,s.workflow_id,s.workflow,s.run_id,s.source,s.attempt,
        left(c->>'name',300) AS name,c->>'id' AS test,c->>'outcome' AS outcome,s.created_at
      FROM (SELECT sample.*,count(*) OVER(PARTITION BY run_id) AS included FROM
        (SELECT * FROM selected ORDER BY created_at DESC,id DESC LIMIT $3) sample) s
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'cases')='array' THEN s.payload->'cases' ELSE '[]' END) c
      WHERE s.included=s.reports AND c->>'id' ~ '^[a-f0-9]{64}$' AND c->>'outcome' IN ('failed','passed') AND nullif(c->>'name','') IS NOT NULL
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
      [new Date(+now - days * day), now, junitLimit, scope?.id ?? null],
    )
  ).rows[0]!;
  return {
    tests: result.tests,
    capped: result.sampled > junitLimit || result.total > result.tests.length,
  };
}

async function runnerUsage(
  db: DB,
  days: number,
  now: Date,
  scope: RepositoryScope,
) {
  const start = new Date(+now - days * day);
  const { rows } = await db.pool.query<{
    architecture: string;
    jobs: number;
    measured: number;
    seconds: number;
  }>(
    `
    WITH matched AS (
      SELECT evidence.architecture,${timestamp("j.metadata->>'started_at'")} AS started,
        ${timestamp("j.metadata->>'completed_at'")} AS finished,evidence.runner_finished
      FROM jobs j JOIN workflow_runs wr ON wr.id=j.run_id AND wr.repo_id=j.repo_id
      JOIN repositories r ON r.id=j.repo_id
      JOIN LATERAL (
        SELECT p.architecture,ri.completed_at AS runner_finished FROM runner_instances ri
        JOIN runner_profiles p ON p.id=ri.profile_id
        WHERE ri.actual_job_id=j.id AND ri.github_id=j.runner_id AND ri.repo_id=j.repo_id AND ri.started_at IS NOT NULL
        ORDER BY ri.created_at DESC,ri.name LIMIT 1
      ) evidence ON true
      WHERE ${owned} AND ($3::bigint IS NULL OR r.id=$3) AND j.status='completed' AND j.updated_at >= $1
    ), durations AS (
      SELECT architecture,CASE WHEN finished >= started THEN extract(epoch FROM finished-started)::float8 END AS seconds
      FROM matched WHERE coalesce(finished,runner_finished) >= $1 AND coalesce(finished,runner_finished) < $2
    )
    SELECT architecture,count(*)::int AS jobs,count(seconds)::int AS measured,coalesce(sum(seconds),0)::float8 AS seconds
    FROM durations GROUP BY architecture ORDER BY architecture`,
    [start, now, scope?.id ?? null],
  );
  return { start, to: now, usage: rows };
}

async function report(db: DB, days: number, scope: RepositoryScope) {
  const now = new Date();
  const [trends, flakes] = await Promise.all([
    workflowTrends(db, days, now, scope),
    flakyTests(db, days, now, scope),
  ]);
  return { days, trends, flakes, repository: scope };
}

const successRate = (success: number, count: number) =>
  count ? Math.round((success / count) * 100) + "%" : "No data";
const time = (seconds: number | null) =>
  seconds === null ? "No data" : Math.round(seconds) + " s";

function weeklyMarkdown({
  trends,
  flakes,
  repository,
}: Awaited<ReturnType<typeof report>>) {
  const format = (date: Date) => date.toISOString().slice(0, 10);
  const table = (headers: string[], rows: string[][]) => [
    "| " + headers.join(" | ") + " |",
    "| " + headers.map(() => "---").join(" | ") + " |",
    ...rows.map((row) => "| " + row.join(" | ") + " |"),
  ];
  return [
    "# Weekly CI summary",
    "",
    ...(repository
      ? [`Repository · ${markdownText(repository.name)}`, ""]
      : []),
    `Current period (UTC) · ${format(trends.current)} to ${format(trends.to)}`,
    `Previous period (UTC) · ${format(trends.previous)} to ${format(trends.current)}`,
    "",
    "## Workflow trends",
    "",
    ...(trends.workflows.length
      ? table(
          [
            "Workflow",
            "Completed runs",
            "Success rate",
            "Median job span",
            "Median queue time",
          ],
          trends.workflows.map((w) => [
            markdownText(w.repository) + " · " + markdownText(w.workflow),
            w.previousRuns + " → " + w.currentRuns,
            successRate(w.previousSuccesses, w.previousRuns) +
              " → " +
              successRate(w.currentSuccesses, w.currentRuns),
            time(w.previousDuration) + " → " + time(w.currentDuration),
            time(w.previousQueue) + " → " + time(w.currentQueue),
          ]),
        )
      : ["No completed default-branch push runs were observed."]),
    ...(trends.capped
      ? [
          "",
          "Workflow trends include up to 50 workflows and 5,000 recent runs.",
        ]
      : []),
    "",
    "## Retry-confirmed flaky tests",
    "",
    ...(flakes.tests.length
      ? table(
          ["Test", "Workflow", "Source", "Affected runs", "Latest evidence"],
          flakes.tests.map((t) => [
            markdownText(t.name),
            markdownText(t.repository) + " · " + markdownText(t.workflow),
            markdownText(t.source),
            String(t.occurrences),
            `Run #${t.runId} · failed on attempt ${t.failedAttempt}, passed on ${t.passedAttempt}`,
          ]),
        )
      : ["No retry-confirmed failures were found in the JUnit observations."]),
    ...(flakes.capped
      ? [
          "",
          "Flaky-test results include up to 50 tests from 120 recent eligible JUnit reports.",
        ]
      : []),
    "",
  ].join("\n");
}

function csvCell(value: string | number | boolean | null) {
  if (value === null) return "";
  if (typeof value !== "string") return String(value);
  // Spreadsheet applications recognize formula prefixes even after whitespace.
  const safe = /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value)
    ? "'" + value
    : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function trendsCsv(data: Awaited<ReturnType<typeof workflowTrends>>) {
  const columns = [
    "repository",
    "workflow",
    "previous_start_utc",
    "current_start_utc",
    "current_end_utc",
    "previous_completed_runs",
    "current_completed_runs",
    "previous_successful_runs",
    "current_successful_runs",
    "previous_median_job_span_seconds",
    "current_median_job_span_seconds",
    "previous_median_queue_seconds",
    "current_median_queue_seconds",
    "report_capped",
  ];
  return [
    columns.join(","),
    ...data.workflows.map((row) =>
      [
        row.repository,
        row.workflow,
        data.previous.toISOString(),
        data.current.toISOString(),
        data.to.toISOString(),
        row.previousRuns,
        row.currentRuns,
        row.previousSuccesses,
        row.currentSuccesses,
        row.previousDuration,
        row.currentDuration,
        row.previousQueue,
        row.currentQueue,
        data.capped,
      ]
        .map(csvCell)
        .join(","),
    ),
    "",
  ].join("\r\n");
}

export function ciHealthRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/analytics/ci-health/repositories", async (_req, res) => {
    const { rows } = await db.pool
      .query(`SELECT r.id::text,r.name FROM repositories r
      WHERE ${privateAdmission} ORDER BY lower(r.name),r.id`);
    res.json({ repositories: rows });
  });
  router.get("/analytics/ci-health", async (req, res) => {
    const query = reportQuery.parse(req.query);
    res.json(
      await report(db, query.days, await reportScope(db, query.repository)),
    );
  });
  router.get("/analytics/ci-cost", async (req, res) => {
    const query = reportQuery.parse(req.query);
    res.json(
      await runnerUsage(
        db,
        query.days,
        new Date(),
        await reportScope(db, query.repository),
      ),
    );
  });
  router.get("/analytics/ci-health/workflows.csv", async (req, res) => {
    const query = reportQuery.parse(req.query);
    const data = await workflowTrends(
      db,
      query.days,
      new Date(),
      await reportScope(db, query.repository),
    );
    res.attachment(`ci-workflows-${query.days}d.csv`);
    res.set("Cache-Control", "private, no-store");
    res.type("text/csv").send(trendsCsv(data));
  });
  router.get("/analytics/ci-health/weekly.md", async (req, res) => {
    const scope = await reportScope(
      db,
      repositoryId.parse(req.query.repository),
    );
    const summary = await report(db, 7, scope);
    res.attachment(
      `ci-weekly-${summary.trends.to.toISOString().slice(0, 10)}.md`,
    );
    res.set("Cache-Control", "private, no-store");
    res.set("Access-Control-Expose-Headers", "Content-Disposition");
    res.type("text/markdown").send(weeklyMarkdown(summary));
  });
  return router;
}
