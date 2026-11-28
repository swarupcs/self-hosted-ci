import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { image } from "@self-hosted-ci/shared";
import type { cipher } from "./crypto.js";
import { enqueue, audit } from "./queue.js";
import { conflict } from "./errors.js";
import { signPolicy, policyPublicKey } from "./policy.js";
export function operations(
  db: DB,
  crypt: ReturnType<typeof cipher>,
): express.Router {
  const router = express.Router();
  router.get("/management", (_req, res) => {
    let publicKey: string | null = null;
    try {
      publicKey = policyPublicKey();
    } catch {
      /* Explicitly report an unconfigured signing key. */
    }
    res.json({
      policyPublicKey: publicKey,
      backups:
        !!process.env.BACKUP_DIRECTORY && !!process.env.BACKUP_ENCRYPTION_KEY,
      restoreValidation: !!process.env.RESTORE_VALIDATION_DATABASE_URL,
      automaticRotationDays: 30,
    });
  });
  router.post("/servers/:id/configure", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const result = await transaction(db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const s = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      if (!s || !["paused", "maintenance", "standby"].includes(s.state))
        throw conflict("Pause or drain server before configuration");
      if (
        (
          await c.query("SELECT 1 FROM job_reservations WHERE server_id=$1", [
            id,
          ])
        ).rowCount
      )
        throw conflict("Wait for confirmed runner cleanup");
      const profiles = (
        await c.query(
          "SELECT * FROM runner_profiles WHERE approved AND architecture=$1",
          [s.capabilities.architecture],
        )
      ).rows;
      if (!profiles.length) throw conflict("Approve native profiles first");
      const version = Number(
        (
          await c.query(
            "SELECT coalesce(max(version),0)+1 AS version FROM server_configuration_versions WHERE server_id=$1",
            [id],
          )
        ).rows[0].version,
      );
      const cfg = s.configuration,
        policy = signPolicy({
          version,
          serverId: id,
          architecture: s.capabilities.architecture,
          profiles: Object.fromEntries(
            profiles.map((p) => [
              p.name,
              {
                image: p.image,
                cpu: p.cpu,
                memory_mb: p.memory_mb,
                disk_gb: p.disk_gb,
                timeout_minutes: p.timeout_minutes,
              },
            ]),
          ),
          resources: {
            reserve_cpu: cfg.reserveCpu,
            reserve_memory_mb: cfg.reserveMemoryMb,
            minimum_free_disk_gb: cfg.minimumFreeDiskGb,
            max_cpu_percent: cfg.maxCpuPercent,
            max_memory_percent: cfg.maxMemoryPercent,
          },
          maximum: cfg.maximum,
        });
      const commandId = await enqueue(c, crypt, id, s.generation, {
        type: "UPDATE_CONFIGURATION",
        policy,
      });
      await c.query(
        "INSERT INTO server_configuration_versions(server_id,version,configuration,command_id) VALUES($1,$2,$3,$4)",
        [id, version, JSON.stringify(policy.document), commandId],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "server.configuration.deployed",
        id,
        { version, commandId },
      );
      return { version, commandId };
    });
    res.status(202).json(result);
  });
  router.get("/servers/:id/configuration-versions", async (req, res) =>
    res.json({
      items: (
        await db.pool.query(
          "SELECT * FROM server_configuration_versions WHERE server_id=$1 ORDER BY version DESC LIMIT 50",
          [z.uuid().parse(req.params.id)],
        )
      ).rows,
    }),
  );
  router.post("/servers/:id/preload", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z.strictObject({ image }).parse(req.body);
    const commandId = await transaction(db, async (c) => {
      const s = (
        await c.query(
          "SELECT * FROM servers WHERE id=$1 AND state NOT IN ('revoked','decommissioned') FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!s) throw conflict("Unknown server");
      const current = (
        await c.query(
          "SELECT configuration FROM server_configuration_versions WHERE server_id=$1 AND state='completed' ORDER BY version DESC LIMIT 1",
          [id],
        )
      ).rows[0];
      if (
        !current ||
        !Object.values(current.configuration.profiles).some(
          (p: any) => p.image === input.image,
        )
      )
        throw conflict("Deploy a signed policy approving this image first");
      const command = await enqueue(c, crypt, id, s.generation, {
        type: "PRELOAD_IMAGE",
        image: input.image,
      });
      await audit(c, res.locals.session.user_id, "image.preload", id, {
        image: input.image,
      });
      return command;
    });
    res.status(202).json({ commandId });
  });
  router.get("/profiles/:id/versions", async (req, res) =>
    res.json({
      items: (
        await db.pool.query(
          "SELECT * FROM runner_profile_versions WHERE profile_id=$1 ORDER BY created_at DESC LIMIT 50",
          [z.uuid().parse(req.params.id)],
        )
      ).rows,
    }),
  );
  router.post("/profiles/:id/rollback", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z.strictObject({ versionId: z.uuid() }).parse(req.body);
    await transaction(db, async (c) => {
      const version = (
        await c.query(
          "SELECT config FROM runner_profile_versions WHERE id=$1 AND profile_id=$2",
          [input.versionId, id],
        )
      ).rows[0];
      if (!version) throw conflict("Unknown profile version");
      const p = version.config;
      await c.query(
        "INSERT INTO runner_profile_versions(id,profile_id,config) SELECT $1,id,to_jsonb(p) FROM runner_profiles p WHERE id=$2",
        [randomUUID(), id],
      );
      await c.query(
        "UPDATE runner_profiles SET image=$2,cpu=$3,memory_mb=$4,disk_gb=$5,timeout_minutes=$6,approved=$7 WHERE id=$1",
        [
          id,
          p.image,
          p.cpu,
          p.memory_mb,
          p.disk_gb,
          p.timeout_minutes,
          p.approved,
        ],
      );
      await audit(c, res.locals.session.user_id, "profile.rollback", id, {
        versionId: input.versionId,
      });
    });
    res.json({ ok: true });
  });
  router.get("/search", async (req, res) => {
    const input = z.string().min(2).max(100).parse(req.query.q),
      pattern = "%" + input.replace(/[\\%_]/g, "\\$&") + "%";
    const rows = await db.pool.query(
      `SELECT 'repositories' AS kind,id::text,name FROM repositories WHERE name ILIKE $1 UNION ALL SELECT 'servers',id::text,name FROM servers WHERE name ILIKE $1 UNION ALL SELECT 'workflows',id::text,name FROM workflows WHERE name ILIKE $1 UNION ALL SELECT 'runners',name,name FROM runner_instances WHERE name ILIKE $1 LIMIT 60`,
      [pattern],
    );
    res.json({ items: rows.rows });
  });
  router.get("/runners/:name/logs", async (req, res) => {
    const after = z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(req.query.after ?? 0);
    res.json({
      items: (
        await db.pool.query(
          "SELECT id,sequence,text,created_at FROM runner_log_chunks WHERE runner_name=$1 AND id>$2 ORDER BY id LIMIT 100",
          [req.params.name, after],
        )
      ).rows,
    });
  });
  router.post("/runners/:name/logs", async (req, res) => {
    await transaction(db, async (c) => {
      const r = (
        await c.query(
          "SELECT r.*,s.generation FROM runner_instances r JOIN servers s ON s.id=r.server_id WHERE r.name=$1 AND r.state IN ('online','busy') FOR UPDATE OF r",
          [req.params.name],
        )
      ).rows[0];
      if (!r) throw conflict("Runner is not active");
      if (
        !(
          await c.query(
            "SELECT 1 FROM agent_commands WHERE runner_name=$1 AND type='COLLECT_RUNNER_LOGS' AND state IN ('pending','delivered') AND expires_at>now()",
            [r.name],
          )
        ).rowCount
      )
        await enqueue(
          c,
          crypt,
          r.server_id,
          r.generation,
          { type: "COLLECT_RUNNER_LOGS", name: r.name },
          r.name,
        );
    });
    res.sendStatus(202);
  });
  router.get("/logs/export", async (req, res) => {
    const q = z
      .string()
      .max(100)
      .parse(req.query.q ?? "");
    const rows = await db.pool.query(
      "SELECT id,server_id,type,detail,created_at FROM agent_events WHERE detail ILIKE $1 ORDER BY created_at DESC LIMIT 1000",
      ["%" + q + "%"],
    );
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="ci-events.ndjson"',
    );
    res.send(rows.rows.map((r) => JSON.stringify(r)).join("\n"));
  });
  router.get("/notification-preferences", async (_req, res) =>
    res.json(
      (
        await db.pool.query(
          "SELECT enabled,events FROM notification_preferences WHERE id=1",
        )
      ).rows[0],
    ),
  );
  router.patch("/notification-preferences", async (req, res) => {
    const p = z
      .strictObject({
        enabled: z.boolean(),
        events: z.array(z.string().min(1).max(100)).max(50),
      })
      .parse(req.body);
    await transaction(db, async (c) => {
      await c.query(
        "UPDATE notification_preferences SET enabled=$1,events=$2 WHERE id=1",
        [p.enabled, JSON.stringify(p.events)],
      );
      await audit(c, res.locals.session.user_id, "notifications.preferences");
    });
    res.json({ ok: true });
  });
  router.get("/notifications", async (_req, res) =>
    res.json({
      items: (
        await db.pool.query(
          "SELECT * FROM notifications ORDER BY id DESC LIMIT 100",
        )
      ).rows,
    }),
  );
  router.post("/notifications/read", async (_req, res) => {
    await db.pool.query(
      "UPDATE notifications SET read_at=now() WHERE read_at IS NULL",
    );
    res.sendStatus(204);
  });
  router.post("/backups", async (_req, res) => {
    if (!process.env.BACKUP_DIRECTORY || !process.env.BACKUP_ENCRYPTION_KEY) {
      res.status(503).json({
        error: "Configure protected backup storage and encryption key first",
      });
      return;
    }
    const id = randomUUID(),
      task = randomUUID();
    await transaction(db, async (c) => {
      await c.query(
        "INSERT INTO backup_records(id,kind,location) VALUES($1,'postgresql',$2)",
        [id, id + ".dump.enc"],
      );
      await c.query(
        "INSERT INTO operational_tasks(id,type,reference_id) VALUES($1,'backup',$2)",
        [task, id],
      );
      await audit(c, res.locals.session.user_id, "backup.requested", id);
    });
    res.status(202).json({ id, taskId: task });
  });
  router.post("/backups/:id/verify", async (req, res) => {
    if (!process.env.RESTORE_VALIDATION_DATABASE_URL) {
      res.status(503).json({
        error: "Configure a separate disposable *_restore_test database first",
      });
      return;
    }
    const id = z.uuid().parse(req.params.id),
      task = randomUUID();
    await transaction(db, async (c) => {
      if (
        !(
          await c.query(
            "SELECT 1 FROM backup_records WHERE id=$1 AND state='completed'",
            [id],
          )
        ).rowCount
      )
        throw conflict("Backup is not complete");
      await c.query(
        "INSERT INTO operational_tasks(id,type,reference_id) VALUES($1,'restore-validation',$2)",
        [task, id],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "backup.verification.requested",
        id,
      );
    });
    res.status(202).json({ taskId: task });
  });
  router.get("/tasks", async (_req, res) =>
    res.json({
      items: (
        await db.pool.query(
          "SELECT * FROM operational_tasks ORDER BY created_at DESC LIMIT 100",
        )
      ).rows,
    }),
  );
  router.patch("/backup-schedule", async (req, res) => {
    const input = z
      .strictObject({
        enabled: z.boolean(),
        intervalHours: z.number().int().min(6).max(720),
      })
      .parse(req.body);
    if (
      input.enabled &&
      (!process.env.BACKUP_DIRECTORY || !process.env.BACKUP_ENCRYPTION_KEY)
    ) {
      res.status(503).json({
        error: "Configure backup storage and encryption before scheduling",
      });
      return;
    }
    await transaction(db, async (c) => {
      await c.query(
        "INSERT INTO system_settings(key,value) VALUES('backups',$1) ON CONFLICT(key) DO UPDATE SET value=system_settings.value||$1::jsonb",
        [JSON.stringify(input)],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "backup.schedule.updated",
        undefined,
        input,
      );
    });
    res.json({ ok: true });
  });
  router.post("/jobs/:id/retry-provision", async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    await transaction(db, async (c) => {
      if (
        (await c.query("SELECT 1 FROM job_reservations WHERE job_id=$1", [id]))
          .rowCount
      )
        throw conflict("Existing reservation must be reconciled first");
      await c.query("DELETE FROM registration_failures WHERE job_id=$1", [id]);
      await c.query(
        "UPDATE runner_instances SET updated_at=now()-interval '11 minutes' WHERE job_id=$1 AND state='failed'",
        [id],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "job.provisioning.retry",
        String(id),
      );
    });
    res.json({ ok: true });
  });
  router.get("/entities/:kind/:id", async (req, res) => {
    const tables: Record<
      string,
      { table: string; key: string; columns: string }
    > = {
      repositories: { table: "repositories", key: "id", columns: "*" },
      servers: {
        table: "servers",
        key: "id",
        columns:
          "id,name,mode,state,capabilities,configuration,heartbeat_at,credential_expires_at,generation",
      },
      workflows: { table: "workflows", key: "id", columns: "*" },
      runs: { table: "workflow_runs", key: "id", columns: "*" },
      jobs: { table: "jobs", key: "id", columns: "*" },
      runners: { table: "runner_instances", key: "name", columns: "*" },
    };
    const kind = z.string().parse(req.params.kind),
      q = tables[kind];
    if (!q) {
      res.sendStatus(404);
      return;
    }
    const row = (
      await db.pool.query(
        `SELECT ${q.columns} FROM ${q.table} WHERE ${q.key}::text=$1`,
        [z.string().max(200).parse(req.params.id)],
      )
    ).rows[0];
    if (!row) {
      res.sendStatus(404);
      return;
    }
    const history =
      kind === "runs"
        ? (
            await db.pool.query(
              "SELECT * FROM workflow_run_attempts WHERE run_id=$1 ORDER BY attempt DESC",
              [row.id],
            )
          ).rows
        : kind === "jobs"
          ? (
              await db.pool.query(
                "SELECT * FROM job_status_events WHERE job_id=$1 ORDER BY id DESC LIMIT 100",
                [row.id],
              )
            ).rows
          : [];
    const related =
      kind === "runs"
        ? (
            await db.pool.query(
              "SELECT j.id,j.status,j.conclusion,j.labels,j.metadata->>'name' AS name,d.reason AS waiting_reason,ri.name AS runner_name,s.name AS server_name FROM jobs j LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id LEFT JOIN runner_instances ri ON ri.actual_job_id=j.id LEFT JOIN servers s ON s.id=ri.server_id WHERE j.run_id=$1 ORDER BY j.id",
              [row.id],
            )
          ).rows
        : kind === "jobs"
          ? (
              await db.pool.query(
                "SELECT d.reason AS waiting_reason,d.unschedulable,ri.name AS runner_name,s.name AS server_name,p.name AS profile,p.architecture FROM jobs j LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id LEFT JOIN runner_instances ri ON ri.actual_job_id=j.id LEFT JOIN servers s ON s.id=ri.server_id LEFT JOIN runner_profiles p ON p.id=ri.profile_id WHERE j.id=$1",
                [row.id],
              )
            ).rows
          : kind === "workflows"
            ? (
                await db.pool.query(
                  "SELECT id,status,conclusion,branch,event,attempt,updated_at FROM workflow_runs WHERE workflow_id=$1 ORDER BY updated_at DESC LIMIT 50",
                  [row.id],
                )
              ).rows
            : [];
    res.json({ record: row, history, related });
  });
  router.get("/servers/:id/metrics", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      hours = z.coerce
        .number()
        .int()
        .min(1)
        .max(168)
        .parse(req.query.hours ?? 24);
    res.json({
      items: (
        await db.pool.query(
          "SELECT date_trunc('minute',created_at) AS time,avg((data->>'cpuPercent')::real) AS cpu,avg((data->>'memoryPercent')::real) AS memory,avg((data->>'diskGb')::real) AS disk FROM server_metrics WHERE server_id=$1 AND created_at>now()-$2::int*interval '1 hour' GROUP BY 1 ORDER BY 1 DESC LIMIT 500",
          [id, hours],
        )
      ).rows.reverse(),
    });
  });
  return router;
}
