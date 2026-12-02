import { jobLogPreviewRoutes } from "./job-log-preview.js";
import { ciHealthRoutes } from "./ci-health.js";
import { savedRunRoutes } from "./saved-runs.js";
import { runComparisonRoutes } from "./run-comparison.js";
import { readinessRoutes } from "./ci-readiness.js";
import { ownerAlertRoutes } from "./owner-alerts.js";
import { queuePreview, previewRoutes } from "./previews.js";
import { autoscaleRoutes } from "./autoscaling.js";
import { shardRoutes } from "./test-shards.js";
import { releaseVerificationRoutes } from "./release-verification.js";
import { incidentRoutes } from "./incidents.js";
import { recordNetworkRecoveryEvidence } from "./network-recovery-evidence.js";
import { regressionRoutes } from "./regressions.js";
import {
  preflightRoutes,
  queueWorkflowPreflight,
} from "./workflow-preflight.js";
import { observationIngress, observationViews } from "./ci-observations.js";
import { configuredBuildCache, type BuildCache } from "./build-cache.js";
import { cacheAdministration, cacheTransfers } from "./build-cache-routes.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  maxWorkerArtifactBytes,
  releaseEnvelope,
} from "@self-hosted-ci/engine/security/releases";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, eq, gt, isNull, notInArray, sql } from "drizzle-orm";
import {
  migrationStatus,
  schema,
  systemSettings,
  transaction,
  type DB,
} from "@self-hosted-ci/database";
import {
  heartbeatSchema,
  hostResourcesSchema,
  profileSchema,
  connectionState,
} from "@self-hosted-ci/shared";
import { databaseRateLimit, verifyWebhook } from "./auth.js";
import { cipher, hash, token } from "./crypto.js";
import { envSchema } from "./config.js";
import { readSettings, workerHealth, type Scheduler } from "./scheduler.js";
import type { GitHubSync } from "./github.js";
import { QueueSignals, notifyQueue } from "./queue-signals.js";
import { invalidateGitHubRepositoryFacts } from "./github-repository-events.js";
import { recordJobHint } from "./github-hints.js";
import { audit, claimCommands, enqueue } from "./queue.js";
import { operations } from "./operations.js";
import { actions } from "./actions.js";
import { inspectWorkflowFile } from "./inventory.js";
import { HttpError, conflict } from "./errors.js";
import { publicAuth, sessionRoutes, recentAuth } from "./routes/auth.js";
import { servers } from "./routes/servers.js";
import { cloudWorkerKey, cloudWorkerRoutes } from "./cloud-workers.js";
import { scheduling } from "./routes/scheduling.js";
import { workerInsights } from "./worker-insights.js";
import { planningRoutes } from "./planning.js";
import { serviceTargetRoutes } from "./service-targets.js";
import { schedulerPolicyRoutes } from "./scheduler-policy.js";
import { provenanceRoutes } from "./provenance.js";
import { driftReview } from "./drift-review.js";
import { operatorAccess, operatorAdministration } from "./operator-access.js";
import {
  effectiveRepositoryPolicy,
  readRepositorySettings,
} from "./repository-policy.js";
import { repositoryPolicyRoutes } from "./routes/repository-policy.js";
import { repositories } from "./routes/repositories.js";
import { insights } from "./routes/insights.js";
import {
  approveWorkerRollout,
  requestWorkerRollback,
  setWorkerRollout,
  workerReleaseCatalog,
  workerRolloutStatus,
} from "./worker-rollout.js";
import { openapi } from "./openapi.js";
import { sanitizeLog } from "./failure-evidence.js";
import { performanceRoutes } from "./performance-routes.js";
import { failureRoutes } from "./failure-routes.js";
import { hostTransitions } from "./host-events.js";
import "./types.js";

const runnerTiming = z.strictObject({
  receivedAt: z.number().int().positive(),
  createStartedAt: z.number().int().positive(),
  createdAt: z.number().int().positive(),
  startedAt: z.number().int().positive(),
});
function provisioningTiming(detail: string) {
  try {
    const { receivedAt, createStartedAt, createdAt, startedAt } =
      runnerTiming.parse(JSON.parse(detail));
    const now = Date.now();
    if (
      receivedAt <= createStartedAt &&
      createStartedAt <= createdAt &&
      createdAt <= startedAt &&
      receivedAt >= now - 3600000 &&
      startedAt <= now + 60000
    )
      return [
        ["command_received", new Date(receivedAt)],
        ["container_creating", new Date(createStartedAt)],
        ["container_created", new Date(createdAt)],
        ["container_started", new Date(startedAt)],
      ] as const;
  } catch {
    /* Older agents omit timings. */
  }
  return [];
}

interface ListQuery {
  from: string;
  columns: string;
  order: string;
  search: string;
  filter?: string;
}
/** Paginated administrator listings. Identifiers are fixed; user input is always parameterized. */
const lists: Record<string, ListQuery> = {
  repositories: {
    from: "repositories t",
    columns:
      "t.*,(SELECT count(*)::int FROM jobs WHERE repo_id=t.id AND status='queued') AS queued,(SELECT count(*)::int FROM jobs WHERE repo_id=t.id AND status='in_progress') AS running,(SELECT conclusion FROM workflow_runs WHERE repo_id=t.id ORDER BY updated_at DESC LIMIT 1) AS latest_conclusion",
    order: "t.name",
    search: "t.name",
    filter:
      "CASE WHEN NOT t.eligible THEN 'ineligible' WHEN (t.policy->>'trusted')::boolean THEN CASE WHEN (t.policy->>'enabled')::boolean THEN 'enabled' ELSE 'trusted' END ELSE 'needs-review' END",
  },
  workflows: {
    from: "workflows t JOIN repositories r ON r.id=t.repo_id",
    columns: "t.*,r.name AS repository",
    order: "r.name,t.name",
    search: "t.name || ' ' || r.name",
    filter: "t.state",
  },
  runs: {
    from: "workflow_runs t JOIN repositories r ON r.id=t.repo_id",
    columns: "t.*,r.name AS repository,t.metadata->>'name' AS name",
    order: "t.updated_at DESC",
    search:
      "coalesce(t.metadata->>'name','') || ' ' || r.name || ' ' || coalesce(t.branch,'')",
    filter: "t.status",
  },
  jobs: {
    from: "jobs t JOIN repositories r ON r.id=t.repo_id LEFT JOIN job_scheduling_decisions d ON d.job_id=t.id LEFT JOIN runner_instances ri ON ri.actual_job_id=t.id LEFT JOIN servers s ON s.id=ri.server_id",
    columns:
      "t.*,r.name AS repository,t.metadata->>'name' AS name,d.reason AS waiting_reason,d.unschedulable,ri.name AS runner_name,s.name AS server_name",
    order: "t.updated_at DESC",
    search: "coalesce(t.metadata->>'name','') || ' ' || r.name",
    filter: "t.status",
  },
  servers: {
    from: "servers t",
    columns:
      "t.id,t.name,t.mode,t.state,t.provider,t.priority,t.generation,t.heartbeat_at,t.capabilities,t.configuration,t.credential_expires_at,t.agent_state,t.created_at,(SELECT count(*)::int FROM job_reservations WHERE server_id=t.id) AS reserved",
    order: "t.priority,t.created_at",
    search: "t.name",
    filter: "t.state",
  },
  runners: {
    from: "runner_instances t JOIN servers s ON s.id=t.server_id JOIN repositories r ON r.id=t.repo_id JOIN runner_profiles p ON p.id=t.profile_id",
    columns:
      "t.name,t.state,t.server_id,s.name AS server_name,t.repo_id,r.name AS repository,t.job_id,t.actual_job_id,p.name AS profile,p.architecture,t.cpu,t.memory_mb,t.disk_gb,t.failure_reason,t.created_at,t.started_at,t.completed_at,t.updated_at",
    order: "t.created_at DESC",
    search: "t.name || ' ' || r.name",
    filter:
      "CASE WHEN t.state IN ('registration_pending','command_pending','provisioning','starting') THEN 'provisioning' ELSE t.state END",
  },
  profiles: {
    from: "runner_profiles t",
    columns: "t.*",
    order: "t.name,t.architecture",
    search: "t.name",
    filter: "t.architecture",
  },
  images: {
    from: "runner_profiles t",
    columns:
      "t.id,t.name,t.architecture,t.image,t.approved,(SELECT count(*)::int FROM servers s WHERE s.state NOT IN ('revoked','decommissioned') AND s.capabilities->'images' @> jsonb_build_array(jsonb_build_object('image',t.image,'verified',true))) AS verified_servers",
    order: "t.name",
    search: "t.name || ' ' || t.image",
    filter: "t.architecture",
  },
  audit: {
    from: "audit_logs t",
    columns: "t.*",
    order: "t.id DESC",
    search: "t.action || ' ' || coalesce(t.target,'') || ' ' || t.actor",
    filter: "split_part(t.action,'.',1)",
  },
  logs: {
    from: "agent_events t JOIN servers s ON s.id=t.server_id",
    columns: "t.*,s.name AS server_name",
    order: "t.created_at DESC",
    search: "t.detail || ' ' || t.type",
    filter: "t.type",
  },
  activity: {
    from: "operational_events t",
    columns: "t.*",
    order: "t.id DESC",
    search: "t.type",
    filter: "split_part(t.type,'.',1)",
  },
  metrics: {
    from: "server_metrics t",
    columns: "t.*",
    order: "t.id DESC",
    search: "t.server_id::text",
    filter: "t.server_id::text",
  },
  switches: {
    from: "server_switch_operations t LEFT JOIN servers s ON s.id=t.source_id JOIN servers g ON g.id=t.target_id",
    columns: "t.*,s.name AS source_name,g.name AS target_name",
    order: "t.created_at DESC",
    search: "coalesce(s.name,'') || ' ' || g.name",
    filter: "t.state",
  },
  backups: {
    from: "backup_records t",
    columns: "t.*",
    order: "t.created_at DESC",
    search: "t.location",
    filter: "t.state",
  },
  operations: {
    from: "github_operations t",
    columns:
      "t.id,t.kind,t.target,t.state,t.error,t.actor,t.created_at,t.updated_at",
    order: "t.created_at DESC",
    search: "t.kind || ' ' || t.target",
    filter: "t.state",
  },
};
export function createApp(
  db: DB,
  input: z.input<typeof envSchema>,
  scheduler?: Scheduler,
  sync?: GitHubSync,
  signals?: QueueSignals,
  cache?: BuildCache,
): express.Express {
  const env = envSchema.parse(input);
  const app = express(),
    crypt = cipher(env.COMMAND_ENCRYPTION_KEY);
  const origins = env.WEB_ORIGINS.split(",").map(
    (x) => new URL(x.trim()).origin,
  );
  const secure = env.NODE_ENV === "production";
  const cookie = {
    name: secure ? "__Host-ci_session" : "ci_session",
    secure,
    sameSite: env.COOKIE_SAME_SITE,
  };
  app.disable("x-powered-by");
  app.set("trust proxy", env.NODE_ENV === "production" ? 1 : false);
  app.use(helmet());
  app.use((req, res, next) => {
    res.locals.correlationId = randomUUID();
    res.setHeader("X-Request-Id", res.locals.correlationId);
    const origin = req.get("origin");
    // The OAuth callback is a top-level navigation from GitHub, not a credentialed API call.
    if (
      origin &&
      !origins.includes(origin) &&
      !req.path.startsWith("/api/v1/auth/github/")
    ) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }
    if (origin && origins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.vary("Origin");
    }
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, X-CSRF-Token, Authorization",
    );
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    );
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    // Bound every request; SSE streams opt out explicitly.
    if (req.path !== "/api/v1/events") res.setTimeout(60000);
    next();
  });
  app.post(
    "/api/v1/github/webhook",
    express.raw({ type: "application/json", limit: "512kb" }),
    async (req, res) => {
      const secret = process.env.GITHUB_WEBHOOK_SECRET;
      if (!secret) {
        res.sendStatus(503);
        return;
      }
      if (
        !Buffer.isBuffer(req.body) ||
        !verifyWebhook(req.body, req.get("x-hub-signature-256") ?? "", secret)
      ) {
        res.sendStatus(401);
        return;
      }
      const id = z.uuid().parse(req.get("x-github-delivery")),
        event = z.string().max(100).parse(req.get("x-github-event"));
      await transaction(db, async (c, tx) => {
        // Deliveries are deduplicated by GitHub's delivery ID.
        const inserted = await tx
          .insert(schema.githubWebhookDeliveries)
          .values({ id, event })
          .onConflictDoNothing()
          .returning({ id: schema.githubWebhookDeliveries.id });
        if (!inserted.length) return;
        if (
          event === "workflow_job" &&
          env.EVENT_DRIVEN_QUEUE &&
          sync?.github.c?.github
        ) {
          await recordJobHint(c, req.body, id, sync.github.c.github);
        } else if (event === "pull_request" && sync?.github.c?.github) {
          await queuePreview(
            c,
            req.body,
            env,
            sync.github.c.github.installation_id,
          );
          await queueWorkflowPreflight(
            c,
            req.body,
            env,
            sync.github.c.github.installation_id,
          );
        } else if (
          ["installation", "installation_repositories", "repository"].includes(
            event,
          )
        ) {
          if (sync)
            await invalidateGitHubRepositoryFacts(
              c,
              event,
              req.body,
              sync.github.c.github.installation_id,
              id,
            );
        }
      });
      res.sendStatus(202);
    },
  );
  const buildCache = cache ?? configuredBuildCache(db, env);
  if (buildCache) app.use(cacheTransfers(buildCache));
  app.use(express.json({ limit: "512kb" }));
  app.use(observationIngress(db, env));
  app.use(cookieParser());
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/health/live", (_req, res) => res.json({ ok: true }));
  app.get("/health/ready", async (_req, res) => {
    try {
      // Read-only: the API never migrates. Pending or unknown migrations mean the
      // deployment ran before `db:migrate` (or against a newer schema).
      const status = await migrationStatus(db);
      if (!status.current) {
        res.status(503).json({ ok: false, reason: "schema" });
        return;
      }
      res.json({ ok: true, schema: status.latest });
    } catch {
      res.status(503).json({ ok: false, reason: "database" });
    }
  });
  app.get("/api/v1/openapi.json", (_req, res) => res.json(openapi()));
  app.use("/api/v1/auth", publicAuth(db, env, origins, cookie));
  const enrollmentLimit = databaseRateLimit(db, "enrollment", 30);
  app.post("/api/v1/agent/enroll", enrollmentLimit, async (req, res) => {
    const body = z
        .strictObject({ token: z.string().min(40).max(100) })
        .parse(req.body),
      credential = token();
    const server = await transaction(db, async (c, tx) => {
      const tokenHash = hash(body.token);
      // Issuing, redeeming and retiring tokens all lock the worker first.
      const {
        rows: [pending],
      } = await c.query<{ id: string; generation: number }>(
        `SELECT s.id,s.generation FROM servers s
         JOIN server_enrollment_tokens t ON t.server_id=s.id
         WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>clock_timestamp()
         AND s.credential_hash IS NULL AND s.state NOT IN ('revoked','decommissioned')
         FOR UPDATE OF s`,
        [tokenHash],
      );
      if (!pending) return null;

      const tokens = schema.serverEnrollmentTokens;
      const [redeemed] = await tx
        .update(tokens)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(tokens.tokenHash, tokenHash),
            eq(tokens.serverId, pending.id),
            isNull(tokens.usedAt),
            gt(tokens.expiresAt, sql`clock_timestamp()`),
            sql`NOT EXISTS (
              SELECT 1 FROM scheduler_state WHERE key=${cloudWorkerKey} || ${tokens.serverId}::text
              AND value->>'state' IN ('requested','submitted','booting')
            )`,
          ),
        )
        .returning({ serverId: tokens.serverId });
      if (!redeemed) return null;

      await tx
        .update(schema.servers)
        .set({
          credentialHash: hash(credential),
          credentialExpiresAt: sql`now() + interval '90 days'`,
          state: "standby",
        })
        .where(eq(schema.servers.id, pending.id));
      await tx
        .update(tokens)
        .set({ usedAt: sql`now()` })
        .where(and(eq(tokens.serverId, pending.id), isNull(tokens.usedAt)));
      await audit(c, "agent", "agent.enrolled", pending.id, {
        generation: pending.generation,
      });
      return pending;
    });
    if (!server) {
      await transaction(db, (c) =>
        audit(c, "anonymous", "agent.enrollment.failed"),
      );
      res.status(401).json({ error: "Invalid or expired enrollment" });
      return;
    }
    res.json({
      version: 1,
      serverId: server.id,
      generation: server.generation,
      credential,
    });
  });
  const agent = express.Router();
  agent.use(async (req, res, next) => {
    const auth = req.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || auth.length > 200) {
      res.sendStatus(401);
      return;
    }
    const s = (
      await db.pool.query(
        "SELECT * FROM servers WHERE (credential_hash=$1 OR id IN (SELECT server_id FROM server_credentials WHERE token_hash=$1 AND expires_at>now())) AND credential_expires_at>now() AND state NOT IN ('revoked','decommissioned')",
        [hash(auth.slice(7))],
      )
    ).rows[0];
    if (!s) {
      res.sendStatus(401);
      return;
    }
    res.locals.server = s;
    next();
  });
  agent.post("/heartbeat", async (req, res) => {
    const data = heartbeatSchema.parse(req.body),
      s = res.locals.server;
    const ack = await transaction(db, async (c) => {
      const previous = (
        await c.query(
          `SELECT capabilities,heartbeat_at,agent_state FROM servers
           WHERE id=$1 AND generation=$2 AND state NOT IN ('revoked','decommissioned') FOR UPDATE`,
          [s.id, s.generation],
        )
      ).rows[0];
      if (!previous) throw new HttpError(401, "Worker authorization changed");
      const now = Date.now();
      const existing = hostResourcesSchema.safeParse(
        previous?.agent_state?.hostResources,
      );
      const accepted =
        data.hostResources &&
        data.hostResources.sampledAt >= now - 120_000 &&
        data.hostResources.sampledAt <= now + 10_000 &&
        (!data.hostResources.bootTime ||
          data.hostResources.bootTime <= data.hostResources.sampledAt) &&
        (!existing.success ||
          data.hostResources.sampledAt > existing.data.sampledAt)
          ? data.hostResources
          : undefined;
      const hostResources =
        accepted ?? (existing.success ? existing.data : undefined);
      const recordedHealth = previous?.agent_state?.hostHealth;
      const transition =
        accepted && hostTransitions(accepted, existing.data, recordedHealth);
      await c.query(
        "UPDATE servers SET heartbeat_at=now(),capabilities=$2,agent_state=$3 WHERE id=$1",
        [
          s.id,
          JSON.stringify(data.capabilities),
          data.agent ||
          hostResources ||
          data.runtimeStorage ||
          data.workerProfiles
            ? JSON.stringify({
                ...data.agent,
                reportedRunnerCount: data.runners.length,
                hostResources,
                workerProfiles: data.workerProfiles,
                runtimeStorage: data.runtimeStorage && {
                  ...data.runtimeStorage,
                  observedAt: now,
                },
                hostHealth: transition ? transition.state : recordedHealth,
              })
            : null,
        ],
      );
      if (transition) {
        for (const event of transition.events)
          await audit(c, `worker:${s.id}`, event, s.id);
      }
      await recordNetworkRecoveryEvidence(
        c,
        s.id,
        s.generation,
        previous.capabilities,
        data.capabilities,
        now,
      );
      // Telemetry is sampled once per minute per server to bound PostgreSQL growth.
      await c.query(
        "INSERT INTO server_metrics(server_id,data) SELECT $1,$2 WHERE NOT EXISTS(SELECT 1 FROM server_metrics WHERE server_id=$1 AND created_at>now()-interval '55 seconds')",
        [
          s.id,
          JSON.stringify({
            ...data.capabilities,
            hostResources:
              hostResources && hostResources.sampledAt >= now - 90_000
                ? hostResources
                : undefined,
          }),
        ],
      );
      for (const sample of data.runnerResources ?? []) {
        await c.query(
          `UPDATE runner_instances SET resource_usage=jsonb_build_object(
            'samples',coalesce((resource_usage->>'samples')::int,0)+1,
            'cpuSum',coalesce((resource_usage->>'cpuSum')::real,0)+$3::real,
            'peakCpuPercent',greatest(coalesce((resource_usage->>'peakCpuPercent')::real,0),$3::real),
            'peakMemoryMb',greatest(coalesce((resource_usage->>'peakMemoryMb')::real,0),$4::real),
            'sampledAt',now()) || jsonb_build_object('io',coalesce(resource_usage->'io','{}'::jsonb)||coalesce($5::jsonb,'{}'::jsonb))
          WHERE name=$1 AND server_id=$2 AND state IN ('online','busy')
          AND coalesce((resource_usage->>'sampledAt')::timestamptz,'-infinity')<=now()-interval '55 seconds'`,
          [
            sample.name,
            s.id,
            sample.cpuPercent,
            sample.memoryMb,
            sample.io ? JSON.stringify(sample.io) : null,
          ],
        );
      }
      const acknowledged: string[] = [];
      for (const e of data.events) {
        if (
          e.commandId &&
          !(
            await c.query(
              "SELECT 1 FROM agent_commands WHERE id=$1 AND server_id=$2",
              [e.commandId, s.id],
            )
          ).rowCount
        )
          throw new HttpError(403, "Foreign command event");
        if (
          e.name &&
          !(
            await c.query(
              "SELECT 1 FROM runner_instances WHERE name=$1 AND server_id=$2",
              [e.name, s.id],
            )
          ).rowCount
        )
          throw new HttpError(403, "Foreign runner event");
        const inserted = await c.query(
          "INSERT INTO agent_events(id,server_id,type,detail,runner_name,command_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id",
          [
            e.id,
            s.id,
            e.type,
            sanitizeLog(e.detail),
            e.name ?? null,
            e.commandId ?? null,
          ],
        );
        acknowledged.push(e.id);
        if (!inserted.rowCount) continue;
        if (e.commandId && e.type.startsWith("command.")) {
          const state = e.type === "command.completed" ? "completed" : "failed";
          await c.query(
            "UPDATE server_configuration_versions SET state=$2 WHERE command_id=$1",
            [e.commandId, state],
          );
          const cmd = (
            await c.query(
              "UPDATE agent_commands SET state=$3,payload=CASE WHEN type='PREPARE_UPGRADE' AND $3='completed' THEN payload ELSE '' END WHERE id=$1 AND server_id=$2 RETURNING type,runner_name",
              [e.commandId, s.id, state],
            )
          ).rows[0];
          if (
            cmd?.type === "PROVISION_RUNNER" &&
            state === "failed" &&
            cmd.runner_name
          )
            await c.query(
              "UPDATE runner_instances SET failure_reason=coalesce(failure_reason,$2) WHERE name=$1",
              [
                cmd.runner_name,
                sanitizeLog(e.detail) || "Worker rejected provisioning",
              ],
            );
        }
        if (e.type === "runner.logs" && e.name) {
          await c.query(
            "SELECT name FROM runner_instances WHERE name=$1 FOR UPDATE",
            [e.name],
          );
          await c.query(
            "INSERT INTO runner_log_chunks(server_id,runner_name,sequence,text) SELECT $1,$2,coalesce(max(sequence),0)+1,$3 FROM runner_log_chunks WHERE runner_name=$2",
            [s.id, e.name, sanitizeLog(e.detail)],
          );
        }
        if (e.name && ["runner.started", "runner.destroyed"].includes(e.type)) {
          const state =
            e.type === "runner.started" ? "online" : "cleanup_pending";
          const changed = await c.query(
            "UPDATE runner_instances SET state=$3,started_at=CASE WHEN $3='online' THEN coalesce(started_at,now()) ELSE started_at END,updated_at=now() WHERE name=$1 AND server_id=$2 AND state NOT IN ('destroyed','failed','cleanup_pending') AND ($3!='online' OR state NOT IN ('terminating','orphaned'))",
            [e.name, s.id, state],
          );
          if (changed.rowCount) {
            await c.query(
              "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES($1,$2)",
              [e.name, state],
            );
            if (e.type === "runner.started") {
              for (const [stage, at] of provisioningTiming(e.detail))
                await c.query(
                  "INSERT INTO runner_lifecycle_events(runner_name,state,created_at) VALUES($1,$2,$3)",
                  [e.name, stage, at],
                );
            }
          }
        }
      }
      const nowReady =
        data.capabilities.verified &&
        !data.capabilities.pressure &&
        data.agent?.scheduling !== "paused" &&
        data.agent?.scheduling !== "draining";
      if (
        env.EVENT_DRIVEN_QUEUE &&
        (data.events.some((event) => event.type === "runner.destroyed") ||
          (nowReady &&
            previous &&
            (previous.capabilities?.pressure ||
              previous.agent_state?.scheduling === "paused" ||
              previous.agent_state?.scheduling === "draining" ||
              workerHealth(
                { ...previous, credential_expires_at: s.credential_expires_at },
                env.AGENT_OFFLINE_THRESHOLD_SECONDS,
              ).issues.length)))
      ) {
        await notifyQueue(c, "scheduler");
      }
      return acknowledged;
    });
    res.json({
      acknowledged: ack,
      generation: s.generation,
      rotate: !!s.rotation_requested,
      runtimeRecoverySupported: true,
      runnerResourceSupport: true,
      runnerIOResourceSupport: true,
      hostResourceIntervalSeconds: env.AGENT_HOST_RESOURCE_INTERVAL_SECONDS,
      runtimeStorageSupported: true,
      workerProfilesSupported: true,
      workerUpgradeSupported: true,
      workerRollbackSupported: true,
      commandWaitSeconds:
        env.EVENT_DRIVEN_QUEUE && signals?.connected
          ? env.AGENT_COMMAND_WAIT_SECONDS
          : 0,
    });
  });
  agent.get("/upgrades/:releaseId/restore", async (req, res) => {
    const id = z.uuid().parse(req.params.releaseId);
    const revoked = await db.pool.query(
      "SELECT 1 FROM scheduler_state WHERE key=$1",
      ["worker-release-revoked:" + id],
    );
    res.sendStatus(revoked.rowCount ? 403 : 204);
  });
  agent.get("/upgrades/:commandId/:releaseId/:action", async (req, res) => {
    const { commandId, releaseId, action } = z
      .strictObject({
        commandId: z.uuid(),
        releaseId: z.uuid(),
        action: z.enum([
          "authorize",
          "authorize-rollback",
          "artifact",
          "running",
        ]),
      })
      .parse(req.params);
    const s = res.locals.server;
    const result = await db.pool.query(
      `SELECT c.payload,s.capabilities,s.agent_state,s.heartbeat_at,s.credential_expires_at,s.state FROM agent_commands c JOIN servers s ON s.id=c.server_id
       WHERE c.id=$1 AND s.id=$2 AND c.type='PREPARE_UPGRADE'
         AND c.generation=s.generation AND c.expires_at>now()
         AND s.state IN ('standby','paused','maintenance','draining')
         AND s.agent_state->>'scheduling' IN ('paused','draining')
         AND c.state IN ('delivered','completed') AND c.payload!=''
         AND NOT EXISTS (SELECT 1 FROM job_reservations WHERE server_id=s.id)
         AND NOT EXISTS (SELECT 1 FROM scheduler_state WHERE key='worker-release-revoked:' || $3)`,
      [commandId, s.id, releaseId],
    );
    if (!result.rows.length) {
      res.sendStatus(403);
      return;
    }
    const {
      release: { document },
      rollbackFrom,
    } = z
      .object({ release: releaseEnvelope, rollbackFrom: z.uuid().optional() })
      .parse(crypt.open(result.rows[0].payload));
    if (
      document.id !== releaseId ||
      !document.build ||
      !document.artifactBytes
    ) {
      res.sendStatus(403);
      return;
    }
    if (action === "running") {
      const worker = result.rows[0];
      const installed = worker.agent_state?.installedRelease;
      if (
        installed?.id !== releaseId ||
        installed.commit !== document.build.commit ||
        workerHealth(worker, env.AGENT_OFFLINE_THRESHOLD_SECONDS).issues.length
      ) {
        res.sendStatus(409);
        return;
      }
      res.sendStatus(204);
      return;
    }
    if (action === "authorize-rollback") {
      const installed = result.rows[0].agent_state?.installedRelease;
      res.sendStatus(
        rollbackFrom &&
          installed?.id === rollbackFrom &&
          installed.pending !== true &&
          installed.sequence > document.sequence
          ? 204
          : 403,
      );
      return;
    }
    if (action === "authorize") {
      if (rollbackFrom) {
        res.sendStatus(403);
        return;
      }
      res.sendStatus(204);
      return;
    }
    if (
      !env.WORKER_ARTIFACT_DIRECTORY ||
      document.artifactSource !== "control-plane"
    ) {
      res.sendStatus(404);
      return;
    }
    const file = await open(
      join(env.WORKER_ARTIFACT_DIRECTORY, document.sha256 + ".tar.gz"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => undefined);
    if (!file) {
      res.sendStatus(404);
      return;
    }
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.size !== document.artifactBytes ||
        stat.size > maxWorkerArtifactBytes
      ) {
        res.sendStatus(404);
        return;
      }
      res.type("application/gzip").setHeader("Content-Length", stat.size);
      await pipeline(file.createReadStream({ autoClose: false }), res);
    } finally {
      await file.close();
    }
  });
  agent.get("/commands", async (req, res) => {
    const s = res.locals.server;
    const wait = z.coerce
      .number()
      .int()
      .min(0)
      .max(10)
      .default(0)
      .parse(req.query.wait);
    const claim = () =>
      transaction(db, async (c) => {
        const settings = readSettings(
          (
            await c.query(
              "SELECT value FROM system_settings WHERE key='scheduler' FOR SHARE",
            )
          ).rows[0]?.value,
        );
        const worker = (
          await c.query(
            `SELECT id,generation,state,heartbeat_at,credential_expires_at,capabilities,agent_state FROM servers
           WHERE id=$1 AND credential_expires_at>now() AND (credential_hash=$2 OR
             id IN (SELECT server_id FROM server_credentials WHERE token_hash=$2 AND expires_at>now())) FOR UPDATE`,
            [s.id, hash(req.get("authorization")!.slice(7))],
          )
        ).rows[0];
        if (!worker || ["revoked", "decommissioned"].includes(worker.state))
          return [];
        const gate = worker.agent_state?.scheduling;
        const allowProvision =
          !settings.paused &&
          (gate === undefined || gate === "enabled") &&
          workerHealth(worker, env.AGENT_OFFLINE_THRESHOLD_SECONDS).issues
            .length === 0;
        return claimCommands(c, worker, allowProvision);
      });
    const abort = new AbortController();
    const close = () => abort.abort();
    res.once("close", close);
    let rows;
    try {
      let remaining = Math.min(wait, env.AGENT_COMMAND_WAIT_SECONDS) * 1000;
      const deadline = Date.now() + remaining;
      while (true) {
        const waiter =
          remaining && env.EVENT_DRIVEN_QUEUE
            ? signals?.wait(s.id, remaining, abort.signal)
            : undefined;
        try {
          rows = await claim();
          if (rows.length || !waiter || abort.signal.aborted) break;
          await waiter.done;
          remaining = Math.max(0, deadline - Date.now());
        } finally {
          waiter?.cancel();
        }
        if (abort.signal.aborted) return;
      }
    } finally {
      res.off("close", close);
    }
    if (abort.signal.aborted) return;
    res.json(
      rows.map((r) => ({
        version: 1,
        id: r.id,
        serverId: s.id,
        generation: r.generation,
        expiresAt: new Date(r.expires_at).getTime(),
        payload: crypt.open(r.payload),
      })),
    );
  });
  agent.post("/rotate", async (_req, res) => {
    const credential = token();
    await transaction(db, async (c) => {
      const s = (
        await c.query(
          `SELECT credential_hash FROM servers WHERE id=$1 AND generation=$2
           AND credential_hash IS NOT NULL AND state NOT IN ('revoked','decommissioned') FOR UPDATE`,
          [res.locals.server.id, res.locals.server.generation],
        )
      ).rows[0];
      if (!s) throw new HttpError(401, "Worker authorization changed");
      await c.query(
        "INSERT INTO server_credentials VALUES($1,$2,now()+interval '5 minutes') ON CONFLICT(token_hash) DO NOTHING",
        [s.credential_hash, res.locals.server.id],
      );
      await c.query(
        "UPDATE servers SET credential_hash=$2,credential_expires_at=now()+interval '90 days',rotation_requested=false WHERE id=$1",
        [res.locals.server.id, hash(credential)],
      );
      await audit(c, res.locals.server.id, "agent.credential.rotated");
    });
    res.json({ credential });
  });
  app.use("/api/v1/agent", agent);
  app.use(
    "/api/v1/operator",
    operatorAccess(db, env, sync, cookie.secure, origins),
  );
  const admin = express.Router();
  admin.use(async (req, res, next) => {
    const value = req.cookies[cookie.name];
    if (typeof value !== "string") {
      res.sendStatus(401);
      return;
    }
    const [session] = await db.orm
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.tokenHash, hash(value)),
          gt(schema.sessions.expiresAt, sql`now()`),
        ),
      );
    if (!session) {
      res.sendStatus(401);
      return;
    }
    if (
      !["GET", "HEAD"].includes(req.method) &&
      (!origins.includes(req.get("origin") ?? "") ||
        hash(req.get("x-csrf-token") ?? "") !== session.csrfHash)
    ) {
      res.status(403).json({ error: "CSRF check failed" });
      return;
    }
    res.locals.session = session;
    next();
  });
  admin.use(sessionRoutes(db, env, cookie));
  admin.get("/worker-rollout/releases", async (_req, res) =>
    res.json({ items: await workerReleaseCatalog(db) }),
  );
  admin.get("/worker-rollout", async (_req, res) =>
    res.json(await workerRolloutStatus(db)),
  );
  admin.post("/worker-rollout/approve", recentAuth(env), async (req, res) => {
    if (!env.WORKER_RELEASE_PUBLIC_KEY_FILE) {
      res.sendStatus(503);
      return;
    }
    res
      .status(201)
      .json(
        await approveWorkerRollout(
          db,
          env.WORKER_RELEASE_PUBLIC_KEY_FILE,
          req.body,
          res.locals.session.userId,
        ),
      );
  });
  admin.post("/worker-rollout/rollback", recentAuth(env), async (req, res) => {
    if (!env.WORKER_RELEASE_PUBLIC_KEY_FILE) {
      res.sendStatus(503);
      return;
    }
    res
      .status(201)
      .json(
        await requestWorkerRollback(
          db,
          env.WORKER_RELEASE_PUBLIC_KEY_FILE,
          req.body,
          res.locals.session.userId,
        ),
      );
  });
  admin.patch("/worker-rollout", recentAuth(env), async (req, res) => {
    res.json(await setWorkerRollout(db, req.body, res.locals.session.userId));
  });

  for (const [path, query] of Object.entries(lists))
    admin.get("/" + path, async (req, res) => {
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .max(100000)
        .parse(req.query.page ?? 0);
      const size = z.coerce
        .number()
        .int()
        .min(1)
        .max(200)
        .parse(req.query.size ?? 50);
      const search = z
        .string()
        .max(100)
        .parse(req.query.q ?? "");
      const filter = z
        .string()
        .max(60)
        .parse(req.query.filter ?? "");
      const rows = await db.pool.query(
        `SELECT ${query.columns} FROM ${query.from} WHERE (${query.search}) ILIKE $2 AND ($4='' OR (${query.filter ?? "''"})=$4 ${
          path === "repositories"
            ? "OR ($4 LIKE 'visibility:%' AND $4='visibility:'||coalesce(t.metadata->>'visibility', CASE WHEN t.metadata->>'private'='false' THEN 'public' WHEN t.metadata->>'private'='true' OR t.eligible THEN 'private' ELSE 'unknown' END))"
            : ""
        }) ORDER BY ${query.order} LIMIT $3+1 OFFSET $1`,
        [
          page * size,
          "%" + search.replace(/[\\%_]/g, "\\$&") + "%",
          size,
          filter,
        ],
      );
      const items = rows.rows.slice(0, size);
      const repositorySettings =
        path === "repositories"
          ? await readRepositorySettings(db.orm)
          : undefined;
      res.json({
        items:
          path === "servers"
            ? items.map((s) => ({
                ...s,
                connection: connectionState(
                  s,
                  env.AGENT_OFFLINE_THRESHOLD_SECONDS,
                ),
              }))
            : repositorySettings
              ? items.map((row) => ({
                  ...row,
                  effectivePolicy: effectiveRepositoryPolicy(
                    { ...row, id: Number(row.id) },
                    repositorySettings,
                  ),
                }))
              : items,
        hasMore: rows.rows.length > size,
        page,
        size,
      });
    });
  admin.get("/settings", async (_req, res) =>
    res.json(await db.orm.select().from(systemSettings)),
  );
  admin.patch("/settings/retention", async (req, res) => {
    const input = z
      .strictObject({
        auditDays: z.number().int().min(30).max(3650),
        eventDays: z.number().int().min(7).max(365),
        metricDays: z.number().int().min(1).max(90),
        logDays: z.number().int().min(1).max(90),
      })
      .parse(req.body);
    await transaction(db, async (c, tx) => {
      await tx
        .insert(systemSettings)
        .values({ key: "retention", value: input })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: input },
        });
      await audit(
        c,
        res.locals.session.userId,
        "settings.retention",
        undefined,
        input,
      );
    });
    res.json({ ok: true });
  });
  admin.post("/profiles", async (req, res) => {
    const p = profileSchema.extend({ approved: z.boolean() }).parse(req.body);
    await transaction(db, async (c, tx) => {
      const profiles = schema.runnerProfiles;
      // Snapshot the previous definition (row as stored) before replacing it.
      const [previous] = await tx
        .select({
          id: profiles.id,
          config: sql<Record<string, unknown>>`to_jsonb(${profiles})`,
        })
        .from(profiles)
        .where(
          and(
            eq(profiles.name, p.name),
            eq(profiles.architecture, p.architecture),
          ),
        )
        .for("update");
      if (previous)
        await tx.insert(schema.runnerProfileVersions).values({
          id: randomUUID(),
          profileId: previous.id,
          config: previous.config,
        });
      const definition = {
        image: p.image,
        cpu: p.cpu,
        memoryMb: p.memoryMb,
        diskGb: p.diskGb,
        timeoutMinutes: p.timeoutMinutes,
        approved: p.approved,
      };
      await tx
        .insert(profiles)
        .values({
          id: randomUUID(),
          name: p.name,
          architecture: p.architecture,
          ...definition,
        })
        .onConflictDoUpdate({
          target: [profiles.name, profiles.architecture],
          set: definition,
        });
      await audit(
        c,
        res.locals.session.userId,
        p.approved ? "image.approved" : "profile.updated",
        p.name,
        {
          architecture: p.architecture,
          image: p.image,
          approved: p.approved,
        },
      );
    });
    res.json({ ok: true });
  });
  admin.post("/github/sync", async (_req, res) => {
    if (!sync) {
      res.status(503).json({ error: "GitHub App not configured" });
      return;
    }
    await sync.sync(true);
    res.json({ ok: true });
  });
  admin.get("/workflows/:id/compatibility", async (req, res) => {
    if (!sync) {
      res.sendStatus(503);
      return;
    }
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const [w] = await db.orm
      .select({
        path: schema.workflows.path,
        repo_name: schema.repositories.name,
      })
      .from(schema.workflows)
      .innerJoin(
        schema.repositories,
        eq(schema.repositories.id, schema.workflows.repoId),
      )
      .where(eq(schema.workflows.id, id));
    if (!w) {
      res.sendStatus(404);
      return;
    }
    if (!/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(w.path))
      throw conflict("Unsupported workflow path");
    const result = await sync.github.api.rest.repos.getContent({
      owner: sync.github.c.github.owner,
      repo: w.repo_name,
      path: w.path,
    });
    if (
      Array.isArray(result.data) ||
      !("content" in result.data) ||
      result.data.encoding !== "base64"
    )
      throw conflict("Workflow content unavailable");
    res.json(
      inspectWorkflowFile(
        Buffer.from(result.data.content, "base64").toString("utf8"),
        sync.github.c.instance?.name ?? "personal-ci",
      ),
    );
  });
  admin.post("/runners/:name/terminate", recentAuth(env), async (req, res) => {
    const name = z.string().max(120).parse(req.params.name);
    await transaction(db, async (c, tx) => {
      const runners = schema.runnerInstances;
      // Row lock on the runner so concurrent reconciliation cannot race the termination.
      const [r] = await tx
        .select({
          name: runners.name,
          state: runners.state,
          serverId: runners.serverId,
          generation: schema.servers.generation,
        })
        .from(runners)
        .innerJoin(schema.servers, eq(schema.servers.id, runners.serverId))
        .where(eq(runners.name, name))
        .for("update", { of: runners });
      if (!r) throw new HttpError(404, "Unknown runner");
      if (["destroyed", "failed"].includes(r.state))
        throw conflict("Runner is already cleaned up");
      await enqueue(
        c,
        crypt,
        r.serverId,
        r.generation,
        { type: "TERMINATE_MANAGED_RUNNER", name: r.name },
        r.name,
      );
      await tx
        .update(runners)
        .set({ state: "terminating", updatedAt: sql`now()` })
        .where(
          and(
            eq(runners.name, name),
            notInArray(runners.state, ["cleanup_pending", "orphaned"]),
          ),
        );
      await tx
        .insert(schema.runnerLifecycleEvents)
        .values({ runnerName: name, state: "terminating" });
      await audit(c, res.locals.session.userId, "runner.terminate", r.name);
    });
    res.json({ ok: true });
  });
  admin.get("/events", async (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    let cursor = Number(req.get("last-event-id") ?? req.query.since ?? 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = 0;
    // Missed-event recovery is bounded to recent history.
    if (cursor === 0) {
      const [latest] = await db.orm
        .select({
          id: sql<number>`coalesce(max(${schema.operationalEvents.id}), 0)::int8`,
        })
        .from(schema.operationalEvents);
      cursor = Number(latest?.id ?? 0);
    }
    let closed = false,
      busy = false;
    const tick = async () => {
      if (busy || closed) return;
      busy = true;
      try {
        // The stream ends as soon as the session is revoked or expires.
        const valid = await db.orm
          .select({ one: sql`1` })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.tokenHash, res.locals.session.tokenHash),
              gt(schema.sessions.expiresAt, sql`now()`),
            ),
          );
        if (!valid.length) {
          res.end();
          return;
        }
        const events = schema.operationalEvents;
        const rows = await db.orm
          .select({
            id: events.id,
            type: events.type,
            detail: events.detail,
            created_at: events.createdAt,
          })
          .from(events)
          .where(gt(events.id, cursor))
          .orderBy(events.id)
          .limit(100);
        for (const r of rows) {
          if (
            !res.write(
              `id: ${r.id}\nevent: operational\ndata: ${JSON.stringify(r)}\n\n`,
            )
          ) {
            res.end();
            return;
          }
          cursor = Number(r.id);
        }
        res.write(": heartbeat\n\n");
      } catch {
        res.end();
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void tick(), 3000);
    req.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
    await tick();
  });
  admin.use(actions(db, sync));
  admin.use(insights(db, env));
  admin.use(ciHealthRoutes(db));
  admin.use(readinessRoutes(db, env, sync));
  admin.use(serviceTargetRoutes(db));
  admin.use(cacheAdministration(db, buildCache, recentAuth(env)));
  admin.use(failureRoutes(db, sync));
  admin.use(jobLogPreviewRoutes(db, sync));
  admin.use(observationViews(db));
  admin.use(performanceRoutes(db, sync));
  admin.use(scheduling(db, env));
  admin.use(schedulerPolicyRoutes(db, env));
  admin.use(provenanceRoutes(db, sync));
  admin.use(preflightRoutes(db, sync));
  admin.use(regressionRoutes(db, sync));
  admin.use(shardRoutes(db));
  admin.use(runComparisonRoutes(db));
  admin.use(savedRunRoutes(db));
  admin.use(previewRoutes(db, env));
  admin.use(ownerAlertRoutes(db, env));
  admin.use(autoscaleRoutes(db, env));
  admin.use(incidentRoutes(db));
  admin.use(releaseVerificationRoutes(db, env, sync));
  admin.use(workerInsights(db));
  admin.use(
    planningRoutes(db, env, sync?.github.c.instance?.name ?? "personal-ci"),
  );
  admin.use(driftReview(db, env, sync));
  admin.use(operatorAdministration(db, env));
  admin.use(servers(db, env, crypt, scheduler));
  admin.use(cloudWorkerRoutes(db, env));
  admin.use(repositoryPolicyRoutes(db, env, sync));
  admin.use(repositories(db, env, sync));
  admin.use(operations(db, crypt));
  app.use("/api/v1", admin);
  app.use((_req, res) => res.status(404).json({ error: "Endpoint not found" }));
  app.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      void next;
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          correlationId: res.locals.correlationId,
        });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: "Invalid request payload",
          issues: error.issues
            .slice(0, 10)
            .map((i) => ({ path: i.path.join("."), message: i.message })),
          correlationId: res.locals.correlationId,
        });
        return;
      }
      if ((error as { type?: string }).type === "entity.too.large") {
        res.status(413).json({ error: "Payload too large" });
        return;
      }
      // Unique constraint conflicts are safe to report generically.
      if ((error as { code?: string }).code === "23505") {
        res.status(409).json({
          error: "Conflicting operation already exists",
          correlationId: res.locals.correlationId,
        });
        return;
      }
      res.status(500).json({
        error: "Operation failed; inspect server diagnostics",
        correlationId: res.locals.correlationId,
      });
    },
  );
  return app;
}
