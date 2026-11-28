import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  serverConfigSchema,
  connectionState,
  pendingSwitchStates,
  type CommandPayload,
} from "@self-hosted-ci/shared";
import { releaseEnvelope } from "@self-hosted-ci/engine/security/releases";
import { hash, token, type cipher } from "../crypto.js";
import { enqueue, audit } from "../queue.js";
import { conflict, HttpError, notFound } from "../errors.js";
import type { Environment } from "../config.js";
import type { Scheduler } from "../scheduler.js";
import { recentAuth } from "./auth.js";

const pending = pendingSwitchStates.map((s) => `'${s}'`).join(",");
/** Conservative presets; the worker re-validates every limit locally. */
export function presetConfiguration(mode: "shared" | "dedicated") {
  return mode === "shared"
    ? {
        maximum: 1,
        reserveCpu: 2,
        reserveMemoryMb: 6144,
        minimumFreeDiskGb: 20,
        maxCpuPercent: 75,
        maxMemoryPercent: 80,
      }
    : {
        maximum: 1,
        reserveCpu: 0.5,
        reserveMemoryMb: 1536,
        minimumFreeDiskGb: 15,
        maxCpuPercent: 85,
        maxMemoryPercent: 85,
      };
}
export function serverView(
  s: { state: string } & Record<string, any>,
  offlineSeconds: number,
) {
  const { credential_hash: _hidden, ...rest } = s;
  void _hidden;
  return { ...rest, connection: connectionState(s, offlineSeconds) };
}
export function servers(
  db: DB,
  env: Environment,
  crypt: ReturnType<typeof cipher>,
  scheduler?: Scheduler,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  const needScheduler = () => {
    if (!scheduler)
      throw new HttpError(
        503,
        "Scheduler unavailable until the GitHub App is configured",
      );
    return scheduler;
  };
  router.get("/servers/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const s = (
      await db.pool.query(
        "SELECT id,name,mode,state,provider,priority,generation,heartbeat_at,capabilities,configuration,credential_expires_at,agent_state,rotation_requested,created_at FROM servers WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!s) throw notFound("Unknown server");
    const [reserved, runners, events, switches, settings] = await Promise.all([
      db.pool.query(
        "SELECT count(*)::int AS count,coalesce(sum(ri.cpu),0)::real AS cpu,coalesce(sum(ri.memory_mb),0)::int AS memory_mb,coalesce(sum(ri.disk_gb),0)::real AS disk_gb FROM job_reservations jr JOIN runner_instances ri ON ri.name=jr.runner_name WHERE jr.server_id=$1",
        [id],
      ),
      db.pool.query(
        "SELECT name,state,repo_id,job_id,actual_job_id,cpu,memory_mb,created_at,updated_at FROM runner_instances WHERE server_id=$1 ORDER BY created_at DESC LIMIT 50",
        [id],
      ),
      db.pool.query(
        "SELECT id,type,detail,runner_name,created_at FROM agent_events WHERE server_id=$1 ORDER BY created_at DESC LIMIT 50",
        [id],
      ),
      db.pool.query(
        "SELECT id,state,reason,source_id,target_id,created_at FROM server_switch_operations WHERE source_id=$1 OR target_id=$1 ORDER BY created_at DESC LIMIT 10",
        [id],
      ),
      db.pool.query("SELECT value FROM system_settings WHERE key='scheduler'"),
    ]);
    const cfg = serverConfigSchema.safeParse(s.configuration);
    const cap = s.capabilities ?? {};
    const r = reserved.rows[0];
    res.json({
      ...serverView(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
      active: settings.rows[0]?.value?.activeServerId === id,
      reserved: r,
      capacity:
        cfg.success && cap.cpu
          ? {
              runners: Math.max(0, cfg.data.maximum - r.count),
              cpu: Math.max(0, cap.cpu - cfg.data.reserveCpu - r.cpu),
              memoryMb: Math.max(
                0,
                cap.memoryMb - cfg.data.reserveMemoryMb - r.memory_mb,
              ),
            }
          : null,
      runners: runners.rows,
      events: events.rows,
      switches: switches.rows,
    });
  });
  router.post("/servers", async (req, res) => {
    const input = z
        .strictObject({
          name: z.string().min(1).max(80),
          mode: z.enum(["shared", "dedicated"]),
          provider: z.string().max(80).nullable().default(null),
          priority: z.number().int().min(0).max(1000).default(100),
        })
        .parse(req.body),
      id = randomUUID(),
      secret = token();
    await transaction(db, async (c) => {
      await c.query(
        "INSERT INTO servers(id,name,mode,configuration,provider,priority) VALUES($1,$2,$3,$4,$5,$6)",
        [
          id,
          input.name,
          input.mode,
          JSON.stringify(presetConfiguration(input.mode)),
          input.provider,
          input.priority,
        ],
      );
      await c.query(
        "INSERT INTO server_enrollment_tokens VALUES($1,$2,now()+interval '15 minutes',NULL)",
        [hash(secret), id],
      );
      await audit(c, res.locals.session.user_id, "server.created", id, {
        mode: input.mode,
      });
    });
    res
      .status(201)
      .json({ id, enrollmentToken: secret, expiresInSeconds: 900 });
  });
  router.patch("/servers/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z
        .strictObject({
          name: z.string().min(1).max(80),
          configuration: serverConfigSchema,
          provider: z.string().max(80).nullable().optional(),
          priority: z.number().int().min(0).max(1000).optional(),
        })
        .parse(req.body);
    await transaction(db, async (c) => {
      const s = (
        await c.query(
          "SELECT capabilities FROM servers WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!s) throw notFound("Unknown server");
      // Reject combinations the host cannot satisfy instead of failing every provisioning attempt.
      if (
        s.capabilities?.memoryMb &&
        input.configuration.reserveMemoryMb >= s.capabilities.memoryMb
      )
        throw conflict(
          "Reserved memory must be lower than the server's total memory",
        );
      if (
        s.capabilities?.cpu &&
        input.configuration.reserveCpu >= s.capabilities.cpu
      )
        throw conflict(
          "Reserved CPU must be lower than the server's CPU capacity",
        );
      await c.query(
        "UPDATE servers SET name=$2,configuration=$3,provider=coalesce($4,provider),priority=coalesce($5,priority) WHERE id=$1",
        [
          id,
          input.name,
          JSON.stringify(input.configuration),
          input.provider ?? null,
          input.priority ?? null,
        ],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "server.configuration",
        id,
        input,
      );
    });
    res.json({ ok: true });
  });
  const sensitive = new Set(["revoke", "decommission", "rotate-credentials"]);
  router.post(
    "/servers/:id/action",
    (req, res, next) =>
      sensitive.has(String(req.body?.action)) ? recent(req, res, next) : next(),
    async (req, res) => {
      const id = z.uuid().parse(req.params.id),
        input = z
          .strictObject({
            action: z.enum([
              "activate",
              "pause",
              "resume",
              "drain",
              "maintenance",
              "leave-maintenance",
              "revoke",
              "decommission",
              "diagnostics",
              "verify-images",
              "reconcile",
              "rotate-credentials",
            ]),
            acceptIncompatibleJobs: z.boolean().default(false),
          })
          .parse(req.body);
      if (input.action === "activate") {
        res
          .status(202)
          .json(
            await needScheduler().requestSwitch(
              id,
              input.acceptIncompatibleJobs,
              res.locals.session.user_id,
            ),
          );
        return;
      }
      await transaction(db, async (c) => {
        const cfg = (
          await c.query(
            "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
          )
        ).rows[0].value;
        const s = (
          await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
        ).rows[0];
        if (!s) throw notFound("Unknown server");
        const commands: Record<string, CommandPayload["type"]> = {
          diagnostics: "RUN_DIAGNOSTICS",
          "verify-images": "VERIFY_IMAGES",
          reconcile: "RECONCILE",
        };
        if (commands[input.action]) {
          if (["revoked", "decommissioned"].includes(s.state))
            throw conflict(`Server is ${s.state}`);
          await enqueue(c, crypt, id, s.generation, {
            type: commands[input.action],
          } as CommandPayload);
        } else if (input.action === "rotate-credentials") {
          if (!s.credential_hash)
            throw conflict("Server has no enrolled credential");
          await c.query(
            "UPDATE servers SET rotation_requested=true WHERE id=$1",
            [id],
          );
        } else {
          const switching = (
            await c.query(
              `SELECT 1 FROM server_switch_operations WHERE state IN (${pending}) AND (source_id=$1 OR target_id=$1)`,
              [id],
            )
          ).rowCount;
          if (switching && input.action !== "revoke")
            throw conflict(
              "A server switch involving this server is in progress; cancel or complete it first",
            );
          const transitions: Record<
            string,
            { from: string[]; to: string; command?: CommandPayload["type"] }
          > = {
            pause: {
              from: ["active", "standby"],
              to: "paused",
              command: "PAUSE_SCHEDULING",
            },
            resume: {
              from: ["paused", "draining"],
              to: cfg.activeServerId === id ? "active" : "standby",
              command: "RESUME",
            },
            drain: {
              from: ["active", "standby", "paused"],
              to: "draining",
              command: "DRAIN",
            },
            maintenance: {
              from: ["active", "standby", "paused", "draining"],
              to: "maintenance",
              command: "PAUSE_SCHEDULING",
            },
            "leave-maintenance": {
              from: ["maintenance"],
              to: cfg.activeServerId === id ? "active" : "standby",
              command: "RESUME",
            },
            revoke: {
              from: ["standby", "active", "paused", "draining", "maintenance"],
              to: "revoked",
            },
            decommission: {
              from: ["standby", "paused", "maintenance", "revoked"],
              to: "decommissioned",
            },
          };
          const t = transitions[input.action]!;
          if (!t.from.includes(s.state))
            throw conflict(
              `Cannot ${input.action} a server that is ${s.state}`,
            );
          if (input.action === "decommission") {
            if (
              (
                await c.query(
                  "SELECT 1 FROM job_reservations WHERE server_id=$1",
                  [id],
                )
              ).rowCount
            )
              throw conflict(
                "Drain and confirm cleanup before decommissioning",
              );
            if (cfg.activeServerId === id)
              throw conflict(
                "Switch the active server before decommissioning it",
              );
          }
          if (input.action === "revoke" && cfg.activeServerId === id)
            await c.query(
              "UPDATE system_settings SET value=jsonb_set(value,'{activeServerId}','null') WHERE key='scheduler'",
            );
          await c.query(
            "UPDATE servers SET state=$2,credential_hash=CASE WHEN $2 IN ('revoked','decommissioned') THEN NULL ELSE credential_hash END WHERE id=$1",
            [id, t.to],
          );
          if (["revoked", "decommissioned"].includes(t.to)) {
            await c.query("DELETE FROM server_credentials WHERE server_id=$1", [
              id,
            ]);
            await c.query(
              "UPDATE server_enrollment_tokens SET used_at=coalesce(used_at,now()) WHERE server_id=$1",
              [id],
            );
            await c.query(
              "UPDATE agent_commands SET state='expired',payload='' WHERE server_id=$1 AND state IN ('pending','delivered')",
              [id],
            );
          }
          if (t.command)
            await enqueue(c, crypt, id, s.generation, {
              type: t.command,
            } as CommandPayload);
        }
        await audit(
          c,
          res.locals.session.user_id,
          "server." + input.action,
          id,
        );
      });
      res.json({ ok: true });
    },
  );
  router.post("/servers/:id/enrollment", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      secret = token();
    await transaction(db, async (c) => {
      const s = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      if (
        !s ||
        s.credential_hash ||
        ["revoked", "decommissioned"].includes(s.state)
      )
        throw conflict("Only pending servers can receive enrollment tokens");
      await c.query("DELETE FROM server_enrollment_tokens WHERE server_id=$1", [
        id,
      ]);
      await c.query(
        "INSERT INTO server_enrollment_tokens VALUES($1,$2,now()+interval '15 minutes',NULL)",
        [hash(secret), id],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "server.enrollment.renewed",
        id,
      );
    });
    res.json({ enrollmentToken: secret, expiresInSeconds: 900 });
  });
  router.get("/enrollment/tokens", async (_req, res) => {
    res.json({
      items: (
        await db.pool.query(
          "SELECT t.server_id,s.name,t.expires_at,t.used_at,t.expires_at>now() AND t.used_at IS NULL AS usable FROM server_enrollment_tokens t JOIN servers s ON s.id=t.server_id ORDER BY t.expires_at DESC LIMIT 100",
        )
      ).rows,
    });
  });
  router.delete("/enrollment/tokens/:serverId", async (req, res) => {
    const id = z.uuid().parse(req.params.serverId);
    await transaction(db, async (c) => {
      await c.query(
        "UPDATE server_enrollment_tokens SET used_at=now() WHERE server_id=$1 AND used_at IS NULL",
        [id],
      );
      await audit(
        c,
        res.locals.session.user_id,
        "server.enrollment.revoked",
        id,
      );
    });
    res.sendStatus(204);
  });
  router.post("/servers/:id/upgrade", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z.strictObject({ release: releaseEnvelope }).parse(req.body);
    const commandId = await transaction(db, async (c) => {
      const s = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      if (!s) throw notFound("Unknown server");
      if (!["paused", "maintenance", "standby"].includes(s.state))
        throw conflict(
          "Pause, drain or place the server in maintenance before upgrading",
        );
      if (
        (
          await c.query("SELECT 1 FROM job_reservations WHERE server_id=$1", [
            id,
          ])
        ).rowCount
      )
        throw conflict("Wait for confirmed runner cleanup before upgrading");
      if (s.capabilities?.architecture !== input.release.document.architecture)
        throw conflict("Release architecture does not match the server");
      // The worker verifies the signature against its root-owned trust key before staging.
      const command = await enqueue(c, crypt, id, s.generation, {
        type: "PREPARE_UPGRADE",
        release: input.release,
      });
      await audit(
        c,
        res.locals.session.user_id,
        "agent.upgrade.requested",
        id,
        {
          version: input.release.document.version,
          release: input.release.document.id,
        },
      );
      return command;
    });
    res.status(202).json({ commandId });
  });
  router.get("/servers/:id/switch-preview", async (req, res) => {
    res.json(await needScheduler().preview(z.uuid().parse(req.params.id)));
  });
  router.post("/servers/:id/switch", async (req, res) => {
    const input = z
      .strictObject({
        acceptIncompatibleJobs: z.boolean().default(false),
        drainTimeoutMinutes: z.number().int().min(5).max(720).default(30),
      })
      .parse(req.body ?? {});
    res
      .status(202)
      .json(
        await needScheduler().requestSwitch(
          z.uuid().parse(req.params.id),
          input.acceptIncompatibleJobs,
          res.locals.session.user_id,
          input.drainTimeoutMinutes,
        ),
      );
  });
  router.get("/switches/:id", async (req, res) => {
    const op = (
      await db.pool.query(
        "SELECT o.*,s.name AS source_name,t.name AS target_name FROM server_switch_operations o LEFT JOIN servers s ON s.id=o.source_id JOIN servers t ON t.id=o.target_id WHERE o.id=$1",
        [z.uuid().parse(req.params.id)],
      )
    ).rows[0];
    if (!op) throw notFound("Unknown switch");
    res.json(op);
  });
  router.post("/switches/:id/cancel", async (req, res) => {
    await needScheduler().cancelSwitch(
      z.uuid().parse(req.params.id),
      res.locals.session.user_id,
    );
    res.json({ ok: true });
  });
  router.post("/switches/:id/retry", async (req, res) => {
    await needScheduler().retrySwitch(
      z.uuid().parse(req.params.id),
      res.locals.session.user_id,
    );
    res.json({ ok: true });
  });
  router.post("/switches/:id/rollback", async (req, res) => {
    res.json(
      await needScheduler().rollbackSwitch(
        z.uuid().parse(req.params.id),
        res.locals.session.user_id,
      ),
    );
  });
  router.post("/switches/:id/force", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z
        .strictObject({
          confirm: z.string().min(1).max(80),
          evidence: z.string().min(20).max(2000),
        })
        .parse(req.body);
    const op = (
      await db.pool.query(
        "SELECT s.name FROM server_switch_operations o JOIN servers s ON s.id=o.source_id WHERE o.id=$1",
        [id],
      )
    ).rows[0];
    if (!op || op.name !== input.confirm)
      throw conflict(
        "Type the exact source server name to confirm the forced cutover",
      );
    res.json(
      await needScheduler().forceSwitch(
        id,
        res.locals.session.user_id,
        input.evidence,
      ),
    );
  });
  return router;
}
