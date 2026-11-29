import express from "express";
import type { DB } from "@self-hosted-ci/database";
import { serverConfigSchema } from "@self-hosted-ci/shared";

const hourMs = 3_600_000;

type Point = { at: Date; value: number };
export function forecastLimit(
  points: Point[],
  limit: number,
  now: Date,
  direction: "upper" | "lower",
) {
  const rows = points
    .filter(
      ({ at, value }) =>
        Number.isFinite(at.getTime()) && Number.isFinite(value) && at <= now,
    )
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const last = rows.at(-1);
  const elapsed = last && (last.at.getTime() - rows[0]!.at.getTime()) / hourMs;
  const result = {
    limit,
    latest: last?.value ?? null,
    samples: rows.length,
    slopePerHour: null as number | null,
    expectedAt: null as Date | null,
  };
  if (
    !last ||
    now.getTime() - last.at.getTime() > 3 * hourMs ||
    rows.length < 24 ||
    !elapsed ||
    elapsed < 23
  )
    return { ...result, state: "insufficient-data" as const };
  const sign = direction === "upper" ? 1 : -1;
  if ((last.value - limit) * sign >= 0)
    return { ...result, state: "at-limit" as const };
  const offsets = rows.map(
    ({ at }) => (at.getTime() - last.at.getTime()) / hourMs,
  );
  const meanX = offsets.reduce((a, b) => a + b, 0) / rows.length;
  const meanY = rows.reduce((sum, row) => sum + row.value, 0) / rows.length;
  const numerator = rows.reduce(
    (sum, row, i) => sum + (offsets[i]! - meanX) * (row.value - meanY),
    0,
  );
  const denominator = offsets.reduce((sum, x) => sum + (x - meanX) ** 2, 0);
  const slope = numerator / denominator;
  const targetHours = (limit - last.value) / slope;
  if (
    slope * sign <= 0 ||
    !Number.isFinite(targetHours) ||
    targetHours > 7 * 24
  )
    return { ...result, slopePerHour: slope, state: "no-crossing" as const };
  return {
    ...result,
    slopePerHour: slope,
    expectedAt: new Date(
      Math.max(now.getTime(), last.at.getTime() + targetHours * hourMs),
    ),
    state: "projected" as const,
  };
}

function group<T extends { server_id: string }>(rows: T[]) {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const current = grouped.get(row.server_id) ?? [];
    current.push(row);
    grouped.set(row.server_id, current);
  }
  return grouped;
}

export function pressureRecovery(
  rows: { server_id: string; at: Date; pressure: boolean }[],
) {
  let prior: number | undefined,
    started: number | undefined,
    samples = 0;
  let wasPressured = true;
  const recoveries: number[] = [];
  let pressureSamples = 0;
  for (const { at, pressure } of rows) {
    const time = at.getTime();
    if (prior === undefined || time - prior > 5 * 60_000) started = undefined;
    samples++;
    if (pressure) {
      pressureSamples++;
      if (!wasPressured && prior !== undefined && time - prior <= 5 * 60_000)
        started = time;
    } else if (started !== undefined) {
      recoveries.push((time - started) / 1000);
      started = undefined;
    }
    prior = time;
    wasPressured = pressure;
  }
  recoveries.sort((a, b) => a - b);
  const mid = Math.floor(recoveries.length / 2);
  return {
    samples,
    pressureSamples,
    recoveredEpisodes: recoveries.length,
    recoveryP50Seconds: recoveries.length
      ? (recoveries[mid]! +
          recoveries[Math.floor((recoveries.length - 1) / 2)]!) /
        2
      : null,
  };
}

export function workerInsights(db: DB): express.Router {
  const router = express.Router();
  router.get("/scheduling/worker-insights", async (_req, res) => {
    const now = new Date();
    const since = new Date(now.getTime() - 7 * 24 * hourMs);
    const [servers, trends, demand, outcomes, samples] = await Promise.all([
      db.pool.query(
        "SELECT id,name,configuration,capabilities->>'architecture' AS architecture FROM servers WHERE state NOT IN ('revoked','decommissioned') ORDER BY name LIMIT 100",
      ),
      db.pool.query(
        "SELECT server_id,hour,cpu,memory,disk FROM server_metrics_hourly WHERE hour >= $1 AND hour <= $2 ORDER BY server_id,hour",
        [since, now],
      ),
      db.pool.query(
        `WITH alloc AS (
        SELECT ri.server_id,p.name,ri.cpu,ri.memory_mb,ri.disk_gb,
          extract(epoch FROM least(coalesce(ri.completed_at,CASE WHEN ri.state IN ('destroyed','failed','orphaned') THEN ri.updated_at END,$2),$2) - greatest(ri.created_at,$1))/3600 AS hours
        FROM runner_instances ri JOIN runner_profiles p ON p.id=ri.profile_id
        WHERE ri.created_at<$2 AND coalesce(ri.completed_at,CASE WHEN ri.state IN ('destroyed','failed','orphaned') THEN ri.updated_at END,$2)>$1
      ) SELECT server_id,name,count(*)::int AS allocations,sum(cpu*hours)::float8 AS "cpuHours",
        sum(memory_mb*hours/1024)::float8 AS "memoryGibHours",sum(disk_gb*hours)::float8 AS "diskGibHours"
        FROM alloc WHERE hours>0 GROUP BY server_id,name`,
        [since, now],
      ),
      db.pool.query(
        `WITH attempts AS (
        SELECT ri.server_id,ri.name,ri.failure_reason,ri.started_at,ri.completed_at,ri.state,ri.actual_job_id,
          CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz') AND pg_input_is_valid(j.metadata->>'started_at','timestamptz')
            THEN extract(epoch FROM (j.metadata->>'started_at')::timestamptz-(j.metadata->>'queued_at')::timestamptz)::float8 END AS wait
        FROM runner_instances ri LEFT JOIN jobs j ON j.id=ri.actual_job_id AND j.runner_id=ri.github_id
        WHERE ri.created_at >= $1 AND ri.created_at <= $2
      ) SELECT server_id,count(*)::int AS attempts,
        count(*) FILTER (WHERE started_at IS NULL AND actual_job_id IS NULL AND (failure_reason IS NOT NULL OR state='failed'))::int AS "provisioningFailures",
        count(wait) FILTER (WHERE wait>=0)::int AS "queueSamples",
        percentile_cont(0.5) WITHIN GROUP (ORDER BY wait) FILTER (WHERE wait>=0) AS "queueP50Seconds",
        CASE WHEN count(wait) FILTER (WHERE wait>=0)>=20 THEN percentile_cont(0.95) WITHIN GROUP (ORDER BY wait) FILTER (WHERE wait>=0) END AS "queueP95Seconds"
        FROM attempts GROUP BY server_id`,
        [since, now],
      ),
      db.pool.query<{ server_id: string; at: Date; pressure: boolean }>(
        "SELECT server_id,created_at AS at,(data->>'pressure')::boolean AS pressure FROM server_metrics WHERE created_at >= $1 AND created_at <= $2 AND data->>'pressure' IN ('true','false') ORDER BY server_id,created_at",
        [since, now],
      ),
    ]);
    const trend = group(trends.rows),
      profiles = group(demand.rows),
      pressure = group(samples.rows);
    const scores = new Map(outcomes.rows.map((row) => [row.server_id, row]));
    res.json({
      since,
      now,
      workers: servers.rows.map(({ id, name, architecture, configuration }) => {
        const cfg = serverConfigSchema.safeParse(configuration).data;
        const rows = trend.get(id) ?? [];
        const dimension = (
          key: string,
          limit: number,
          direction: "upper" | "lower",
        ) =>
          forecastLimit(
            rows.flatMap(({ hour, ...data }) =>
              typeof data[key] === "number"
                ? [{ at: hour, value: data[key] }]
                : [],
            ),
            limit,
            now,
            direction,
          );
        const outcome = scores.get(id);
        return {
          id,
          name,
          architecture,
          forecasts: cfg
            ? {
                cpu: dimension("cpu", cfg.maxCpuPercent, "upper"),
                memory: dimension("memory", cfg.maxMemoryPercent, "upper"),
                disk: dimension("disk", cfg.minimumFreeDiskGb, "lower"),
              }
            : null,
          profiles: (profiles.get(id) ?? []).map(
            ({ server_id: _id, ...row }) => {
              void _id;
              return row;
            },
          ),
          reliability: {
            attempts: outcome?.attempts ?? 0,
            provisioningFailures: outcome?.provisioningFailures ?? 0,
            queueSamples: outcome?.queueSamples ?? 0,
            queueP50Seconds: outcome?.queueP50Seconds ?? null,
            queueP95Seconds: outcome?.queueP95Seconds ?? null,
            ...pressureRecovery(pressure.get(id) ?? []),
          },
        };
      }),
    });
  });
  return router;
}
