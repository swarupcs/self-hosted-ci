import { sanitizeLog } from "./failure-evidence.js";
import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, gt, ilike, inArray, isNull, sql } from "drizzle-orm";
import {
  schema,
  storedColumns,
  transaction,
  type DB,
} from "@self-hosted-ci/database";
import { image } from "@self-hosted-ci/shared";
import type { cipher } from "./crypto.js";
import { enqueue, audit } from "./queue.js";
import { privateAdmission } from "./repository-policy.js";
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
    const result = await transaction(db, async (c, tx) => {
      // Serializes policy versions across API replicas.
      await c.query("SELECT pg_advisory_xact_lock(192734,2)");
      const [s] = await tx
        .select({
          state: schema.servers.state,
          generation: schema.servers.generation,
          capabilities: schema.servers.capabilities,
          configuration: schema.servers.configuration,
        })
        .from(schema.servers)
        .where(eq(schema.servers.id, id))
        .for("update");
      if (!s || !["paused", "maintenance", "standby"].includes(s.state))
        throw conflict("Pause or drain server before configuration");
      const reserved = await tx
        .select({ jobId: schema.jobReservations.jobId })
        .from(schema.jobReservations)
        .where(eq(schema.jobReservations.serverId, id))
        .limit(1);
      if (reserved.length) throw conflict("Wait for confirmed runner cleanup");
      const architecture = s.capabilities.architecture;
      if (architecture !== "amd64" && architecture !== "arm64")
        throw conflict("Server has not reported a supported architecture");
      const profiles = await tx
        .select()
        .from(schema.runnerProfiles)
        .where(
          and(
            eq(schema.runnerProfiles.approved, true),
            eq(schema.runnerProfiles.architecture, architecture),
          ),
        );
      if (!profiles.length) throw conflict("Approve native profiles first");
      const versions = schema.serverConfigurationVersions;
      const [next] = await tx
        .select({
          version: sql<number>`coalesce(max(${versions.version}),0)+1`,
        })
        .from(versions)
        .where(eq(versions.serverId, id));
      const version = Number(next?.version ?? 1);
      const cfg = s.configuration as {
          reserveCpu: number;
          reserveMemoryMb: number;
          minimumFreeDiskGb: number;
          maxCpuPercent: number;
          maxMemoryPercent: number;
          maximum: number;
        },
        policy = signPolicy({
          version,
          serverId: id,
          architecture,
          profiles: Object.fromEntries(
            profiles.map((p) => [
              p.name,
              {
                image: p.image,
                cpu: p.cpu,
                memory_mb: p.memoryMb,
                disk_gb: p.diskGb,
                timeout_minutes: p.timeoutMinutes,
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
      await tx.insert(versions).values({
        serverId: id,
        version,
        configuration: policy.document as Record<string, unknown>,
        commandId,
      });
      await audit(
        c,
        res.locals.session.userId,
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
      items: await db.orm
        .select(storedColumns(schema.serverConfigurationVersions))
        .from(schema.serverConfigurationVersions)
        .where(
          eq(
            schema.serverConfigurationVersions.serverId,
            z.uuid().parse(req.params.id),
          ),
        )
        .orderBy(desc(schema.serverConfigurationVersions.version))
        .limit(50),
    }),
  );
  router.post("/servers/:id/preload", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z.strictObject({ image }).parse(req.body);
    const commandId = await transaction(db, async (c, tx) => {
      const [s] = await tx
        .select({ generation: schema.servers.generation })
        .from(schema.servers)
        .where(
          and(
            eq(schema.servers.id, id),
            sql`${schema.servers.state} NOT IN ('revoked','decommissioned')`,
          ),
        )
        .for("update");
      if (!s) throw conflict("Unknown server");
      const versions = schema.serverConfigurationVersions;
      const [current] = await tx
        .select({ configuration: versions.configuration })
        .from(versions)
        .where(and(eq(versions.serverId, id), eq(versions.state, "completed")))
        .orderBy(desc(versions.version))
        .limit(1);
      const approved = (current?.configuration.profiles ?? {}) as Record<
        string,
        { image?: string }
      >;
      if (!Object.values(approved).some((p) => p.image === input.image))
        throw conflict("Deploy a signed policy approving this image first");
      const command = await enqueue(c, crypt, id, s.generation, {
        type: "PRELOAD_IMAGE",
        image: input.image,
      });
      await audit(c, res.locals.session.userId, "image.preload", id, {
        image: input.image,
      });
      return command;
    });
    res.status(202).json({ commandId });
  });
  router.get("/profiles/:id/versions", async (req, res) =>
    res.json({
      items: await db.orm
        .select(storedColumns(schema.runnerProfileVersions))
        .from(schema.runnerProfileVersions)
        .where(
          eq(
            schema.runnerProfileVersions.profileId,
            z.uuid().parse(req.params.id),
          ),
        )
        .orderBy(desc(schema.runnerProfileVersions.createdAt))
        .limit(50),
    }),
  );
  router.post("/profiles/:id/rollback", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z.strictObject({ versionId: z.uuid() }).parse(req.body);
    // Stored versions are rows of runner_profiles captured with to_jsonb (snake_case).
    const stored = z.object({
      image: z.string(),
      cpu: z.number(),
      memory_mb: z.number().int(),
      disk_gb: z.number(),
      timeout_minutes: z.number().int(),
      approved: z.boolean(),
    });
    await transaction(db, async (c, tx) => {
      const profiles = schema.runnerProfiles,
        versions = schema.runnerProfileVersions;
      const [version] = await tx
        .select({ config: versions.config })
        .from(versions)
        .where(
          and(eq(versions.id, input.versionId), eq(versions.profileId, id)),
        );
      if (!version) throw conflict("Unknown profile version");
      const p = stored.parse(version.config);
      const [currentRow] = await tx
        .select({ config: sql<Record<string, unknown>>`to_jsonb(${profiles})` })
        .from(profiles)
        .where(eq(profiles.id, id))
        .for("update");
      if (currentRow)
        await tx.insert(versions).values({
          id: randomUUID(),
          profileId: id,
          config: currentRow.config,
        });
      await tx
        .update(profiles)
        .set({
          image: p.image,
          cpu: p.cpu,
          memoryMb: p.memory_mb,
          diskGb: p.disk_gb,
          timeoutMinutes: p.timeout_minutes,
          approved: p.approved,
        })
        .where(eq(profiles.id, id));
      await audit(c, res.locals.session.userId, "profile.rollback", id, {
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
    const chunks = schema.runnerLogChunks;
    res.json({
      items: (
        await db.orm
          .select({
            id: chunks.id,
            sequence: chunks.sequence,
            text: chunks.text,
            created_at: chunks.createdAt,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.runnerName, z.string().max(120).parse(req.params.name)),
              gt(chunks.id, after),
            ),
          )
          .orderBy(chunks.id)
          .limit(100)
      ).map((entry) => ({ ...entry, text: sanitizeLog(entry.text) })),
    });
  });
  router.post("/runners/:name/logs", async (req, res) => {
    await transaction(db, async (c, tx) => {
      const runners = schema.runnerInstances,
        commands = schema.agentCommands;
      const [r] = await tx
        .select({
          name: runners.name,
          serverId: runners.serverId,
          generation: schema.servers.generation,
        })
        .from(runners)
        .innerJoin(schema.servers, eq(schema.servers.id, runners.serverId))
        .where(
          and(
            eq(runners.name, z.string().max(120).parse(req.params.name)),
            inArray(runners.state, ["online", "busy"]),
          ),
        )
        .for("update", { of: runners });
      if (!r) throw conflict("Runner is not active");
      // At most one outstanding collection request per runner.
      const outstanding = await tx
        .select({ id: commands.id })
        .from(commands)
        .where(
          and(
            eq(commands.runnerName, r.name),
            eq(commands.type, "COLLECT_RUNNER_LOGS"),
            inArray(commands.state, ["pending", "delivered"]),
            gt(commands.expiresAt, sql`now()`),
          ),
        )
        .limit(1);
      if (!outstanding.length)
        await enqueue(
          c,
          crypt,
          r.serverId,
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
    const ev = schema.agentEvents;
    const rows = await db.orm
      .select({
        id: ev.id,
        server_id: ev.serverId,
        type: ev.type,
        detail: ev.detail,
        created_at: ev.createdAt,
      })
      .from(ev)
      .where(ilike(ev.detail, "%" + q.replace(/[\\%_]/g, "\\$&") + "%"))
      .orderBy(desc(ev.createdAt))
      .limit(1000);
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="ci-events.ndjson"',
    );
    res.send(rows.map((r) => JSON.stringify(r)).join("\n"));
  });
  router.get("/notification-preferences", async (_req, res) =>
    res.json(
      await db.orm.query.notificationPreferences.findFirst({
        columns: { enabled: true, events: true },
        where: eq(schema.notificationPreferences.id, 1),
      }),
    ),
  );
  router.patch("/notification-preferences", async (req, res) => {
    const p = z
      .strictObject({
        enabled: z.boolean(),
        events: z.array(z.string().min(1).max(100)).max(50),
      })
      .parse(req.body);
    await transaction(db, async (c, tx) => {
      await tx
        .update(schema.notificationPreferences)
        .set({ enabled: p.enabled, events: p.events })
        .where(eq(schema.notificationPreferences.id, 1));
      await audit(c, res.locals.session.userId, "notifications.preferences");
    });
    res.json({ ok: true });
  });
  router.get("/notifications", async (_req, res) =>
    res.json({
      items: await db.orm
        .select(storedColumns(schema.notifications))
        .from(schema.notifications)
        .orderBy(desc(schema.notifications.id))
        .limit(100),
    }),
  );
  router.post("/notifications/read", async (_req, res) => {
    await db.orm
      .update(schema.notifications)
      .set({ readAt: sql`now()` })
      .where(isNull(schema.notifications.readAt));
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
    await transaction(db, async (c, tx) => {
      await tx
        .insert(schema.backupRecords)
        .values({ id, kind: "postgresql", location: id + ".dump.enc" });
      await tx
        .insert(schema.operationalTasks)
        .values({ id: task, type: "backup", referenceId: id });
      await audit(c, res.locals.session.userId, "backup.requested", id);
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
    await transaction(db, async (c, tx) => {
      const completed = await tx
        .select({ id: schema.backupRecords.id })
        .from(schema.backupRecords)
        .where(
          and(
            eq(schema.backupRecords.id, id),
            eq(schema.backupRecords.state, "completed"),
          ),
        );
      if (!completed.length) throw conflict("Backup is not complete");
      await tx
        .insert(schema.operationalTasks)
        .values({ id: task, type: "restore-validation", referenceId: id });
      await audit(
        c,
        res.locals.session.userId,
        "backup.verification.requested",
        id,
      );
    });
    res.status(202).json({ taskId: task });
  });
  router.get("/tasks", async (_req, res) =>
    res.json({
      items: await db.orm
        .select(storedColumns(schema.operationalTasks))
        .from(schema.operationalTasks)
        .orderBy(desc(schema.operationalTasks.createdAt))
        .limit(100),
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
    await transaction(db, async (c, tx) => {
      const settings = schema.systemSettings;
      // Merge so keys written by the backup worker (for example lastRunAt) are preserved.
      await tx
        .insert(settings)
        .values({ key: "backups", value: input })
        .onConflictDoUpdate({
          target: settings.key,
          set: {
            value: sql`${settings.value} || ${JSON.stringify(input)}::jsonb`,
          },
        });
      await audit(
        c,
        res.locals.session.userId,
        "backup.schedule.updated",
        undefined,
        input,
      );
    });
    res.json({ ok: true });
  });
  router.post("/jobs/:id/retry-provision", async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    await transaction(db, async (c, tx) => {
      const reserved = await tx
        .select({ jobId: schema.jobReservations.jobId })
        .from(schema.jobReservations)
        .where(eq(schema.jobReservations.jobId, id));
      if (reserved.length)
        throw conflict("Existing reservation must be reconciled first");
      await tx
        .delete(schema.registrationFailures)
        .where(eq(schema.registrationFailures.jobId, id));
      // Moves failed runners past the scheduler's 10-minute retry back-off.
      await tx
        .update(schema.runnerInstances)
        .set({ updatedAt: sql`now() - interval '11 minutes'` })
        .where(
          and(
            eq(schema.runnerInstances.jobId, id),
            eq(schema.runnerInstances.state, "failed"),
          ),
        );
      await audit(
        c,
        res.locals.session.userId,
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
        kind === "runs"
          ? `SELECT wr.*,coalesce(wr.head_repo_id=r.id AND ${privateAdmission},false) AS investigation_available
             FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id WHERE wr.id::text=$1`
          : `SELECT ${q.columns} FROM ${q.table} WHERE ${q.key}::text=$1`,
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
              `SELECT j.id,j.status,j.conclusion,j.labels,j.metadata->>'name' AS name,
                CASE WHEN j.status='in_progress' THEN (SELECT step->>'name' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.metadata->'steps')='array' THEN j.metadata->'steps' ELSE '[]'::jsonb END) step WHERE step->>'status'='in_progress' LIMIT 1) END AS active_step,
                d.reason AS waiting_reason,ri.name AS runner_name,s.name AS server_name FROM jobs j LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id LEFT JOIN runner_instances ri ON ri.actual_job_id=j.id LEFT JOIN servers s ON s.id=ri.server_id WHERE j.run_id=$1 AND j.attempt=$2 ORDER BY j.id`,
              [row.id, row.attempt],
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
        .min(0.25)
        .max(720)
        .parse(req.query.hours ?? 24);
    const query =
      hours <= 1
        ? `SELECT date_trunc('minute',created_at) AS time,avg((data->>'cpuPercent')::real) AS cpu,
         avg((data->>'memoryPercent')::real) AS memory,avg((data->>'diskGb')::real) AS disk
         FROM server_metrics WHERE server_id=$1 AND created_at>now()-$2::real*interval '1 hour'
         GROUP BY 1 ORDER BY 1`
        : `SELECT hour AS time,cpu,memory,disk FROM server_metrics_hourly
         WHERE server_id=$1 AND hour>now()-$2::real*interval '1 hour'
         UNION ALL
         SELECT date_trunc('hour',m.created_at),avg((m.data->>'cpuPercent')::real),
         avg((m.data->>'memoryPercent')::real),avg((m.data->>'diskGb')::real)
         FROM server_metrics m WHERE m.server_id=$1 AND m.created_at>now()-$2::real*interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM server_metrics_hourly h WHERE h.server_id=m.server_id
           AND h.hour=date_trunc('hour',m.created_at)) GROUP BY 1 ORDER BY 1`;
    res.json({
      items: (await db.pool.query(query, [id, hours])).rows,
    });
  });
  return router;
}
