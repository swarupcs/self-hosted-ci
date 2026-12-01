import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  serverConfigSchema,
  hostResourcesSchema,
  workerProfilesSchema,
  connectionState,
  pendingSwitchStates,
  type CommandPayload,
} from "@self-hosted-ci/shared";
import { releaseEnvelope } from "@self-hosted-ci/engine/security/releases";
import { hash, token, type cipher } from "../crypto.js";
import { enqueue, audit } from "../queue.js";
import { conflict, HttpError, notFound } from "../errors.js";
import type { Environment } from "../config.js";
import { readSettings, workerHealth, type Scheduler } from "../scheduler.js";
import {
  applySeedInTransaction,
  classifySeedProfiles,
  planSeed,
} from "../profile-seed.js";
import { autoscaleWorkerKey } from "../cloud-power.js";
import { revokeWorkerAccess } from "../worker-access.js";
import {
  managedEnrollmentKey,
  workerEnrollmentCommand,
} from "../worker-enrollment.js";
import {
  resolveCatalogUpgrade,
  workerReleaseCatalog,
} from "../worker-rollout.js";
import { recentAuth } from "./auth.js";
import { resourcePolicyKey, resourcePolicySchema } from "../resource-policy.js";

const pending = pendingSwitchStates.map((s) => `'${s}'`).join(",");
const workerUpgradeState = z.object({
  installedRelease: z
    .object({ sequence: z.number().int().positive() })
    .optional(),
  upgradeReady: z.boolean().optional(),
  scheduling: z.enum(["enabled", "paused", "draining"]).optional(),
});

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
  const enrollmentCommand = (mode: string) =>
    workerEnrollmentCommand({
      commit: env.WORKER_BOOTSTRAP_COMMIT,
      checksum: env.WORKER_BOOTSTRAP_SHA256,
      owner: scheduler?.github.c.github.owner,
      installationId: scheduler?.github.c.github.installation_id,
      origin: env.API_URL,
      mode,
    });
  const readProfileReport = (s: Record<string, any>) => {
    const health = workerHealth(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS);
    const profiles = workerProfilesSchema.safeParse(
      s.agent_state?.workerProfiles,
    ).data;
    if (
      !profiles?.length ||
      !health.capabilities ||
      health.issues.length ||
      ["revoked", "decommissioned"].includes(s.state)
    )
      return undefined;
    const cap = health.capabilities;
    const verified = new Set(
      cap.images.filter((image) => image.verified).map((image) => image.image),
    );
    const ordered = profiles.sort((a, b) => a.name.localeCompare(b.name));
    return {
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify([cap.architecture, ordered, [...verified].sort()]),
        )
        .digest("hex"),
      profiles: ordered.map((profile) => ({
        ...profile,
        architecture: cap.architecture,
        required: false,
      })),
      worker: {
        server: String(s.name),
        architecture: cap.architecture,
        verified,
      },
      workerProfiles: Object.fromEntries(
        ordered.map((p) => [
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
    };
  };
  router.get("/servers/:id/profile-import", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const s = (await db.pool.query("SELECT * FROM servers WHERE id=$1", [id]))
      .rows[0];
    if (!s) throw notFound("Unknown server");
    const report = readProfileReport(s);
    res.json(
      report
        ? {
            fingerprint: report.fingerprint,
            outcomes: await planSeed(db, report),
          }
        : { outcomes: [] },
    );
  });
  router.post("/servers/:id/profile-import", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const { fingerprint, names } = z
      .strictObject({
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        names: z
          .array(z.string().regex(/^[a-z][a-z0-9-]{0,23}$/))
          .min(1)
          .max(50),
      })
      .parse(req.body);
    const outcomes = await transaction(db, async (c) => {
      const s = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR SHARE", [id])
      ).rows[0];
      if (!s) throw notFound("Unknown server");
      const report = readProfileReport(s);
      if (!report || report.fingerprint !== fingerprint)
        throw conflict(
          "Worker profile verification changed. Refresh and review the new report.",
        );
      const selected = new Set(names);
      const profiles = report.profiles.filter(({ name }) => selected.has(name));
      if (profiles.length !== selected.size)
        throw conflict(
          "A selected profile is missing from the reviewed report.",
        );
      return applySeedInTransaction(
        c,
        { ...report, profiles },
        res.locals.session.userId,
      );
    });
    res.json({ outcomes });
  });
  router.get("/servers/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const t = schema.servers;
    // The credential hash is never selected; response keys keep the API's snake_case contract.
    const [s] = await db.orm
      .select({
        id: t.id,
        name: t.name,
        mode: t.mode,
        state: t.state,
        provider: t.provider,
        priority: t.priority,
        generation: t.generation,
        heartbeat_at: t.heartbeatAt,
        capabilities: t.capabilities,
        configuration: t.configuration,
        credential_expires_at: t.credentialExpiresAt,
        agent_state: t.agentState,
        rotation_requested: t.rotationRequested,
        created_at: t.createdAt,
      })
      .from(t)
      .where(eq(t.id, id));
    if (!s) throw notFound("Unknown server");
    const health = workerHealth(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS);
    const architecture = health.capabilities?.architecture ?? null;
    const ri = schema.runnerInstances,
      jr = schema.jobReservations,
      ev = schema.agentEvents,
      sw = schema.serverSwitchOperations,
      rp = schema.runnerProfiles;
    const detail = await Promise.all([
      db.orm
        .select({
          count: sql<number>`count(*)::int`,
          cpu: sql<number>`coalesce(sum(${ri.cpu}),0)::real`,
          memory_mb: sql<number>`coalesce(sum(${ri.memoryMb}),0)::int`,
          disk_gb: sql<number>`coalesce(sum(${ri.diskGb}),0)::real`,
        })
        .from(jr)
        .innerJoin(ri, eq(ri.name, jr.runnerName))
        .where(eq(jr.serverId, id)),
      db.orm
        .select({
          name: ri.name,
          state: ri.state,
          repo_id: ri.repoId,
          job_id: ri.jobId,
          actual_job_id: ri.actualJobId,
          cpu: ri.cpu,
          memory_mb: ri.memoryMb,
          created_at: ri.createdAt,
          updated_at: ri.updatedAt,
        })
        .from(ri)
        .where(eq(ri.serverId, id))
        .orderBy(desc(ri.createdAt))
        .limit(50),
      db.orm
        .select({
          id: ev.id,
          type: ev.type,
          detail: ev.detail,
          runner_name: ev.runnerName,
          created_at: ev.createdAt,
        })
        .from(ev)
        .where(eq(ev.serverId, id))
        .orderBy(desc(ev.createdAt))
        .limit(50),
      db.orm
        .select({
          id: sw.id,
          state: sw.state,
          reason: sw.reason,
          source_id: sw.sourceId,
          target_id: sw.targetId,
          created_at: sw.createdAt,
        })
        .from(sw)
        .where(sql`${sw.sourceId} = ${id} OR ${sw.targetId} = ${id}`)
        .orderBy(desc(sw.createdAt))
        .limit(10),
      db.orm.query.systemSettings.findFirst({
        where: eq(schema.systemSettings.key, "scheduler"),
      }),
      architecture
        ? db.orm
            .select()
            .from(rp)
            .where(eq(rp.architecture, architecture))
            .orderBy(rp.name)
        : [],
    ]);
    const [reserved, runners, events, switches, settings, nativeProfiles] =
      detail;
    const { paused, mode, activeServerId } = readSettings(settings?.value);
    const imageReports = health.capabilities?.images ?? [];
    const verifiedImages = new Set(
      imageReports
        .filter((report) => report.verified)
        .map((report) => report.image),
    );
    const approvedProfiles = nativeProfiles
      .filter((profile) => profile.approved)
      .map(({ id, name, image }) => ({
        id,
        name,
        image,
        status: verifiedImages.has(image)
          ? "verified"
          : imageReports.some((report) => report.image === image)
            ? "unverified"
            : "missing",
      }));
    const seedCandidates =
      architecture === "amd64"
        ? classifySeedProfiles(nativeProfiles, {
            worker: { server: s.name, architecture, verified: verifiedImages },
          })
            .filter((outcome) => outcome.kind === "insert")
            .map((outcome) => outcome.profile.name)
        : [];
    const workerIssues = [...health.issues];
    if (!["active", "standby"].includes(s.state))
      workerIssues.push(`Worker state is ${s.state}`);
    if (health.capabilities?.pressure)
      workerIssues.push("Worker reports resource pressure");
    const localScheduling = s.agent_state?.scheduling;
    if (localScheduling === "paused" || localScheduling === "draining")
      workerIssues.push(`Local scheduling is ${localScheduling}`);
    const cfg = serverConfigSchema.safeParse(s.configuration);
    const cap = s.capabilities as { cpu?: number; memoryMb?: number };
    const r = reserved[0] ?? { count: 0, cpu: 0, memory_mb: 0, disk_gb: 0 };
    const host = hostResourcesSchema.safeParse(s.agent_state?.hostResources);
    res.json({
      ...serverView(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
      active: activeServerId === id,
      hostResources: host.success
        ? {
            sample: host.data,
            stale: Date.now() - host.data.sampledAt > 90_000,
          }
        : null,
      readiness: {
        workerIssues,
        scheduling: { paused, mode, activeServerId },
        architecture,
        approvedProfiles,
        seedCandidates,
      },
      reserved: r,
      capacity:
        cfg.success && cap.cpu
          ? {
              runners: Math.max(0, cfg.data.maximum - r.count),
              cpu: Math.max(0, cap.cpu - cfg.data.reserveCpu - r.cpu),
              memoryMb: Math.max(
                0,
                (cap.memoryMb ?? 0) - cfg.data.reserveMemoryMb - r.memory_mb,
              ),
            }
          : null,
      runners,
      events,
      switches,
    });
  });
  router.get("/servers/:id/resource-policy", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const { rows } = await db.pool.query(
      `SELECT v.value FROM servers s LEFT JOIN system_settings v ON v.key=$2 WHERE s.id=$1`,
      [id, resourcePolicyKey(id)],
    );
    if (!rows[0]) throw notFound("Unknown server");
    res.json(resourcePolicySchema.parse(rows[0].value ?? {}));
  });
  router.get("/servers/:id/maintenance-preview", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const {
      rows: [worker],
    } = await db.pool.query(
      "SELECT state,heartbeat_at,agent_state FROM servers WHERE id=$1",
      [id],
    );
    if (!worker) throw notFound("Unknown server");
    const [managed, history] = await Promise.all([
      db.pool.query(
        `SELECT ri.name,ri.state,ri.actual_job_id,ri.disk_gb,(jr.runner_name IS NOT NULL) AS reserved
        FROM runner_instances ri LEFT JOIN job_reservations jr ON jr.runner_name=ri.name
        WHERE ri.server_id=$1 AND ri.state NOT IN ('destroyed','failed') ORDER BY ri.created_at LIMIT 100`,
        [id],
      ),
      db.pool.query(
        `SELECT id,type,created_at FROM operational_events WHERE detail->>'target'=$1
        AND type IN ('worker.host-reboot','worker.host-oom','worker.host-disk-low','worker.host-disk-recovered')
        AND created_at>=now()-interval '30 days' ORDER BY created_at DESC LIMIT 50`,
        [id],
      ),
    ]);
    res.json({
      state: worker.state,
      heartbeatAt: worker.heartbeat_at,
      diskConstrained: worker.agent_state?.hostHealth?.diskConstrained ?? null,
      runtimeStorage: worker.agent_state?.runtimeStorage ?? null,
      managedRunners: managed.rows,
      hostEvents: history.rows,
    });
  });
  router.put("/servers/:id/resource-policy", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const policy = resourcePolicySchema.parse(req.body);
    await transaction(db, async (c) => {
      if (
        !(await c.query("SELECT id FROM servers WHERE id=$1 FOR UPDATE", [id]))
          .rowCount
      )
        throw notFound("Unknown server");
      await c.query(
        "INSERT INTO system_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [resourcePolicyKey(id), JSON.stringify(policy)],
      );
      await audit(
        c,
        res.locals.session.userId,
        "server.resource-policy",
        id,
        policy,
      );
    });
    res.json(policy);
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
    await transaction(db, async (c, tx) => {
      await tx.insert(schema.servers).values({
        id,
        name: input.name,
        mode: input.mode,
        configuration: presetConfiguration(input.mode),
        provider: input.provider,
        priority: input.priority,
      });
      // Only the hash of the one-time enrollment token is stored.
      await tx.insert(schema.serverEnrollmentTokens).values({
        tokenHash: hash(secret),
        serverId: id,
        expiresAt: sql`now() + interval '15 minutes'`,
      });
      await audit(c, res.locals.session.userId, "server.created", id, {
        mode: input.mode,
      });
    });
    res.status(201).json({
      id,
      enrollmentToken: secret,
      expiresInSeconds: 900,
      command: enrollmentCommand(input.mode),
    });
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
    await transaction(db, async (c, tx) => {
      const [row] = await tx
        .select({ capabilities: schema.servers.capabilities })
        .from(schema.servers)
        .where(eq(schema.servers.id, id))
        .for("update");
      if (!row) throw notFound("Unknown server");
      const s = row as { capabilities: { memoryMb?: number; cpu?: number } };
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
      await tx
        .update(schema.servers)
        .set({
          name: input.name,
          configuration: input.configuration,
          ...(input.provider != null ? { provider: input.provider } : {}),
          ...(input.priority != null ? { priority: input.priority } : {}),
        })
        .where(eq(schema.servers.id, id));
      await audit(
        c,
        res.locals.session.userId,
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
              res.locals.session.userId,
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
        if (
          ["resume", "drain", "maintenance", "leave-maintenance"].includes(
            input.action,
          )
        ) {
          const power = (
            await c.query(
              "SELECT value->>'state' AS state FROM scheduler_state WHERE key=$1",
              [autoscaleWorkerKey + id],
            )
          ).rows[0]?.state;
          if (power === "cloud-starting" || power === "cloud-stopping")
            throw conflict(
              "A cloud power transition is pending. Resolve it before changing scheduling.",
            );
        }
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
          if (input.action === "pause")
            await c.query(
              `INSERT INTO scheduler_state(key,value) VALUES($1,'{"state":"operator"}')
              ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
              ["ci-autoscale-worker:" + id],
            );
          else
            await c.query("DELETE FROM scheduler_state WHERE key=$1", [
              "ci-autoscale-worker:" + id,
            ]);
          if (["revoked", "decommissioned"].includes(t.to))
            await revokeWorkerAccess(c, id);
          if (t.command)
            await enqueue(c, crypt, id, s.generation, {
              type: t.command,
            } as CommandPayload);
        }
        await audit(c, res.locals.session.userId, "server." + input.action, id);
      });
      res.json({ ok: true });
    },
  );
  router.post("/servers/:id/enrollment", async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      secret = token();
    const mode = await transaction(db, async (c, tx) => {
      const [s] = await tx
        .select({
          credentialHash: schema.servers.credentialHash,
          state: schema.servers.state,
          mode: schema.servers.mode,
        })
        .from(schema.servers)
        .where(eq(schema.servers.id, id))
        .for("update");
      if (
        !s ||
        s.credentialHash ||
        ["revoked", "decommissioned"].includes(s.state)
      )
        throw conflict("Only pending servers can receive enrollment tokens");
      if (
        (
          await c.query(
            `SELECT 1 FROM scheduler_state WHERE key=$1 AND value->>'state' IN ('submitted','awaiting-heartbeat')
         AND (value->>'deadline')::timestamptz>now()`,
            [managedEnrollmentKey + id],
          )
        ).rowCount
      )
        throw conflict(
          "Managed enrollment is in progress. Wait for the attempt to finish or expire.",
        );
      const tokens = schema.serverEnrollmentTokens;
      await tx.delete(tokens).where(eq(tokens.serverId, id));
      await tx.insert(tokens).values({
        tokenHash: hash(secret),
        serverId: id,
        expiresAt: sql`now() + interval '15 minutes'`,
      });
      await audit(
        c,
        res.locals.session.userId,
        "server.enrollment.renewed",
        id,
      );
      return s.mode;
    });
    res.json({
      enrollmentToken: secret,
      expiresInSeconds: 900,
      command: enrollmentCommand(mode),
    });
  });
  router.get("/enrollment/tokens", async (_req, res) => {
    const t = schema.serverEnrollmentTokens;
    // Token hashes are never returned.
    const items = await db.orm
      .select({
        server_id: t.serverId,
        name: schema.servers.name,
        expires_at: t.expiresAt,
        used_at: t.usedAt,
        usable: sql<boolean>`${t.expiresAt} > now() AND ${t.usedAt} IS NULL`,
      })
      .from(t)
      .innerJoin(schema.servers, eq(schema.servers.id, t.serverId))
      .orderBy(desc(t.expiresAt))
      .limit(100);
    res.json({ items });
  });
  router.delete("/enrollment/tokens/:serverId", async (req, res) => {
    const id = z.uuid().parse(req.params.serverId);
    await transaction(db, async (c, tx) => {
      const tokens = schema.serverEnrollmentTokens;
      await tx
        .update(tokens)
        .set({ usedAt: sql`now()` })
        .where(and(eq(tokens.serverId, id), isNull(tokens.usedAt)));
      await audit(
        c,
        res.locals.session.userId,
        "server.enrollment.revoked",
        id,
      );
    });
    res.sendStatus(204);
  });
  router.get("/servers/:id/upgrade-releases", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const t = schema.servers;
    const [worker] = await db.orm
      .select({ capabilities: t.capabilities, agentState: t.agentState })
      .from(t)
      .where(eq(t.id, id));
    if (!worker) throw notFound("Unknown server");
    const architecture = worker.capabilities.architecture;
    const installed = workerUpgradeState.safeParse(worker.agentState).data
      ?.installedRelease;
    res.json({
      enabled: !!env.WORKER_RELEASE_PUBLIC_KEY_FILE,
      items:
        env.WORKER_RELEASE_PUBLIC_KEY_FILE &&
        (architecture === "amd64" || architecture === "arm64")
          ? await workerReleaseCatalog(db, architecture, installed?.sequence)
          : [],
    });
  });
  router.post("/servers/:id/upgrade", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id),
      input = z
        .union([
          z.strictObject({ release: releaseEnvelope }),
          z.strictObject({ releaseId: z.uuid() }),
        ])
        .parse(req.body);
    const commandId = await transaction(db, async (c, tx) => {
      // Catalog resolution takes the rollout lock before the server row, as the scheduler does.
      const fromCatalog = "releaseId" in input;
      const release = fromCatalog
        ? await resolveCatalogUpgrade(
            c,
            env.WORKER_RELEASE_PUBLIC_KEY_FILE,
            id,
            input.releaseId,
          )
        : input.release;
      const [s] = await tx
        .select({
          state: schema.servers.state,
          generation: schema.servers.generation,
          capabilities: schema.servers.capabilities,
          agentState: schema.servers.agentState,
        })
        .from(schema.servers)
        .where(eq(schema.servers.id, id))
        .for("update");
      if (!s) throw notFound("Unknown server");
      if (!["paused", "maintenance", "standby", "draining"].includes(s.state))
        throw conflict(
          "Pause, drain or place the server in maintenance before upgrading",
        );
      const reservations = await tx
        .select({ jobId: schema.jobReservations.jobId })
        .from(schema.jobReservations)
        .where(eq(schema.jobReservations.serverId, id))
        .limit(1);
      if (reservations.length)
        throw conflict("Wait for confirmed runner cleanup before upgrading");
      if (s.capabilities.architecture !== release.document.architecture)
        throw conflict("Release architecture does not match the server");
      if (fromCatalog) {
        const state = workerUpgradeState.safeParse(s.agentState).data;
        if (
          !state?.upgradeReady ||
          (state.scheduling !== "paused" && state.scheduling !== "draining")
        )
          throw conflict(
            "Wait for the worker to report upgrade readiness and paused or draining scheduling",
          );
        if (
          release.document.sequence <= (state.installedRelease?.sequence ?? 0)
        )
          throw conflict(
            "Choose a release newer than the worker's installed sequence",
          );
      }
      const liveUpgrade = await c.query(
        `SELECT 1 FROM agent_commands WHERE server_id=$1 AND generation=$2
         AND type='PREPARE_UPGRADE' AND expires_at>now()
         AND state IN ('pending','delivered','completed') LIMIT 1`,
        [id, s.generation],
      );
      if (liveUpgrade.rowCount)
        throw conflict("This worker already has a live upgrade command");
      // The worker verifies the signature against its root-owned trust key before staging.
      const command = await enqueue(c, crypt, id, s.generation, {
        type: "PREPARE_UPGRADE",
        release,
      });
      await audit(c, res.locals.session.userId, "agent.upgrade.requested", id, {
        version: release.document.version,
        release: release.document.id,
      });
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
          res.locals.session.userId,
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
      res.locals.session.userId,
    );
    res.json({ ok: true });
  });
  router.post("/switches/:id/retry", async (req, res) => {
    await needScheduler().retrySwitch(
      z.uuid().parse(req.params.id),
      res.locals.session.userId,
    );
    res.json({ ok: true });
  });
  router.post("/switches/:id/rollback", async (req, res) => {
    res.json(
      await needScheduler().rollbackSwitch(
        z.uuid().parse(req.params.id),
        res.locals.session.userId,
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
    const [op] = await db.orm
      .select({ name: schema.servers.name })
      .from(schema.serverSwitchOperations)
      .innerJoin(
        schema.servers,
        eq(schema.servers.id, schema.serverSwitchOperations.sourceId),
      )
      .where(eq(schema.serverSwitchOperations.id, id));
    if (!op || op.name !== input.confirm)
      throw conflict(
        "Type the exact source server name to confirm the forced cutover",
      );
    res.json(
      await needScheduler().forceSwitch(
        id,
        res.locals.session.userId,
        input.evidence,
      ),
    );
  });
  return router;
}
