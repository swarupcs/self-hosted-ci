import express from "express";
import { migrationStatus, type DB } from "@self-hosted-ci/database";
import {
  fits,
  policySchema,
  selectCandidates,
  serverConfigSchema,
} from "@self-hosted-ci/shared";
import { permissionGaps } from "./actions.js";
import { readSettings, workerHealth } from "./scheduler.js";
import { desiredRouting } from "./runner-routing.js";
import { privateAdmission } from "./repository-policy.js";
import type { Environment } from "./config.js";
import type { GitHubSync } from "./github.js";

const triageSql = `
  WITH waiting AS (
    SELECT j.id, r.name AS repository, j.metadata->>'name' AS name, d.unschedulable AS blocked,
      least(now(), coalesce(
        CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz')
          THEN nullif(nullif(j.metadata->>'queued_at','infinity'),'-infinity')::timestamptz END,
        CASE WHEN pg_input_is_valid(j.metadata->>'discovered_at','timestamptz')
          THEN nullif(nullif(j.metadata->>'discovered_at','infinity'),'-infinity')::timestamptz END,
        CASE WHEN pg_input_is_valid(wr.metadata->>'created_at','timestamptz')
          THEN nullif(nullif(wr.metadata->>'created_at','infinity'),'-infinity')::timestamptz END,
        j.updated_at)) AS since,
      CASE
        WHEN d.reason LIKE 'Global scheduling %paused%' THEN 'paused'
        WHEN d.reason IS NULL THEN 'pending'
        WHEN d.reason ~* 'approved runner profile|verified image|approved verified image' THEN 'profile'
        WHEN d.reason ~* '^repository|^CI is disabled|^Branch .* not allowed|^Event .* not allowed|^Routing policy' THEN 'repository'
        WHEN d.reason ~* 'retry|registration' THEN 'registration'
        WHEN d.reason ~* 'capacity|concurrency|resource|fair share|memory|CPU|disk' THEN 'capacity'
        WHEN d.reason ~* 'worker|server|heartbeat' THEN 'worker'
        ELSE 'other'
      END AS cause
    FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id AND wr.repo_id=r.id
    LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id
    WHERE j.status='queued' AND j.attempt=wr.attempt AND wr.head_repo_id=r.id AND ${privateAdmission}
      AND j.labels ? 'self-hosted' AND j.labels ? $1
      AND NOT EXISTS(SELECT 1 FROM job_reservations jr WHERE jr.job_id=j.id)
  ), ranked AS (
    SELECT *, row_number() OVER(PARTITION BY cause ORDER BY since,id) AS position FROM waiting
  )
  SELECT cause,count(*)::int AS count,count(*) FILTER(WHERE blocked)::int AS blocked,min(since) AS oldest,
    jsonb_agg(jsonb_build_object('id',id::text,'repository',repository,'name',name,'since',since)
      ORDER BY since,id) FILTER(WHERE position<=5) AS jobs
  FROM ranked GROUP BY cause ORDER BY min(since),cause`;

export function readinessRoutes(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const router = express.Router();
  router.get("/setup/readiness", async (_req, res) => {
    const [schema, github, settingsRow, fleet, profiles, repos, success] =
      await Promise.all([
        migrationStatus(db).catch(() => null),
        db.pool.query(
          "SELECT key,value FROM github_sync_state WHERE key IN ('health','permissions')",
        ),
        db.pool.query(
          "SELECT value FROM system_settings WHERE key='scheduler'",
        ),
        db.pool.query(
          "SELECT id,name,state,priority,heartbeat_at,credential_expires_at,capabilities,configuration,agent_state FROM servers WHERE state IN ('active','standby')",
        ),
        db.pool.query(
          "SELECT name,architecture,image,cpu,memory_mb,disk_gb FROM runner_profiles WHERE approved",
        ),
        db.pool.query(
          `SELECT r.policy,r.metadata FROM repositories r WHERE ${privateAdmission} AND r.policy @> '{"trusted":true,"enabled":true}' AND coalesce(r.policy->>'paused','false')='false'`,
        ),
        db.pool
          .query(`SELECT EXISTS(SELECT 1 FROM jobs j JOIN repositories r ON r.id=j.repo_id
       JOIN workflow_runs wr ON wr.id=j.run_id AND wr.repo_id=r.id
       JOIN runner_instances ri ON coalesce(ri.actual_job_id,ri.job_id)=j.id AND ri.repo_id=r.id
       WHERE ${privateAdmission} AND wr.head_repo_id=r.id AND j.status='completed' AND j.conclusion='success'
       AND ri.started_at IS NOT NULL) AS passed`),
      ]);
    const state = Object.fromEntries(
      github.rows.map((row) => [row.key, row.value]),
    );
    const gaps = permissionGaps(state.permissions)?.filter((gap) =>
      ["monitor", "inspect", "runners"].includes(gap.operation),
    );
    const settings = readSettings(settingsRow.rows[0]?.value);
    const healthy = fleet.rows.flatMap((row) => {
      const { issues, capabilities } = workerHealth(
        row,
        env.AGENT_OFFLINE_THRESHOLD_SECONDS,
      );
      const config = serverConfigSchema.safeParse(row.configuration).data;
      if (
        issues.length ||
        !capabilities ||
        !config ||
        (row.agent_state?.scheduling &&
          row.agent_state.scheduling !== "enabled")
      )
        return [];
      return [{ row, capabilities, config }];
    });
    const candidates = healthy.map(({ row, capabilities: cap, config }) => ({
      id: row.id,
      name: row.name,
      state: row.state,
      priority: row.priority,
      architecture: cap.architecture,
      healthy: true,
      load: 0,
      profiles: profiles.rows
        .filter(
          (p) =>
            p.architecture === cap.architecture &&
            cap.images.some((i) => i.verified && i.image === p.image) &&
            fits(
              cap,
              config,
              { cpu: 0, memoryMb: 0, diskGb: 0, count: 0 },
              {
                cpu: cap.cpu <= 2 ? Math.min(p.cpu, 1.5) : p.cpu,
                memoryMb: p.memory_mb,
                diskGb: p.disk_gb,
              },
            ),
        )
        .map((p) => p.name),
    }));
    const compatible = candidates.filter(
      (worker) => worker.profiles.length > 0,
    );
    const routeReady = repos.rows.some(({ policy, metadata }) => {
      const repo = policySchema.safeParse(policy).data;
      if (
        !repo ||
        (desiredRouting(repo, true, undefined, metadata) === "github-hosted" &&
          (metadata?.routingOverridesAllowed === false ||
            !Object.values(repo.workflowRouting ?? {}).includes("self-hosted")))
      )
        return false;
      const eligible = compatible.filter(
        (worker) => !repo.profile || worker.profiles.includes(repo.profile),
      );
      return selectCandidates(settings, repo, eligible).servers.length > 0;
    });
    const steps = [
      {
        id: "schema",
        ready: !!schema?.current,
        detail: schema?.current
          ? "Database migrations are current."
          : "Apply the database migrations for this release.",
      },
      { id: "account", ready: true, detail: "An administrator is signed in." },
      {
        id: "github",
        ready: !!sync && state.health?.ok === true && gaps?.length === 0,
        detail: !sync
          ? "Configure the GitHub App on the control plane."
          : gaps?.length
            ? "Accept the GitHub App permissions for Actions, Contents and Administration."
            : state.health?.ok !== true || !gaps
              ? "Wait for a successful GitHub permission and repository sync."
              : "The GitHub App is synchronized and has the core runner permissions.",
      },
      {
        id: "worker",
        ready: healthy.length > 0,
        detail: healthy.length
          ? "An enrolled worker is online with verified isolation."
          : "Enroll a worker and verify its runtime isolation and heartbeat.",
      },
      {
        id: "profile",
        ready: compatible.length > 0,
        detail: compatible.length
          ? "An approved profile fits a worker with a verified image."
          : "Approve a runner profile with a verified image and enough worker capacity.",
      },
      {
        id: "repository",
        ready: repos.rows.length > 0,
        detail: repos.rows.length
          ? "A private repository is trusted and enabled."
          : "Review and enable a private repository.",
      },
      {
        id: "scheduler",
        ready: !settings.paused && routeReady,
        detail: settings.paused
          ? "Resume scheduling when setup is ready."
          : routeReady
            ? "A trusted repository has an eligible worker in the current placement mode."
            : "Review repository placement and the active worker selection.",
      },
      {
        id: "first-job",
        ready: !!success.rows[0]?.passed,
        detail: success.rows[0]?.passed
          ? "A successful job ran on a managed worker."
          : "Push or dispatch a workflow with compatible self-hosted labels.",
      },
    ];
    res.json({ steps, complete: steps.every((step) => step.ready) });
  });
  router.get("/scheduling/triage", async (_req, res) => {
    const { rows } = await db.pool.query(triageSql, [
      sync?.github.c.instance?.name ?? "personal-ci",
    ]);
    res.json({ groups: rows });
  });
  return router;
}
