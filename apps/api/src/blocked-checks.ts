import type { DB } from "@self-hosted-ci/database";
import type { Environment } from "./config.js";
import type { GitHubSync } from "./github.js";
import { privateAdmission } from "./repository-policy.js";

const checkName = "Self-Hosted CI queue";
const statePrefix = "blocked-check:";
type Check = {
  key: string;
  job_id: string;
  repo_id: string;
  repo: string;
  sha: string;
  reason: string | null;
  check_id: string | null;
};

export function publicBlockReason(reason: string) {
  if (reason.startsWith("No approved runner profile"))
    return "No approved runner profile matches this job.";
  if (reason.startsWith("Queued longer"))
    return "The job exceeded the scheduler's queue age limit.";
  if (/^(Repository |CI is disabled|Branch |Event )/.test(reason))
    return "Repository policy requires attention before this job can run.";
  return "The self-hosted scheduler could not place this job.";
}

export async function syncBlockedChecks(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
) {
  const appId = Number(process.env.GITHUB_APP_ID);
  if (
    !sync ||
    !env.BLOCKED_CHECKS_REPOS ||
    !env.APP_URL ||
    !Number.isSafeInteger(appId) ||
    appId <= 0 ||
    Date.now() < sync.github.blockedUntil
  )
    return;

  const c = await db.pool.connect();
  let locked = false;
  try {
    locked = (await c.query("SELECT pg_try_advisory_lock(3458090) AS locked"))
      .rows[0].locked;
    if (!locked) return;
    const rows = (
      await c.query<Check>(
        `WITH pending AS (
        SELECT j.id::text AS job_id,r.id::text AS repo_id,r.name AS repo,
          wr.metadata->>'head_sha' AS sha,
          CASE WHEN j.status='queued' AND j.attempt=wr.attempt AND d.unschedulable
            THEN d.reason END AS reason,
          $2||j.id||':'||j.attempt||':'||(wr.metadata->>'head_sha') AS key
        FROM jobs j JOIN repositories r ON r.id=j.repo_id
        JOIN workflow_runs wr ON wr.id=j.run_id
        LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id
        WHERE r.id=ANY($1::bigint[]) AND ${privateAdmission} AND wr.head_repo_id=r.id
          AND wr.event IN ('push','workflow_dispatch')
          AND wr.metadata->>'head_sha' ~ '^[a-fA-F0-9]{40}$'
          AND j.labels ? 'self-hosted' AND j.labels ? $3
          AND (j.updated_at>=now()-interval '30 days' OR j.status='queued')
      )
      SELECT p.*,s.value->>'checkId' AS check_id
      FROM pending p LEFT JOIN scheduler_state s ON s.key=p.key
      LEFT JOIN scheduler_state retry ON retry.key='retry:'||p.key
      WHERE p.reason IS DISTINCT FROM s.value->>'reason'
        AND (retry.updated_at IS NULL OR retry.updated_at < now()-interval '10 minutes')
      ORDER BY (s.key IS NOT NULL) DESC,p.job_id LIMIT 8`,
        [
          env.BLOCKED_CHECKS_REPOS.split(","),
          statePrefix,
          sync.github.c.instance?.name ?? "personal-ci",
        ],
      )
    ).rows;
    const api = sync.github.api.rest;
    for (const row of rows) {
      if (Date.now() < sync.github.blockedUntil) break;
      const context = { owner: sync.github.c.github.owner, repo: row.repo };
      try {
        const { data: identity } = await api.repos.get(context);
        if (!identity.private || String(identity.id) !== row.repo_id) continue;
        if (
          !(
            await c.query(
              `SELECT 1 FROM repositories r WHERE r.id=$1 AND r.name=$2 AND ${privateAdmission}`,
              [row.repo_id, row.repo],
            )
          ).rowCount
        )
          continue;
        const details_url = new URL("/jobs/" + row.job_id, env.APP_URL).href;
        const output = row.reason
          ? { title: "Job blocked", summary: publicBlockReason(row.reason) }
          : {
              title: "Job is no longer blocked",
              summary: "The dashboard shows the current job status.",
            };
        const checked = {
          ...context,
          name: checkName,
          details_url,
          output,
          status: "completed" as const,
          conclusion: "neutral" as const,
        };
        let id = row.check_id ? Number(row.check_id) : undefined;
        if (!id) {
          const existing = await api.checks.listForRef({
            ...context,
            ref: row.sha,
            check_name: checkName,
            app_id: appId,
            filter: "all",
            per_page: 100,
          });
          id = existing.data.check_runs.find(
            (check) => check.external_id === row.key && check.app?.id === appId,
          )?.id;
        }
        if (id) await api.checks.update({ ...checked, check_run_id: id });
        else {
          id = (
            await api.checks.create({
              ...checked,
              head_sha: row.sha,
              external_id: row.key,
            })
          ).data.id;
        }
        await c.query(
          `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
          [row.key, { checkId: id, reason: row.reason }],
        );
      } catch {
        await c.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'{}') ON CONFLICT(key) DO UPDATE SET updated_at=now()",
          ["retry:" + row.key],
        );
      }
    }
    await c.query(`DELETE FROM scheduler_state WHERE (key LIKE 'blocked-check:%' AND value->>'reason' IS NULL
      OR key LIKE 'retry:blocked-check:%') AND updated_at < now()-interval '30 days'`);
  } finally {
    try {
      if (locked) await c.query("SELECT pg_advisory_unlock(3458090)");
      c.release();
    } catch {
      c.release(true);
    }
  }
}
