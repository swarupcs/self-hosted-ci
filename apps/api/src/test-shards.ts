import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { notFound } from "./errors.js";
import { privateRunAfterReview } from "./repository-policy.js";

type Test = { id: string; name: string; seconds: number };
const sampleCase = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().min(1).max(300),
  outcome: z.enum(["passed", "failed", "skipped"]),
  seconds: z.number().min(0).max(604800),
});

export function balanceTestShards(tests: Test[], count: number) {
  const shards = Array.from(
    { length: Math.min(count, tests.length) },
    (_, index) => ({
      shard: index + 1,
      estimatedSeconds: 0,
      tests: [] as Test[],
    }),
  );
  for (const test of [...tests].sort(
    (a, b) => b.seconds - a.seconds || a.id.localeCompare(b.id),
  )) {
    const next = shards.reduce((a, b) =>
      b.estimatedSeconds < a.estimatedSeconds ||
      (b.estimatedSeconds === a.estimatedSeconds &&
        b.tests.length < a.tests.length)
        ? b
        : a,
    );
    next.tests.push(test);
    next.estimatedSeconds += test.seconds;
  }
  const serial = tests.reduce((total, test) => total + test.seconds, 0);
  const maximum = Math.max(0, ...shards.map((shard) => shard.estimatedSeconds));
  return {
    serialSeconds: serial,
    parallelSeconds: maximum,
    estimatedSavingsSeconds: serial - maximum,
    shards,
  };
}

export function shardRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/runs/:id/test-shards", async (req, res) => {
    const id = z
      .string()
      .regex(/^[1-9]\d{0,17}$/)
      .parse(req.params.id);
    const query = z
      .object({
        shards: z.coerce.number().int().min(2).max(16).default(4),
        source: z
          .string()
          .regex(/^[a-zA-Z0-9_.-]{1,64}$/)
          .optional(),
      })
      .parse(req.query);
    const { run, samples } = await transaction(db, async (client) => {
      await client.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      const {
        rows: [run],
      } = await client.query<{
        repo_id: string;
        workflow_id: string | null;
        branch: string;
      }>(
        `SELECT wr.repo_id::text,wr.workflow_id::text,coalesce(r.metadata->>'default_branch','main') AS branch
       FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id WHERE wr.id=$1 AND ${privateRunAfterReview}`,
        [id],
      );
      if (!run) throw notFound("Private workflow run unavailable");
      const { rows: samples } = await client.query<{
        run_id: string;
        source: string;
        payload: { cases?: unknown[] };
      }>(
        `WITH recent AS (
         SELECT wr.id,wr.attempt FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
         WHERE wr.repo_id=$1 AND wr.workflow_id=$2 AND ${privateRunAfterReview}
         AND wr.branch=$3 AND wr.event='push'
         AND wr.status='completed' AND wr.conclusion='success' AND wr.updated_at>=now()-interval '30 days'
         ORDER BY wr.updated_at DESC,wr.id DESC LIMIT 10
       )
       SELECT o.run_id::text,o.source,o.payload FROM recent r JOIN ci_observations o ON o.run_id=r.id AND o.attempt=r.attempt
       WHERE o.kind='junit' AND ($4::text IS NULL OR o.source=$4) ORDER BY o.created_at DESC LIMIT 60`,
        [run.repo_id, run.workflow_id, run.branch, query.source ?? null],
      );
      return { run, samples };
    });
    const perTest = new Map<
      string,
      { name: string; timings: Map<string, number> }
    >();
    for (const report of samples) {
      for (const item of (report.payload.cases ?? []).slice(0, 2500)) {
        const parsed = sampleCase.safeParse(item);
        if (!parsed.success || parsed.data.outcome === "skipped") continue;
        const test = parsed.data;
        if (!perTest.has(test.id) && perTest.size >= 10000) continue;
        const prior = perTest.get(test.id) ?? {
          name: test.name,
          timings: new Map<string, number>(),
        };
        prior.timings.set(
          report.run_id,
          Math.max(prior.timings.get(report.run_id) ?? 0, test.seconds),
        );
        perTest.set(test.id, prior);
      }
    }
    const tests = [...perTest].map(([id, test]) => {
      const durations = [...test.timings.values()].sort((a, b) => a - b);
      const middle = Math.floor(durations.length / 2);
      return {
        id,
        name: test.name,
        seconds:
          (durations[middle]! +
            durations[Math.floor((durations.length - 1) / 2)]!) /
          2,
      };
    });
    res.set("Cache-Control", "no-store").json({
      branch: run.branch,
      sampleRuns: new Set(samples.map((row) => row.run_id)).size,
      sources: [...new Set(samples.map((row) => row.source))].sort(),
      totalTests: tests.length,
      requestedShards: query.shards,
      ...balanceTestShards(tests, query.shards),
    });
  });
  return router;
}
