import { jobTiming, timingPercentiles } from "../job-timing.js";
import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import { connectionState } from "@self-hosted-ci/shared";
import { readSettings, workerHealth } from "../scheduler.js";
import { schedulerProposalPrefix } from "../scheduler-policy.js";
import { permissionGaps } from "../actions.js";
import type { Environment } from "../config.js";

const range = z
  .object({
    hours: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 90)
      .optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
  })
  .transform((v, ctx) => {
    const to = v.to ? new Date(v.to) : new Date();
    const from = v.from
      ? new Date(v.from)
      : new Date(to.getTime() - (v.hours ?? 24 * 7) * 3600000);
    if (from >= to || to.getTime() - from.getTime() > 90 * 86400000) {
      ctx.addIssue({
        code: "custom",
        message: "Range must be positive and at most 90 days",
      });
      return z.NEVER;
    }
    return { from, to };
  });
// Execution and queue durations derive from GitHub timestamps; rows without them are excluded, not zeroed.
const durations = `WITH j AS (
  SELECT j.*,r.name AS repo_name,(j.metadata->>'started_at')::timestamptz AS started,(j.metadata->>'completed_at')::timestamptz AS completed,coalesce(j.metadata->>'queued_at',wr.metadata->>'created_at')::timestamptz AS queued
  FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
  WHERE j.updated_at BETWEEN $1 AND $2)`;
export function insights(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/overview", async (_req, res) => {
    const [
      repos,
      servers,
      jobs,
      runners,
      github,
      permissions,
      runs,
      events,
      audits,
      series,
      metrics,
      blocked,
      reviews,
    ] = await Promise.all([
      db.pool.query(
        "SELECT count(*)::int AS total,count(*) FILTER (WHERE eligible)::int AS eligible,count(*) FILTER (WHERE (policy->>'trusted')::boolean)::int AS trusted,count(*) FILTER (WHERE (policy->>'trusted')::boolean AND (policy->>'enabled')::boolean)::int AS enabled,count(*) FILTER (WHERE eligible AND NOT (policy->>'trusted')::boolean)::int AS needs_review FROM repositories",
      ),
      db.pool.query(
        "SELECT id,name,state,heartbeat_at,credential_expires_at,capabilities,configuration FROM servers WHERE state NOT IN ('decommissioned')",
      ),
      db.pool.query(
        "SELECT count(*) FILTER (WHERE status='queued')::int AS queued,count(*) FILTER (WHERE status='in_progress')::int AS running,count(*) FILTER (WHERE conclusion='failure' AND updated_at>now()-interval '24 hours')::int AS failed_24h,count(*) FILTER (WHERE conclusion='success' AND updated_at>now()-interval '24 hours')::int AS succeeded_24h FROM jobs",
      ),
      db.pool.query(
        "SELECT count(*) FILTER (WHERE state NOT IN ('destroyed','failed'))::int AS active,count(*) FILTER (WHERE state='failed' AND updated_at>now()-interval '24 hours')::int AS failed_24h FROM runner_instances",
      ),
      db.pool.query(
        "SELECT value,updated_at FROM github_sync_state WHERE key='health'",
      ),
      db.pool.query(
        "SELECT value FROM github_sync_state WHERE key='permissions'",
      ),
      db.pool.query(
        "SELECT w.id,w.status,w.conclusion,w.branch,w.event,w.metadata->>'name' AS name,w.metadata->>'html_url' AS url,w.updated_at,r.name AS repository FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id ORDER BY w.updated_at DESC LIMIT 10",
      ),
      db.pool.query(
        "SELECT id,type,detail,created_at FROM operational_events WHERE type NOT LIKE 'auth.%' ORDER BY id DESC LIMIT 10",
      ),
      db.pool.query(
        "SELECT id,actor,action,target,created_at FROM audit_logs WHERE actor NOT IN ('scheduler','agent','backup-worker') ORDER BY id DESC LIMIT 10",
      ),
      db.pool.query(
        "SELECT date_trunc('hour',updated_at) AS time,count(*) FILTER (WHERE conclusion='success')::int AS success,count(*) FILTER (WHERE conclusion='failure')::int AS failure,count(*) FILTER (WHERE conclusion NOT IN ('success','failure'))::int AS other FROM jobs WHERE status='completed' AND updated_at>now()-interval '24 hours' GROUP BY 1 ORDER BY 1",
      ),
      db.pool.query(
        "SELECT date_trunc('hour',created_at) AS time,avg((data->>'cpuPercent')::real) AS cpu,avg((data->>'memoryPercent')::real) AS memory FROM server_metrics WHERE created_at>now()-interval '24 hours' GROUP BY 1 ORDER BY 1",
      ),
      db.pool.query(
        `SELECT j.id::text,j.repo_id::text,r.name AS repository,j.metadata->>'name' AS name,d.reason
         FROM job_scheduling_decisions d JOIN jobs j ON j.id=d.job_id JOIN repositories r ON r.id=j.repo_id
         WHERE d.unschedulable AND j.status='queued' ORDER BY j.updated_at,j.id LIMIT 5`,
      ),
      db.pool.query(
        `SELECT value->>'id' AS id,value->>'reason' AS reason FROM system_settings
         WHERE key LIKE $1 AND value->>'status'='pending'
         ORDER BY value->>'createdAt' DESC,key LIMIT 5`,
        [schedulerProposalPrefix + "%"],
      ),
    ]);
    const settings = readSettings(
      (
        await db.pool.query(
          "SELECT value FROM system_settings WHERE key='scheduler'",
        )
      ).rows[0]?.value,
    );
    const list = servers.rows.map((s) => ({
      id: s.id,
      name: s.name,
      state: s.state,
      connection: connectionState(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
      architecture: s.capabilities?.architecture ?? null,
      verified: !!s.capabilities?.verified,
      maximum: s.configuration?.maximum ?? 0,
    }));
    const online = list.filter((s) => s.connection === "online");
    const unhealthyWorkers = servers.rows
      .filter(
        (s) =>
          ["active", "standby"].includes(s.state) && s.credential_expires_at,
      )
      .flatMap((s) => {
        const { issues } = workerHealth(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS);
        return issues.length ? [{ id: s.id, name: s.name, issues }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const reserved = Number(
      (await db.pool.query("SELECT count(*) FROM job_reservations")).rows[0]
        .count,
    );
    res.json({
      repositories: repos.rows[0],
      servers: {
        total: list.filter((s) => s.state !== "revoked").length,
        online: online.length,
        active: list.find((s) => s.id === settings.activeServerId) ?? null,
        standby: list.filter((s) => s.state === "standby").length,
        list,
      },
      attention: {
        blockedJobs: blocked.rows,
        workers: unhealthyWorkers.slice(0, 5),
        policyReviews: reviews.rows,
      },
      jobs: jobs.rows[0],
      runners: runners.rows[0],
      capacity: {
        available: Math.max(
          0,
          Math.min(
            settings.maximum,
            online.reduce((n, s) => n + Number(s.maximum), 0),
          ) - reserved,
        ),
        reserved,
        globalMaximum: settings.maximum,
      },
      scheduler: settings,
      github: github.rows[0] ?? null,
      githubPermissionGaps: permissionGaps(permissions.rows[0]?.value),
      runtimeHealth: online.length
        ? online.every((s) => s.verified)
          ? "healthy"
          : "degraded"
        : null,
      recentRuns: runs.rows,
      recentEvents: events.rows,
      recentAdministration: audits.rows,
      charts: { jobs: series.rows, utilization: metrics.rows },
    });
  });
  router.get("/jobs/:id/timing", async (req, res) => {
    const id = z
      .string()
      .regex(/^[0-9]{1,18}$/)
      .parse(req.params.id);
    const data = await jobTiming(db, id);
    if (!data) {
      res.sendStatus(404);
      return;
    }
    res.json(data);
  });
  router.get("/analytics", async (req, res) => {
    const parsed = range.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid analytics range" });
      return;
    }
    const { from, to } = parsed.data,
      args = [from, to];
    const bucket =
      to.getTime() - from.getTime() > 3 * 86400000 ? "day" : "hour";
    const [
      summary,
      series,
      repos,
      servers,
      profiles,
      provisioning,
      utilization,
      startup,
      latency,
      github,
    ] = await Promise.all([
      db.pool.query(
        `${durations} SELECT count(*)::int AS total,count(*) FILTER (WHERE conclusion='success')::int AS success,count(*) FILTER (WHERE conclusion='failure')::int AS failure,count(*) FILTER (WHERE conclusion='cancelled')::int AS cancelled,avg(extract(epoch FROM completed-started)) FILTER (WHERE completed>started) AS avg_seconds,percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed-started)) FILTER (WHERE completed>started) AS median_seconds,avg(extract(epoch FROM started-queued)) FILTER (WHERE started>=queued) AS avg_queue_seconds,percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM started-queued)) FILTER (WHERE started>=queued) AS median_queue_seconds FROM j WHERE status='completed'`,
        args,
      ),
      db.pool.query(
        `${durations} SELECT date_trunc('${bucket}',updated_at) AS time,count(*) FILTER (WHERE conclusion='success')::int AS success,count(*) FILTER (WHERE conclusion='failure')::int AS failure,count(*) FILTER (WHERE conclusion='cancelled')::int AS cancelled,avg(extract(epoch FROM completed-started)) FILTER (WHERE completed>started) AS avg_seconds,avg(extract(epoch FROM started-queued)) FILTER (WHERE started>=queued) AS queue_seconds FROM j WHERE status='completed' GROUP BY 1 ORDER BY 1`,
        args,
      ),
      db.pool.query(
        `${durations} SELECT repo_name AS name,count(*)::int AS jobs,count(*) FILTER (WHERE conclusion='success')::int AS success,coalesce(sum(extract(epoch FROM completed-started)) FILTER (WHERE completed>started),0)::bigint AS seconds FROM j GROUP BY 1 ORDER BY jobs DESC LIMIT 25`,
        args,
      ),
      // Self-hosted minutes count only jobs whose assigned runner was provisioned by this platform.
      db.pool.query(
        `${durations} SELECT s.name,count(*)::int AS jobs,coalesce(sum(extract(epoch FROM j.completed-j.started)) FILTER (WHERE j.completed>j.started),0)::bigint AS seconds,(s.capabilities->>'architecture') AS architecture FROM j JOIN runner_instances ri ON ri.actual_job_id=j.id JOIN servers s ON s.id=ri.server_id GROUP BY s.id ORDER BY jobs DESC`,
        args,
      ),
      db.pool.query(
        `${durations} SELECT p.name,p.architecture,count(*)::int AS jobs FROM j JOIN runner_instances ri ON ri.actual_job_id=j.id JOIN runner_profiles p ON p.id=ri.profile_id GROUP BY p.name,p.architecture ORDER BY jobs DESC`,
        args,
      ),
      db.pool.query(
        "SELECT count(*) FILTER (WHERE state='failed')::int AS failed,count(*) FILTER (WHERE failure_reason ILIKE '%cleanup%' OR state IN ('orphaned','cleanup_pending'))::int AS cleanup_issues,count(*)::int AS total FROM runner_instances WHERE created_at BETWEEN $1 AND $2",
        args,
      ),
      db.pool.query(
        `SELECT time,server,avg(cpu) AS cpu,avg(memory) AS memory FROM (
          SELECT date_trunc('${bucket}',m.created_at) AS time,s.name AS server,(m.data->>'cpuPercent')::real AS cpu,(m.data->>'memoryPercent')::real AS memory FROM server_metrics m JOIN servers s ON s.id=m.server_id WHERE m.created_at BETWEEN $1 AND $2
          UNION ALL SELECT date_trunc('${bucket}',h.hour),s.name,h.cpu,h.memory FROM server_metrics_hourly h JOIN servers s ON s.id=h.server_id WHERE h.hour BETWEEN $1 AND $2
        ) x GROUP BY 1,2 ORDER BY 1`,
        args,
      ),
      db.pool.query(
        "SELECT avg(extract(epoch FROM o.created_at-r.created_at)) AS startup_seconds,avg(extract(epoch FROM d.created_at-c.created_at)) FILTER (WHERE c.created_at IS NOT NULL) AS cleanup_seconds FROM runner_instances ri JOIN LATERAL (SELECT created_at FROM runner_lifecycle_events WHERE runner_name=ri.name AND state='reserved' ORDER BY id LIMIT 1) r ON true LEFT JOIN LATERAL (SELECT created_at FROM runner_lifecycle_events WHERE runner_name=ri.name AND state='online' ORDER BY id LIMIT 1) o ON true LEFT JOIN LATERAL (SELECT created_at FROM runner_lifecycle_events WHERE runner_name=ri.name AND state='terminating' ORDER BY id LIMIT 1) c ON true LEFT JOIN LATERAL (SELECT created_at FROM runner_lifecycle_events WHERE runner_name=ri.name AND state='destroyed' ORDER BY id LIMIT 1) d ON true WHERE ri.created_at BETWEEN $1 AND $2",
        args,
      ),
      timingPercentiles(db, from, to),
      db.pool.query(
        "SELECT value FROM scheduler_state WHERE key='github-failures'",
      ),
    ]);
    const s = summary.rows[0];
    const minutes =
      servers.rows.reduce((n, r) => n + Number(r.seconds), 0) / 60;
    res.json({
      range: { from, to, bucket },
      summary: {
        ...s,
        successRate: s.total ? s.success / s.total : null,
        selfHostedMinutes: Math.round(minutes),
        ...startup.rows[0],
        ...provisioning.rows[0],
        githubApiFailures: github.rows[0]?.value?.count ?? 0,
      },
      latency,
      series: series.rows,
      repositories: repos.rows,
      servers: servers.rows,
      profiles: profiles.rows,
      architectures: Object.entries(
        servers.rows.reduce<Record<string, number>>(
          (a, r) => ({
            ...a,
            [r.architecture ?? "unknown"]:
              (a[r.architecture ?? "unknown"] ?? 0) + r.jobs,
          }),
          {},
        ),
      ).map(([architecture, jobs]) => ({ architecture, jobs })),
      utilization: utilization.rows,
      savings: {
        estimate: null,
        note: "No cost savings are estimated. Compare self-hosted minutes with your own GitHub billing plan and VPS costs.",
      },
    });
  });
  router.get("/analytics/repository-policy", async (req, res) => {
    const { from, to } = range.parse(req.query);
    const input = z
      .object({
        visibility: z
          .enum(["private", "public", "internal", "unknown"])
          .optional(),
        repositoryId: z.coerce.number().int().positive().optional(),
        workflowId: z.coerce.number().int().positive().optional(),
        workerId: z.uuid().optional(),
        runner: z.enum(["self-hosted", "github-hosted", "unknown"]).optional(),
        eligibility: z.enum(["eligible", "excluded"]).optional(),
      })
      .parse(req.query);
    const visibility = `coalesce(r.metadata->>'visibility', CASE
      WHEN r.metadata->>'private'='false' THEN 'public'
      WHEN r.metadata->>'private'='true' OR r.eligible THEN 'private' ELSE 'unknown' END)`;
    const eligible =
      "coalesce((r.metadata->>'policyEligible')::boolean,r.eligible)";
    const filter = `($3::bigint IS NULL OR r.id=$3) AND ($4::text IS NULL OR
      (CASE WHEN ${eligible} THEN 'eligible' ELSE 'excluded' END)=$4)`;
    const args = [
      input.visibility ?? null,
      input.repositoryId ?? null,
      input.eligibility ?? null,
    ];
    const [repositories, jobs, blocked] = await Promise.all([
      db.pool.query(
        `SELECT ${visibility} AS visibility,count(*)::int AS repositories,
            count(*) FILTER(WHERE ${eligible})::int AS eligible,
            count(*) FILTER(WHERE CASE WHEN ${visibility}='public'
              THEN r.policy ? 'publicTrust' ELSE r.policy->>'trusted'='true' END)::int AS trusted,
            count(*) FILTER(WHERE g.value ? 'error' OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(coalesce(g.value->'workflows','[]'::jsonb)) w
              WHERE w->>'status' IN ('sync-failed','inspection-failed')
            ))::int AS routing_failures
          FROM repositories r LEFT JOIN github_sync_state g ON g.key='runner-routing:'||r.id
          WHERE ($1::text IS NULL OR ${visibility}=$1)
            AND ($2::bigint IS NULL OR r.id=$2)
            AND ($3::text IS NULL OR (CASE WHEN ${eligible} THEN 'eligible' ELSE 'excluded' END)=$3)
          GROUP BY 1 ORDER BY 1`,
        args,
      ),
      db.pool.query(
        `WITH recorded AS (
          SELECT j.*,coalesce(j.metadata->>'execution_visibility',${visibility}) AS visibility,
            CASE WHEN x.server_id IS NOT NULL THEN 'self-hosted'
              WHEN j.metadata->>'github_hosted'='true' THEN 'github-hosted' ELSE 'unknown' END AS runner,
            x.cpu,x.memory_mb,
            extract(epoch FROM (j.metadata->>'completed_at')::timestamptz-(j.metadata->>'started_at')::timestamptz) AS seconds,
            extract(epoch FROM (j.metadata->>'started_at')::timestamptz-coalesce(
              j.metadata->>'queued_at',wr.metadata->>'created_at')::timestamptz) AS queue_seconds
          FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
          LEFT JOIN LATERAL (SELECT server_id,cpu,memory_mb FROM runner_instances
            WHERE actual_job_id=j.id ORDER BY created_at DESC LIMIT 1) x ON true
          WHERE j.updated_at BETWEEN $1 AND $2 AND j.status='completed' AND ${filter}
            AND ($6::bigint IS NULL OR wr.workflow_id=$6) AND ($7::uuid IS NULL OR x.server_id=$7)
        ) SELECT visibility,runner,count(*)::int AS jobs,
            count(*) FILTER(WHERE conclusion='success')::int AS success,
            avg(queue_seconds) FILTER(WHERE queue_seconds>=0) AS avg_queue_seconds,
            coalesce(sum(cpu*seconds) FILTER(WHERE seconds>0),0) AS reserved_cpu_seconds,
            coalesce(sum(memory_mb*seconds) FILTER(WHERE seconds>0),0) AS reserved_memory_mb_seconds
          FROM recorded WHERE ($5::text IS NULL OR visibility=$5) AND ($8::text IS NULL OR runner=$8)
          GROUP BY 1,2 ORDER BY 1,2`,
        [
          from,
          to,
          input.repositoryId ?? null,
          input.eligibility ?? null,
          input.visibility ?? null,
          input.workflowId ?? null,
          input.workerId ?? null,
          input.runner ?? null,
        ],
      ),
      db.pool.query(
        `SELECT ${visibility} AS visibility,d.reason,count(*)::int AS jobs
          FROM job_scheduling_decisions d JOIN jobs j ON j.id=d.job_id
          JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id
          WHERE d.updated_at BETWEEN $1 AND $2 AND d.unschedulable AND j.status='queued' AND ${filter}
            AND ($5::text IS NULL OR ${visibility}=$5) AND ($6::bigint IS NULL OR wr.workflow_id=$6)
            AND ($7::uuid IS NULL OR d.server_id=$7) AND ($8::text IS NULL OR $8='self-hosted')
          GROUP BY 1,2 ORDER BY jobs DESC LIMIT 50`,
        [
          from,
          to,
          input.repositoryId ?? null,
          input.eligibility ?? null,
          input.visibility ?? null,
          input.workflowId ?? null,
          input.workerId ?? null,
          input.runner ?? null,
        ],
      ),
    ]);
    res.json({
      repositories: repositories.rows,
      jobs: jobs.rows,
      blocked: blocked.rows,
    });
  });
  router.get("/security", async (_req, res) => {
    const [
      servers,
      permissions,
      installation,
      repos,
      unsafe,
      tokens,
      failures,
      health,
    ] = await Promise.all([
      db.pool.query(
        "SELECT id,name,state,heartbeat_at,capabilities,credential_expires_at,rotation_requested,agent_state FROM servers WHERE state!='decommissioned' ORDER BY name",
      ),
      db.pool.query(
        "SELECT value,updated_at FROM github_sync_state WHERE key='permissions'",
      ),
      db.pool.query(
        "SELECT value,updated_at FROM github_sync_state WHERE key='installation'",
      ),
      db.pool.query(
        "SELECT count(*) FILTER (WHERE eligible AND (policy->>'trusted')::boolean)::int AS trusted,count(*) FILTER (WHERE eligible AND NOT (policy->>'trusted')::boolean)::int AS untrusted,count(*) FILTER (WHERE NOT eligible)::int AS ineligible FROM repositories",
      ),
      db.pool.query(
        "SELECT r.name,w.event,count(*)::int AS runs FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id WHERE w.event IN ('pull_request_target','workflow_run','issue_comment','pull_request') AND (r.policy->>'trusted')::boolean AND w.updated_at>now()-interval '30 days' GROUP BY 1,2 ORDER BY runs DESC LIMIT 50",
      ),
      db.pool.query(
        "SELECT count(*) FILTER (WHERE used_at IS NULL AND expires_at>now())::int AS usable FROM server_enrollment_tokens",
      ),
      db.pool.query(
        "SELECT id,actor,action,target,created_at FROM audit_logs WHERE action LIKE '%failed%' OR action LIKE 'security.%' ORDER BY id DESC LIMIT 25",
      ),
      db.pool.query(
        "SELECT value,updated_at FROM github_sync_state WHERE key='health'",
      ),
    ]);
    const credentialConfigured = {
      githubApp: !!process.env.GITHUB_APP_ID,
      commandEncryption: true,
      policySigning: !!process.env.POLICY_SIGNING_PRIVATE_KEY_PATH,
      backupEncryption: !!process.env.BACKUP_ENCRYPTION_KEY,
      webhookSecret: !!process.env.GITHUB_WEBHOOK_SECRET,
      notificationSigning: !!process.env.NOTIFICATION_WEBHOOK_SECRET,
    };
    res.json({
      credentialIsolation:
        "GitHub App key stays in the control plane; agent and enrollment credentials are stored only as hashes; command payloads are encrypted at rest",
      github: {
        healthy: !!health.rows[0]?.value?.ok,
        lastSync: health.rows[0]?.updated_at ?? null,
        installation: installation.rows[0]?.value ?? null,
        permissions: permissions.rows[0]?.value ?? null,
        missing: permissionGaps(permissions.rows[0]?.value),
      },
      credentialConfigured,
      repositories: repos.rows[0],
      unsafeEvents: unsafe.rows,
      enrollmentTokens: tokens.rows[0],
      servers: servers.rows.map((s) => ({
        id: s.id,
        name: s.name,
        state: s.state,
        connection: connectionState(s, env.AGENT_OFFLINE_THRESHOLD_SECONDS),
        runtimeVerified: !!s.capabilities?.verified,
        lastHeartbeat: s.heartbeat_at,
        credentialExpiresAt: s.credential_expires_at,
        credentialExpiresSoon:
          !!s.credential_expires_at &&
          new Date(s.credential_expires_at).getTime() - Date.now() <
            14 * 86400000,
        rotationRequested: s.rotation_requested,
        imagesVerified: (s.capabilities?.images ?? []).filter(
          (i: { verified: boolean }) => i.verified,
        ).length,
        imagesTotal: (s.capabilities?.images ?? []).length,
      })),
      recentFailures: failures.rows,
      limitations: [
        "Live network isolation and native host acceptance must be verified on each worker before production use",
        "Shared-host rootless containers are not a virtual machine boundary",
        "A compromised worker host can falsify its own telemetry; there is no remote hardware attestation",
      ],
      documentation: [
        "docs/security.md",
        "docs/authentication.md",
        "docs/agent-protocol.md",
        "docs/server-switching.md",
      ],
    });
  });
  return router;
}
