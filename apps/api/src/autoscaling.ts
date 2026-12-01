import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  compatible,
  fits,
  policySchema,
  pendingSwitchStates,
  selectCandidates,
  serverConfigSchema,
} from "@self-hosted-ci/shared";
import { readSettings, workerHealth } from "./scheduler.js";
import { desiredRouting } from "./runner-routing.js";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";
import { forecastLimit } from "./worker-insights.js";
import { audit } from "./queue.js";
import { notifyQueue } from "./queue-signals.js";
import {
  autoscaleWorkerKey as workerKey,
  cloudPowerSettings,
} from "./cloud-power.js";
import type { Environment } from "./config.js";

const autoscaleSettings = z.strictObject({
  apply: z.boolean().default(false),
  hourlyBudgetCents: z.number().int().positive().max(1_000_000),
  workerHourlyCents: z
    .record(z.uuid(), z.number().int().positive().max(100_000))
    .refine((rates) => {
      const count = Object.keys(rates).length;
      return count > 0 && count <= 50;
    }),
  waitSeconds: z.number().int().min(30).max(3600).default(120),
  idleMinutes: z.number().int().min(5).max(1440).default(20),
});

export function parseAutoscaling(raw: string | undefined) {
  return raw ? autoscaleSettings.parse(JSON.parse(raw)) : undefined;
}

const stateKey = "ci-autoscale";

export async function scaleRunnerPool(
  db: DB,
  env: Environment,
  instance = "personal-ci",
) {
  const setup = parseAutoscaling(env.CI_AUTOSCALE);
  if (!setup) return;
  const cloud = cloudPowerSettings(env);
  await transaction(db, async (c) => {
    // Share the scheduler's lock order so parking a worker cannot race a reservation.
    const locked = (
      await c.query("SELECT pg_try_advisory_xact_lock(3458100) AS locked")
    ).rows[0].locked;
    if (!locked) return;
    const settings = readSettings(
      (
        await c.query(
          "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
        )
      ).rows[0]?.value,
    );
    if (settings.paused || settings.mode !== "automatic") return;
    const ids = Object.keys(setup.workerHourlyCents);
    const fleet = await c.query(
      `SELECT s.*,m.value AS managed,
       (SELECT count(*)::int FROM job_reservations WHERE server_id=s.id) AS reserved,
       (SELECT count(*)::int FROM runner_instances ri WHERE ri.server_id=s.id AND ri.state NOT IN ('destroyed','failed','orphaned')) AS active_runners,
       (SELECT max(updated_at) FROM runner_instances WHERE server_id=s.id) AS last_work,
       EXISTS(SELECT 1 FROM server_switch_operations op WHERE (op.source_id=s.id OR op.target_id=s.id)
         AND op.state=ANY($3::text[])) AS switching
       FROM servers s LEFT JOIN scheduler_state m ON m.key=$1::text||s.id::text WHERE s.state IN ('active','standby','draining') OR s.id=ANY($2::uuid[]) FOR UPDATE OF s`,
      [workerKey, ids, pendingSwitchStates],
    );
    const queued = await c.query(
      `SELECT j.repo_id,j.labels,f.attempts AS failures,(SELECT count(*)::int FROM runner_instances ri WHERE ri.repo_id=j.repo_id AND ri.state NOT IN ('destroyed','failed','orphaned')) AS running,r.policy,r.metadata,wr.workflow_id,wr.branch,wr.event
       FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
       LEFT JOIN registration_failures f ON f.job_id=j.id
       WHERE j.status='queued' AND j.attempt=wr.attempt AND wr.head_repo_id=r.id
         AND ${privateAdmission} AND ${runAfterRepositoryReview}
         AND j.labels ? 'self-hosted' AND j.labels ? $1
         AND (f.retry_after IS NULL OR f.retry_after<=now())
         AND NOT EXISTS(SELECT 1 FROM job_reservations jr WHERE jr.job_id=j.id)
         AND coalesce(CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz')
           THEN (j.metadata->>'queued_at')::timestamptz END,j.updated_at)
           BETWEEN now()-$3::int*interval '1 hour' AND now()-$2::int*interval '1 second'
       ORDER BY j.updated_at,j.id LIMIT 100`,
      [instance, setup.waitSeconds, settings.maxQueueAgeHours],
    );
    const profiles = await c.query(
      "SELECT name,architecture,image,cpu,memory_mb,disk_gb FROM runner_profiles WHERE approved",
    );
    const history = await c.query(
      "SELECT server_id,hour,cpu,memory FROM server_metrics_hourly WHERE hour>=now()-interval '7 days' AND server_id=ANY($1::uuid[])",
      [ids],
    );
    const workers = fleet.rows.map((row) => ({
      row,
      cap: workerHealth(row, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
      config: serverConfigSchema.safeParse(row.configuration).data,
      cents: setup.workerHourlyCents[row.id] ?? 0,
    }));
    const hourlyCents = workers
      .filter(
        ({ row }) =>
          ["active", "standby", "draining"].includes(row.state) ||
          row.managed?.state === "cloud-starting" ||
          row.managed?.state === "cloud-stopping",
      )
      .reduce((sum, worker) => sum + worker.cents, 0);
    const readyJobs = queued.rows.flatMap((job) => {
      const policy = policySchema.safeParse(job.policy).data;
      return policy?.trusted &&
        policy.enabled &&
        !policy.paused &&
        job.running < policy.maximum &&
        (job.failures == null ||
          job.failures < (policy.provisionRetries ?? 3)) &&
        policy.branches.includes(job.branch) &&
        policy.events.includes(job.event) &&
        desiredRouting(job.policy, true, job.workflow_id, job.metadata) ===
          "self-hosted"
        ? [{ job, policy }]
        : [];
    });
    const matches = (
      worker: (typeof workers)[number],
      { job, policy }: (typeof readyJobs)[number],
      allowOffline = false,
    ) => {
      const { row, cap, config } = worker;
      const resources = cap.capabilities;
      if (
        row.switching ||
        !config ||
        !resources ||
        cap.issues.some(
          (issue) => !allowOffline || issue !== "No recent heartbeat",
        ) ||
        (row.agent_state?.scheduling &&
          row.agent_state.scheduling !== "enabled")
      )
        return false;
      if (
        !selectCandidates(settings, policy, [
          {
            id: row.id,
            name: row.name,
            state: row.state === "paused" ? "standby" : row.state,
            priority: row.priority,
            architecture: resources.architecture,
            healthy: true,
            load: row.reserved,
          },
        ]).servers.length
      )
        return false;
      // Occupied workers are conservatively excluded when their unreserved resource use is unknown.
      return profiles.rows.some(
        (p) =>
          p.architecture === resources.architecture &&
          (!policy.profile || policy.profile === p.name) &&
          compatible(job.labels, p.name, p.architecture, instance) &&
          resources.images.some(
            (item) => item.verified && item.image === p.image,
          ) &&
          fits(
            resources,
            config,
            { cpu: 0, memoryMb: 0, diskGb: 0, count: 0 },
            {
              cpu: resources.cpu <= 2 ? Math.min(p.cpu, 1.5) : p.cpu,
              memoryMb: p.memory_mb,
              diskGb: p.disk_gb,
            },
          ),
      );
    };
    const online = workers.filter(({ row }) =>
      ["active", "standby"].includes(row.state),
    );
    const uncovered = readyJobs.filter(
      (job) =>
        !online.some(
          (worker) => !worker.row.active_runners && matches(worker, job),
        ),
    );
    const now = new Date();
    const reserved = Number(
      (await c.query("SELECT count(*) FROM job_reservations")).rows[0].count,
    );
    const eligibleSpare = workers
      .filter(
        (worker) =>
          worker.cents > 0 &&
          worker.row.mode === "dedicated" &&
          worker.row.state === "paused" &&
          !worker.row.active_runners &&
          !worker.row.reserved &&
          (!worker.row.managed || worker.row.managed.state === "paused") &&
          worker.row.id !== settings.activeServerId &&
          worker.row.id !== settings.failover.fallbackServerId &&
          uncovered.some((job) =>
            matches(worker, job, !!cloud?.instances[worker.row.id]),
          ),
      )
      .sort((a, b) => a.cents - b.cents || a.row.id.localeCompare(b.row.id));
    const affordable = eligibleSpare.find(
      (worker) => hourlyCents + worker.cents <= setup.hourlyBudgetCents,
    );
    const idle = await c.query(
      `SELECT 1 FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
       WHERE j.status='queued' AND j.attempt=wr.attempt AND j.labels ? 'self-hosted' AND j.labels ? $1
       AND wr.head_repo_id=r.id AND ${privateAdmission} AND ${runAfterRepositoryReview} LIMIT 1`,
      [instance],
    );
    const park = !idle.rowCount
      ? online
          .filter(
            ({ row, cents }) =>
              cents &&
              row.mode === "dedicated" &&
              row.state === "standby" &&
              row.managed?.state === "standby" &&
              row.id !== settings.activeServerId &&
              row.id !== settings.failover.fallbackServerId &&
              !row.switching &&
              !row.active_runners &&
              !row.reserved &&
              now.getTime() -
                Math.max(
                  Date.parse(row.managed.changedAt),
                  row.last_work?.getTime() ?? 0,
                ) >=
                setup.idleMinutes * 60_000,
          )
          .sort((a, b) => b.cents - a.cents)[0]
      : undefined;
    const scaleUp = reserved < settings.maximum ? affordable : undefined;
    const chosen = scaleUp ?? park;
    const target = scaleUp ? "standby" : "paused";
    const cloudAction =
      chosen && cloud?.instances[chosen.row.id]
        ? park && !scaleUp
          ? "cloud-stopping"
          : chosen.cap.issues.includes("No recent heartbeat")
            ? "cloud-starting"
            : undefined
        : undefined;
    const forecasts = online
      .filter(({ cents, config }) => cents > 0 && !!config)
      .map(({ row, config }) => {
        const samples = history.rows.filter(
          (point) => point.server_id === row.id,
        );
        const points = (metric: "cpu" | "memory") =>
          samples.flatMap((point) =>
            typeof point[metric] === "number"
              ? [{ at: point.hour, value: point[metric] }]
              : [],
          );
        return {
          worker: row.name,
          cpu: forecastLimit(
            points("cpu"),
            config!.maxCpuPercent,
            now,
            "upper",
          ),
          memory: forecastLimit(
            points("memory"),
            config!.maxMemoryPercent,
            now,
            "upper",
          ),
        };
      });
    const reason = scaleUp
      ? "Queued jobs need a compatible idle worker"
      : park
        ? "An extra worker has been idle and the queue is empty"
        : eligibleSpare.length && !affordable
          ? "Activating a spare would exceed the hourly budget"
          : reserved >= settings.maximum
            ? "The global runner limit is already allocated"
            : "No capacity change is needed or eligible";
    if (chosen && setup.apply) {
      await c.query("UPDATE servers SET state=$2 WHERE id=$1", [
        chosen.row.id,
        cloudAction ? "paused" : target,
      ]);
      await c.query(
        `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=now()`,
        [
          workerKey + chosen.row.id,
          { state: cloudAction ?? target, changedAt: now.toISOString() },
        ],
      );
      await audit(
        c,
        "scheduler",
        "autoscaling." + (cloudAction ?? (scaleUp ? "resumed" : "parked")),
        chosen.row.id,
        {
          reason,
          hourlyCents,
          budgetCents: setup.hourlyBudgetCents,
          forecasts,
        },
      );
      await notifyQueue(c, "scheduler");
    }
    await c.query(
      `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
      [
        stateKey,
        {
          action:
            cloudAction ?? (chosen ? (scaleUp ? "resume" : "park") : "hold"),
          worker: chosen?.row.name ?? null,
          reason,
          hourlyCents,
          budgetCents: setup.hourlyBudgetCents,
          apply: setup.apply,
          forecasts,
        },
      ],
    );
  });
}

export function autoscaleRoutes(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/planning/autoscaling", async (_req, res) => {
    const row = (
      await db.pool.query(
        `SELECT s.value,s.updated_at,settings.value AS settings FROM system_settings settings
         LEFT JOIN scheduler_state s ON s.key=$1 WHERE settings.key='scheduler'`,
        [stateKey],
      )
    ).rows[0];
    const config = parseAutoscaling(env.CI_AUTOSCALE);
    const state = readSettings(row?.settings);
    const current =
      config &&
      !state.paused &&
      state.mode === "automatic" &&
      row?.value?.apply === config.apply &&
      row.value.budgetCents === config.hourlyBudgetCents;
    res.json({
      configured: !!config,
      decision: current ? row.value : null,
      updatedAt: current ? row.updated_at : null,
    });
  });
  return router;
}
