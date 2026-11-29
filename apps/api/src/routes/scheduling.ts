import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  schedulerSettingsSchema,
  serverConfigSchema,
  connectionState,
} from "@self-hosted-ci/shared";
import { readSettings } from "../scheduler.js";
import { audit } from "../queue.js";
import { notifyQueue } from "../queue-signals.js";
import {
  priorityLabel,
  priorityScore,
  queueAge,
  queuePriority,
} from "../job-priority.js";
import { conflict } from "../errors.js";
import type { Environment } from "../config.js";

export function scheduling(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/scheduling", async (_req, res) => {
    const settings = readSettings(
      (
        await db.pool.query(
          "SELECT value FROM system_settings WHERE key='scheduler'",
        )
      ).rows[0]?.value,
    );
    const [servers, decisions, reservations, leader, utilization] =
      await Promise.all([
        db.pool.query(
          "SELECT s.id,s.name,s.state,s.priority,s.heartbeat_at,s.credential_expires_at,s.capabilities,s.configuration,count(jr.job_id)::int AS reserved,coalesce(sum(ri.cpu),0)::real AS reserved_cpu,coalesce(sum(ri.memory_mb),0)::int AS reserved_memory_mb FROM servers s LEFT JOIN job_reservations jr ON jr.server_id=s.id LEFT JOIN runner_instances ri ON ri.name=jr.runner_name WHERE s.state NOT IN ('revoked','decommissioned') GROUP BY s.id ORDER BY s.priority,s.created_at",
        ),
        db.pool.query(
          `SELECT d.job_id,d.reason,d.unschedulable,d.updated_at,d.server_id,j.labels,j.metadata->>'name' AS job_name,r.name AS repository,(${priorityLabel}) AS priority,(${priorityScore})::int AS priority_score,floor((${queueAge})/60)::int AS waiting_minutes FROM job_scheduling_decisions d JOIN jobs j ON j.id=d.job_id JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id WHERE j.status='queued' ORDER BY d.unschedulable DESC,priority_score DESC,d.updated_at DESC LIMIT 200`,
        ),
        db.pool.query(
          "SELECT jr.job_id,jr.runner_name,jr.server_id,s.name AS server_name,ri.state,ri.repo_id,ri.cpu,ri.memory_mb,ri.created_at FROM job_reservations jr JOIN runner_instances ri ON ri.name=jr.runner_name JOIN servers s ON s.id=jr.server_id ORDER BY ri.created_at DESC LIMIT 200",
        ),
        db.pool.query(
          "SELECT value,updated_at FROM scheduler_state WHERE key='leader'",
        ),
        db.pool.query(`SELECT server_id,count(*)::int AS hours,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY cpu) AS cpu,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY memory) AS memory
        FROM server_metrics_hourly WHERE hour>=now()-interval '7 days' GROUP BY server_id HAVING count(*)>=24`),
      ]);
    const activity = new Map(
      utilization.rows.map((row) => [row.server_id, row]),
    );
    const capacity = servers.rows.map((s) => {
      const cfg = serverConfigSchema.safeParse(s.configuration),
        cap = s.capabilities ?? {};
      const measured = activity.get(s.id);
      const constraints = cfg.data;
      const recommendations = [];
      if (cap.pressure)
        recommendations.push(
          "Resolve current host pressure before raising runner concurrency.",
        );
      if (constraints && measured?.cpu >= constraints.maxCpuPercent)
        recommendations.push(
          "Review CPU reservations or move heavy jobs to another eligible worker.",
        );
      if (constraints && measured?.memory >= constraints.maxMemoryPercent)
        recommendations.push(
          "Review runner memory allocations and leave more room for other host services.",
        );
      if (constraints && cap.diskGb < constraints.minimumFreeDiskGb)
        recommendations.push(
          "Review runtime storage and expired cache entries before admitting more work.",
        );
      return {
        id: s.id,
        name: s.name,
        state: s.state,
        priority: s.priority,
        connection: connectionState(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
        architecture: cap.architecture ?? null,
        maximum: cfg.success ? cfg.data.maximum : null,
        reserved: s.reserved,
        availableRunners: cfg.success
          ? Math.max(0, cfg.data.maximum - s.reserved)
          : 0,
        availableCpu:
          cfg.success && cap.cpu
            ? Math.max(0, cap.cpu - cfg.data.reserveCpu - s.reserved_cpu)
            : null,
        availableMemoryMb:
          cfg.success && cap.memoryMb
            ? Math.max(
                0,
                cap.memoryMb - cfg.data.reserveMemoryMb - s.reserved_memory_mb,
              )
            : null,
        pressure: !!cap.pressure,
        measured: measured
          ? {
              hours: measured.hours,
              cpu: measured.cpu,
              memory: measured.memory,
            }
          : null,
        recommendations,
      };
    });
    res.json({
      settings,
      capacity,
      globalReserved: reservations.rowCount,
      waiting: decisions.rows.filter((d) => !d.unschedulable),
      unschedulable: decisions.rows.filter((d) => d.unschedulable),
      reservations: reservations.rows,
      leader: leader.rows[0] ?? null,
      precedence: [
        "Global pause stops all new provisioning",
        "Server health, state and architecture gate every candidate",
        "Single-active mode only uses the active server (or the configured failover server)",
        "Repository assignment applies in repository and automatic modes and never overrides single-active mode",
        "Global, server and repository concurrency limits are checked transactionally",
        "The worker independently re-verifies local capacity before starting a runner",
      ],
    });
  });
  router.patch("/jobs/:id/priority", async (req, res) => {
    const id = z
      .string()
      .regex(/^\d{1,18}$/)
      .parse(req.params.id);
    const { priority } = z
      .strictObject({ priority: queuePriority.nullable() })
      .parse(req.body);
    await transaction(db, async (c) => {
      const changed = await c.query(
        `UPDATE jobs SET metadata=CASE WHEN $2::text IS NULL THEN metadata-'priority_override'
          ELSE jsonb_set(metadata,'{priority_override}',to_jsonb($2::text)) END
          WHERE id=$1 AND status='queued' AND NOT EXISTS (SELECT 1 FROM job_reservations WHERE job_id=$1)`,
        [id, priority],
      );
      if (!changed.rowCount)
        throw conflict(
          "Only queued jobs without a reservation can change priority",
        );
      await audit(c, res.locals.session.userId, "job.priority", id, {
        priority,
      });
      await notifyQueue(c, "scheduler");
    });
    res.sendStatus(204);
  });
  router.post("/jobs/:id/provision-retries/stop", async (req, res) => {
    const id = z
      .string()
      .regex(/^\d{1,18}$/)
      .parse(req.params.id);
    await transaction(db, async (c) => {
      const queued = await c.query(
        "SELECT id FROM jobs WHERE id=$1 AND status='queued' FOR UPDATE",
        [id],
      );
      if (!queued.rowCount)
        throw conflict("Only queued provisioning retries can be stopped");
      if (
        (await c.query("SELECT 1 FROM job_reservations WHERE job_id=$1", [id]))
          .rowCount
      )
        throw conflict("Wait for the active reservation to finish");
      await c.query(
        `INSERT INTO registration_failures(job_id,attempts,retry_after,last_error)
        VALUES($1,3,now(),'Automatic provisioning retries stopped by administrator')
        ON CONFLICT(job_id) DO UPDATE SET attempts=greatest(registration_failures.attempts,3),last_error=excluded.last_error`,
        [id],
      );
      await audit(c, res.locals.session.userId, "job.retry_stopped", id);
      await notifyQueue(c, "scheduler");
    });
    res.sendStatus(204);
  });
  router.patch("/scheduling", async (req, res) => {
    const input = schedulerSettingsSchema
      .omit({ activeServerId: true })
      .partial()
      .strict()
      .parse(req.body);
    await transaction(db, async (c) => {
      const current = readSettings(
        (
          await c.query(
            "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
          )
        ).rows[0].value,
      );
      const next = schedulerSettingsSchema.parse({ ...current, ...input });
      if (next.placementStrategy === "priority") delete next.placementStrategy;
      if (next.failover.enabled) {
        if (!next.failover.fallbackServerId)
          throw conflict("Select a fallback server to enable failover");
        if (next.failover.fallbackServerId === next.activeServerId)
          throw conflict(
            "The fallback server must differ from the active server",
          );
        const fallback = (
          await c.query("SELECT state FROM servers WHERE id=$1", [
            next.failover.fallbackServerId,
          ])
        ).rows[0];
        if (!fallback || ["revoked", "decommissioned"].includes(fallback.state))
          throw conflict("Fallback server is unavailable");
      }
      if (
        next.defaultProfile &&
        !(
          await c.query(
            "SELECT 1 FROM runner_profiles WHERE name=$1 AND approved",
            [next.defaultProfile],
          )
        ).rowCount
      )
        throw conflict("Default profile must be an approved runner profile");
      await c.query(
        "UPDATE system_settings SET value=$1 WHERE key='scheduler'",
        [JSON.stringify(next)],
      );
      await audit(
        c,
        res.locals.session.userId,
        "scheduling.updated",
        undefined,
        input,
      );
    });
    res.json({ ok: true });
  });
  router.get("/runners/:name/timeline", async (req, res) => {
    const name = z.string().max(120).parse(req.params.name);
    const [runner, events, commands] = await Promise.all([
      db.pool.query(
        "SELECT ri.name,ri.state,ri.server_id,s.name AS server_name,ri.repo_id,r.name AS repository,ri.job_id,ri.actual_job_id,p.name AS profile,p.architecture,ri.cpu,ri.memory_mb,ri.disk_gb,ri.github_id,ri.failure_reason,ri.created_at,ri.started_at,ri.completed_at,ri.updated_at FROM runner_instances ri JOIN servers s ON s.id=ri.server_id JOIN repositories r ON r.id=ri.repo_id JOIN runner_profiles p ON p.id=ri.profile_id WHERE ri.name=$1",
        [name],
      ),
      db.pool.query(
        "SELECT state,created_at FROM runner_lifecycle_events WHERE runner_name=$1 ORDER BY id",
        [name],
      ),
      // Command payloads, including JIT configuration, are never returned.
      db.pool.query(
        "SELECT id,type,state,attempts,created_at,last_delivery,expires_at FROM agent_commands WHERE runner_name=$1 ORDER BY sequence",
        [name],
      ),
    ]);
    if (!runner.rowCount) {
      res.sendStatus(404);
      return;
    }
    res.json({
      runner: runner.rows[0],
      events: events.rows,
      commands: commands.rows,
    });
  });
  return router;
}
