import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import { privateAdmission } from "./repository-policy.js";
import { sanitizeLog } from "./failure-evidence.js";
import { notFound } from "./errors.js";

type Timeline = {
  job: { id: string; name: string | null; repo: string; attempt: number };
  from: Date;
  to: Date;
  events: { at: Date; source: string; event: string; record: string | null }[];
  capped: boolean;
};

/** Keep workflow-supplied text inert in common Markdown renderers. */
function text(value: string) {
  return sanitizeLog(value)
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      " ",
    )
    .replace(
      /[^\p{L}\p{N} _-]/gu,
      (character) => `&#${character.codePointAt(0)};`,
    );
}
function incidentMarkdown({ job, from, to, events, capped }: Timeline) {
  const heading =
    "# CI incident · " + text(job.repo) + " · " + text(job.name ?? job.id);
  return [
    heading,
    "",
    `Job #${job.id}, attempt ${job.attempt}`,
    "",
    `Window (UTC) · ${from.toISOString()} to ${to.toISOString()}`,
    "",
    "## Timeline",
    "",
    ...(capped ? ["Latest 250 events in the selected window.", ""] : []),
    ...(events.length
      ? events.map(
          (event) =>
            `- ${event.at.toISOString()} · ${text(event.source)} · ${text(event.event)}`,
        )
      : ["No related events were recorded in this window."]),
    "",
  ].join("\n");
}

export function incidentRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/incidents", async (_req, res) => {
    const jobs = (
      await db.pool.query(
        `SELECT j.id::text,r.name AS repo,j.metadata->>'name' AS name,j.conclusion
       FROM jobs j JOIN repositories r ON r.id=j.repo_id
       WHERE ${privateAdmission} AND j.status='completed' AND j.conclusion IN ('failure','timed_out','startup_failure')
       ORDER BY j.updated_at DESC,j.id DESC LIMIT 50`,
      )
    ).rows;
    res.json({ jobs });
  });
  router.get(
    ["/incidents/:id", "/incidents/:id/report.md"],
    async (req, res) => {
      const id = z
        .string()
        .regex(/^[1-9]\d{0,17}$/)
        .parse(req.params.id);
      const job = (
        await db.pool.query<{
          id: string;
          name: string | null;
          repo: string;
          repo_id: string;
          attempt: number;
          anchor: Date;
          finish: Date;
        }>(
          `SELECT j.id::text,j.repo_id::text,j.attempt,j.metadata->>'name' AS name,r.name AS repo,
       CASE WHEN pg_input_is_valid(j.metadata->>'queued_at','timestamptz') AND j.metadata->>'queued_at' NOT IN ('infinity','-infinity')
            THEN (j.metadata->>'queued_at')::timestamptz ELSE j.updated_at END AS anchor,
       CASE WHEN pg_input_is_valid(j.metadata->>'completed_at','timestamptz') AND j.metadata->>'completed_at' NOT IN ('infinity','-infinity')
            THEN (j.metadata->>'completed_at')::timestamptz ELSE j.updated_at END AS finish
       FROM jobs j JOIN repositories r ON r.id=j.repo_id WHERE j.id=$1 AND ${privateAdmission}`,
          [id],
        )
      ).rows[0];
      if (!job) throw notFound("Private job unavailable");
      const hour = 3_600_000;
      const finish = Math.min(Date.now(), Math.max(+job.anchor, +job.finish));
      const to = new Date(Math.min(Date.now(), finish + hour));
      const from = new Date(
        Math.min(+to, Math.max(+job.anchor - hour, +to - 72 * hour)),
      );
      const events = (
        await db.pool.query<Timeline["events"][number]>(
          `WITH related AS (
        SELECT name,server_id FROM runner_instances
        WHERE repo_id=$2 AND (job_id=$1 OR actual_job_id=$1)
          AND created_at<=$5 AND updated_at>=$4
        ORDER BY created_at DESC LIMIT 20
      ), telemetry AS (
        SELECT server_id,created_at,data->>'pressure' AS pressure,
          lag(data->>'pressure') OVER batch AS previous_pressure,
          data#>>'{runtimeStatus,recovery,phase}' AS recovery,
          lag(data#>>'{runtimeStatus,recovery,phase}') OVER batch AS previous_recovery
        FROM server_metrics
        WHERE server_id IN (SELECT server_id FROM related) AND created_at BETWEEN $4 AND $5
        WINDOW batch AS (PARTITION BY server_id ORDER BY created_at,id)
      ), timeline AS (
        SELECT created_at AS at,'job'::text AS source,coalesce(conclusion,status) AS event,job_id::text AS record
          FROM job_status_events WHERE job_id=$1 AND attempt=$3
        UNION ALL
        SELECT created_at,'runner',state,runner_name FROM runner_lifecycle_events WHERE runner_name IN (SELECT name FROM related)
        UNION ALL
        SELECT created_at,'worker',type,server_id::text FROM agent_events
          WHERE type<>'runner.logs' AND server_id IN (SELECT server_id FROM related)
            AND (runner_name IN (SELECT name FROM related)
              OR command_id IN (SELECT id FROM agent_commands WHERE runner_name IN (SELECT name FROM related)))
        UNION ALL
        SELECT created_at,'worker',CASE WHEN pressure='true' THEN 'Host resource pressure detected' ELSE 'Host resource pressure cleared' END,server_id::text
          FROM telemetry WHERE pressure IN ('true','false') AND previous_pressure IS DISTINCT FROM pressure
            AND (previous_pressure IS NOT NULL OR pressure='true')
        UNION ALL
        SELECT created_at,'worker','Runtime recovery: '||recovery,server_id::text
          FROM telemetry WHERE recovery IN ('recovering','recovered','exhausted')
            AND previous_recovery IS DISTINCT FROM recovery
        UNION ALL
        SELECT created_at,'configuration',action,target FROM audit_logs
          WHERE (action LIKE 'repository.%' AND target=$2::text)
             OR ((action LIKE 'server.%' OR action LIKE 'worker.%') AND target IN (SELECT server_id::text FROM related))
             OR (action LIKE 'job.%' AND target=$1::text)
             OR (action LIKE 'runner.%' AND target IN (SELECT name FROM related))
             OR action='scheduling.updated'
      )
      SELECT at,source,event,record FROM timeline WHERE at BETWEEN $4 AND $5
      ORDER BY at DESC,source,event,record LIMIT 250`,
          [id, job.repo_id, job.attempt, from, to],
        )
      ).rows.reverse();
      const timeline: Timeline = {
        job: { id, name: job.name, repo: job.repo, attempt: job.attempt },
        from,
        to,
        events,
        capped: events.length === 250,
      };
      if (req.path.endsWith("/report.md")) {
        res.attachment(`ci-incident-${id}.md`);
        res.set("Cache-Control", "private, no-store");
        res.type("text/markdown").send(incidentMarkdown(timeline));
        return;
      }
      res.json(timeline);
    },
  );
  return router;
}
