import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import type { GitHubSync } from "./github.js";
import { githubLog } from "./failure-routes.js";
import { workflowPerformance } from "./performance-routes.js";
import { privateAdmission } from "./repository-policy.js";
import { conflict, notFound } from "./errors.js";

const runId = z.string().regex(/^[1-9]\d{0,17}$/);
const cachePrefix = "regression-cache:";
type Cache = { hits: number; misses: number; truncated?: boolean };
type Job = {
  id: string;
  run_id: string;
  attempt: number;
  name: string;
  queued: string | null;
  started: string | null;
  completed: string | null;
  steps: unknown;
  cache: Cache | null;
};

function seconds(start: string | null, end: string | null) {
  const elapsed = (Date.parse(end ?? "") - Date.parse(start ?? "")) / 1000;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}
export function median(values: (number | null)[]) {
  const sorted = values
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length
    ? (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2
    : null;
}

export function cacheOutcomes(log: string): Cache {
  const outcome = {
    hits: 0,
    misses: 0,
    truncated: log.endsWith("[Log scan stopped at 512 KiB]"),
  };
  for (const line of log.split(/\r?\n/)) {
    const message = line.replace(/^\S*T\S*Z\s+/, "");
    if (message.startsWith("Cache restored from key:")) outcome.hits++;
    if (message.startsWith("Cache not found for input keys:")) outcome.misses++;
  }
  return outcome;
}

async function comparison(db: DB, id: string) {
  const run = (
    await db.pool.query<{
      id: string;
      repo_id: string;
      workflow_id: string | null;
      repo: string;
      attempt: number;
      status: string;
    }>(
      `SELECT wr.id::text,wr.repo_id::text,wr.workflow_id::text,wr.attempt,wr.status,r.name AS repo
     FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
     WHERE wr.id=$1 AND ${privateAdmission}`,
      [id],
    )
  ).rows[0];
  if (!run) throw notFound("Private workflow run unavailable");
  const baseline = run.workflow_id
    ? (
        await db.pool.query<{ id: string }>(
          `SELECT other.id::text FROM workflow_runs other JOIN workflow_runs current ON current.id=$1
      WHERE other.repo_id=$2 AND other.workflow_id=$3 AND other.id<>current.id
        AND other.status='completed' AND other.conclusion='success' AND other.event='push' AND other.branch='main'
        AND other.head_repo_id=other.repo_id
        AND other.updated_at <= current.updated_at AND other.updated_at >= current.updated_at - interval '30 days'
        ORDER BY other.updated_at DESC, other.id DESC LIMIT 10`,
          [id, run.repo_id, run.workflow_id],
        )
      ).rows.map((row) => row.id)
    : [];
  const jobs = (
    await db.pool.query<Job>(
      `SELECT j.id::text,j.run_id::text,j.attempt,coalesce(j.metadata->>'name','') AS name,
      j.metadata->>'queued_at' AS queued,j.metadata->>'started_at' AS started,j.metadata->>'completed_at' AS completed,
      j.metadata->'steps' AS steps,s.value AS cache
     FROM workflow_runs wr JOIN LATERAL (
       SELECT * FROM jobs j WHERE j.run_id=wr.id AND j.repo_id=wr.repo_id AND j.attempt=wr.attempt
        AND j.status='completed' ORDER BY j.id LIMIT 101
     ) j ON true LEFT JOIN scheduler_state s ON s.key=$2||j.id||':'||j.attempt
     WHERE wr.id=ANY($1::bigint[]) ORDER BY j.run_id,j.id`,
      [[id, ...baseline], cachePrefix],
    )
  ).rows;
  const byRun = new Map<string, Job[]>();
  for (const job of jobs) {
    const list = byRun.get(job.run_id) ?? [];
    list.push(job);
    byRun.set(job.run_id, list);
  }
  const current = byRun.get(id) ?? [];
  const reference = baseline.map((key) => byRun.get(key) ?? []);
  const capped = [...byRun.values()].some((list) => list.length > 100);
  return {
    run,
    current: current.slice(0, 100),
    reference: reference.map((list) => list.slice(0, 100)),
    baseline,
    capped,
  };
}

function timings(jobs: Job[]) {
  const timed = jobs.flatMap((job) =>
    seconds(job.started, job.completed) !== null
      ? [{ from: Date.parse(job.started!), to: Date.parse(job.completed!) }]
      : [],
  );
  return {
    build: timed.length
      ? (Math.max(...timed.map(({ to }) => to)) -
          Math.min(...timed.map(({ from }) => from))) /
        1000
      : null,
    queue: median(jobs.map((job) => seconds(job.queued, job.started))),
  };
}

function cacheSummary(jobs: Job[]) {
  const result = {
    sampled: 0,
    jobs: jobs.length,
    hits: 0,
    misses: 0,
    truncated: 0,
  };
  for (const { cache } of jobs) {
    if (!cache) continue;
    result.sampled++;
    result.hits += cache.hits;
    result.misses += cache.misses;
    if (cache.truncated) result.truncated++;
  }
  const total = result.hits + result.misses;
  return { ...result, rate: total ? result.hits / total : null };
}

function stepChanges(current: Job[], reference: Job[][]) {
  const changes = [];
  for (const job of current) {
    if (
      !job.name ||
      current.filter((item) => item.name === job.name).length !== 1
    )
      continue;
    const comparable = reference.flatMap((run) => {
      const matches = run.filter((item) => item.name === job.name);
      return matches.length === 1 ? [matches[0]!] : [];
    });
    for (const step of workflowPerformance(job.steps)) {
      const samples = comparable.map((item) => {
        const steps = workflowPerformance(item.steps).filter(
          (candidate) => candidate.name === step.name,
        );
        return steps.length === 1 ? steps[0]!.seconds : null;
      });
      const baseline = median(samples);
      if (baseline !== null && step.seconds > baseline)
        changes.push({
          job: job.name,
          step: step.name,
          seconds: step.seconds,
          baseline,
          delta: step.seconds - baseline,
          samples: samples.filter((sample) => sample !== null).length,
        });
    }
  }
  return changes.sort((a, b) => b.delta - a.delta).slice(0, 15);
}

export function regressionRoutes(db: DB, sync?: GitHubSync): express.Router {
  const router = express.Router();
  const collecting = new Set<string>();
  router.get("/runs/:id/regression", async (req, res) => {
    const { run, current, reference, baseline, capped } = await comparison(
      db,
      runId.parse(req.params.id),
    );
    const baselines = reference.map(timings);
    res.json({
      mainRuns: baseline.length,
      baselineRuns: baseline,
      capped,
      current: { ...timings(current), cache: cacheSummary(current) },
      baseline: {
        build: median(baselines.map(({ build }) => build)),
        queue: median(baselines.map(({ queue }) => queue)),
        cache: cacheSummary(reference.flat()),
      },
      steps: stepChanges(current, reference),
      attempt: run.attempt,
      canCollect: !!sync && run.status === "completed",
    });
  });
  router.post("/runs/:id/regression/cache", async (req, res) => {
    if (!sync)
      throw conflict("Configure the GitHub App to inspect completed job logs");
    const id = runId.parse(req.params.id);
    if (collecting.size)
      throw conflict(
        "Cache evidence is already being collected. Try again shortly.",
      );
    collecting.add(id);
    try {
      const { run, current, reference } = await comparison(db, id);
      if (run.status !== "completed")
        throw conflict("Wait for the workflow to complete");
      const { data: repo } = await sync.github.api.rest.repos.get({
        owner: sync.github.c.github.owner,
        repo: run.repo,
      });
      if (!repo.private || String(repo.id) !== run.repo_id)
        throw conflict("Repository identity changed during collection");
      const old = reference.flat();
      const pending = [...current.slice(0, 4), ...old.slice(0, 8)].filter(
        (job) => !job.cache,
      );
      let collected = 0;
      await Promise.all(
        pending.map(async (job) => {
          try {
            const log = await githubLog(sync, {
              id: job.id,
              repo_name: run.repo,
              status: "completed",
              eligible: true,
            });
            const outcome = cacheOutcomes(log);
            await db.pool.query(
              `INSERT INTO scheduler_state(key,value) SELECT $1,$2 FROM repositories r
             WHERE r.id=$3 AND r.name=$4 AND ${privateAdmission} ON CONFLICT(key) DO NOTHING`,
              [
                cachePrefix + job.id + ":" + job.attempt,
                outcome,
                run.repo_id,
                run.repo,
              ],
            );
            collected++;
          } catch {
            // Missing or expired logs remain unavailable.
          }
        }),
      );
      res.json({ collected, unavailable: pending.length - collected });
    } finally {
      collecting.delete(id);
    }
  });
  return router;
}
