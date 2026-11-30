import { isDeepStrictEqual } from "node:util";
import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import { audit } from "./queue.js";

const threshold = z.number().int().min(1).max(86400).nullable();
const targetSchema = z
  .strictObject({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .refine(
        (id) => !Object.hasOwn(Object.prototype, id),
        "Reserved target ID",
      ),
    repositoryId: z
      .string()
      .regex(/^\d{1,18}$/)
      .nullable(),
    profile: z.string().min(1).max(100).nullable(),
    queueSeconds: threshold,
    provisionSeconds: threshold,
    windowMinutes: z.number().int().min(15).max(1440),
    minSamples: z.number().int().min(5).max(1000),
  })
  .refine(
    (target) =>
      target.queueSeconds !== null || target.provisionSeconds !== null,
    "Set at least one latency target",
  );
const configSchema = z
  .array(targetSchema)
  .max(30)
  .refine(
    (targets) =>
      new Set(targets.map((target) => target.id)).size === targets.length,
    "Target IDs must be unique",
  );
type Target = z.infer<typeof targetSchema>;
type Metric = "queue" | "provision";
type Sample = { count: number; p95: number | null };
type TargetState = {
  metric: Metric;
  active: boolean;
  current: Sample;
  previous: Sample;
};
type Status = {
  evaluatedAt: Date;
  targets: Record<string, TargetState[]>;
  windows?: Record<string, string>;
};

export function targetActive(
  active: boolean,
  threshold: number,
  minimum: number,
  current: Sample,
  previous: Sample,
) {
  if (current.count < minimum || current.p95 === null) return active;
  if (current.p95 <= threshold) return false;
  return (
    active ||
    (previous.count >= minimum &&
      previous.p95 !== null &&
      previous.p95 > threshold)
  );
}

async function setting(c: DB["pool"] | PoolClient, key: string) {
  return (
    await c.query("SELECT value FROM system_settings WHERE key=$1", [key])
  ).rows[0]?.value;
}

async function save(c: PoolClient, key: string, value: unknown) {
  await c.query(
    "INSERT INTO system_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [key, JSON.stringify(value)],
  );
}

async function samples(c: PoolClient, target: Target, end: Date) {
  return (
    await c.query<{
      period: number;
      metric: Metric;
      count: number;
      p95: number | null;
    }>(
      `WITH bounds AS (
      SELECT $1::timestamptz AS finish, $2::int * interval '1 minute' AS span
    ), observations AS (
      SELECT  'provision'::text AS metric, ri.started_at AS measured,
        extract(epoch FROM ri.started_at-ri.created_at)::float8 AS seconds
      FROM bounds b JOIN runner_instances ri ON ri.started_at>=b.finish-2*b.span AND ri.started_at<b.finish
      JOIN runner_profiles p ON p.id=ri.profile_id
      WHERE ($3::bigint IS NULL OR ri.repo_id=$3) AND ($4::text IS NULL OR p.name=$4)
      UNION ALL
      SELECT 'queue', j.updated_at,
        CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz')
           AND pg_input_is_valid(j.metadata->>'started_at','timestamptz')
          THEN extract(epoch FROM (j.metadata->>'started_at')::timestamptz-(j.metadata->>'queued_at')::timestamptz)::float8 END
      FROM bounds b JOIN jobs j ON j.updated_at>=b.finish-2*b.span AND j.updated_at<b.finish
      JOIN runner_instances ri ON ri.actual_job_id=j.id AND ri.github_id=j.runner_id
      JOIN runner_profiles p ON p.id=ri.profile_id
      WHERE j.status='completed' AND ($3::bigint IS NULL OR j.repo_id=$3) AND ($4::text IS NULL OR p.name=$4)
    )
    SELECT CASE WHEN measured >= finish-span THEN 0 ELSE 1 END AS period,metric,
      count(*)::int AS count,percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds) AS p95
    FROM observations CROSS JOIN bounds WHERE seconds>=0 AND seconds < 604800 GROUP BY 1,2`,
      [end, target.windowMinutes, target.repositoryId, target.profile],
    )
  ).rows;
}

export async function evaluateTargets(db: DB, now = new Date()) {
  await transaction(db, async (c) => {
    const lock = await c.query(
      "SELECT pg_try_advisory_xact_lock(3458081) AS acquired",
    );
    if (!lock.rows[0].acquired) return;
    const targets: Target[] = (await setting(c, "service-targets")) ?? [];
    if (!targets.length) return;
    const past = (await setting(c, "service-target-status")) as
      Status | undefined;
    const windows: Record<string, string> = { ...past?.windows };
    const status: Status = {
      evaluatedAt: now,
      targets: { ...past?.targets },
      windows,
    };
    let evaluated = false;
    for (const target of targets) {
      const span = target.windowMinutes * 60_000;
      const end = new Date(Math.floor(+now / span) * span);
      const boundary = end.toISOString();
      if (windows[target.id] === boundary) continue;
      windows[target.id] = boundary;
      evaluated = true;
      const rows = await samples(c, target, end);
      const states: TargetState[] = [];
      for (const metric of ["queue", "provision"] as const) {
        const threshold =
          metric === "queue" ? target.queueSeconds : target.provisionSeconds;
        if (threshold === null) continue;
        const sample = (period: number): Sample =>
          rows.find(
            (row) => row.period === period && row.metric === metric,
          ) ?? { count: 0, p95: null };
        const current = sample(0),
          previous = sample(1);
        const wasActive =
          past?.targets[target.id]?.find((state) => state.metric === metric)
            ?.active ?? false;
        const active = targetActive(
          wasActive,
          threshold,
          target.minSamples,
          current,
          previous,
        );
        states.push({ metric, active, current, previous });
        if (active !== wasActive)
          await audit(
            c,
            "scheduler",
            active ? "service-target.breached" : "service-target.recovered",
            target.id,
            { metric, threshold, current, previous, windowEnd: end },
          );
      }
      status.targets[target.id] = states;
    }
    if (evaluated) await save(c, "service-target-status", status);
  });
}

export function serviceTargetRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/planning/targets", async (_req, res) => {
    const [targets, status] = await Promise.all([
      setting(db.pool, "service-targets"),
      setting(db.pool, "service-target-status"),
    ]);
    res.json({ targets: targets ?? [], status: status ?? null });
  });
  router.patch("/planning/targets", async (req, res) => {
    const targets = configSchema.parse(req.body);
    await transaction(db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(3458081)");
      const previous: Target[] = (await setting(c, "service-targets")) ?? [];
      const status = (await setting(c, "service-target-status")) as
        Status | undefined;
      if (status) {
        for (const target of previous) {
          if (targets.some((next) => isDeepStrictEqual(target, next))) continue;
          delete status.targets[target.id];
          if (status.windows) delete status.windows[target.id];
        }
        await save(c, "service-target-status", status);
      }
      await save(c, "service-targets", targets);
      await audit(
        c,
        res.locals.session.userId,
        "service-target.configured",
        undefined,
        { ids: targets.map((target) => target.id) },
      );
    });
    res.sendStatus(204);
  });
  return router;
}
