import type { DB } from "@self-hosted-ci/database";

const joins = `
LEFT JOIN LATERAL (
  SELECT r.name,r.state FROM runner_instances r
  WHERE r.actual_job_id=j.id OR (r.job_id=j.id AND r.actual_job_id IS NULL)
  ORDER BY (r.actual_job_id IS NOT NULL) DESC,r.created_at DESC LIMIT 1
) runner ON true
LEFT JOIN LATERAL (
  SELECT
    min(created_at) FILTER (WHERE state='reserved') AS reserved,
    min(created_at) FILTER (WHERE state='registered') AS registered,
    min(created_at) FILTER (WHERE state='command_pending') AS issued,
    min(created_at) FILTER (WHERE state='command_received') AS received,
    min(created_at) FILTER (WHERE state='container_creating') AS creating,
    min(created_at) FILTER (WHERE state='container_created') AS created,
    min(created_at) FILTER (WHERE state='container_started') AS online,
    min(created_at) FILTER (WHERE state='cleanup_pending') AS worker_cleaned,
    min(created_at) FILTER (WHERE state='destroyed') AS cleaned
  FROM runner_lifecycle_events WHERE runner_name=runner.name
) timing ON true
`;

export async function jobTiming(db: DB, jobId: string) {
  const row = (
    await db.pool.query(
      `SELECT j.status,j.metadata,runner.state AS runner_state,d.reason,d.updated_at AS decision_at,timing.*
     FROM jobs j ${joins} LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id
     WHERE j.id=$1`,
      [jobId],
    )
  ).rows[0];
  if (!row) return null;
  const m = row.metadata;
  const times = {
    queued: m.queued_at ?? null,
    webhook: m.queued_webhook_at ?? null,
    discovered: m.discovered_at ?? null,
    schedulerDecision: row.reserved ?? row.decision_at ?? null,
    reserved: row.reserved,
    registered: row.registered,
    commandIssued: row.issued,
    commandReceived: row.received,
    containerCreating: row.creating,
    containerCreated: row.created,
    runnerOnline: row.online,
    started: m.started_at ?? null,
    completed: m.completed_at ?? null,
    workerCleanupConfirmed: row.worker_cleaned,
    reservationReleased: row.cleaned,
    cleaned: row.cleaned,
  };
  const seconds = (start: string | Date | null, end: string | Date | null) => {
    if (!start || !end) return null;
    const value = (new Date(end).getTime() - new Date(start).getTime()) / 1000;
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  return {
    stage:
      row.status === "queued"
        ? (row.runner_state ?? "waiting for eligibility or capacity")
        : row.status,
    reason: row.reason ?? null,
    times,
    seconds: {
      webhook: seconds(times.queued, times.webhook),
      discovery: seconds(times.queued, times.discovered),
      scheduler: seconds(times.discovered, times.reserved),
      registration: seconds(times.reserved, times.registered),
      commandDelivery: seconds(times.commandIssued, times.commandReceived),
      containerCreation: seconds(
        times.containerCreating,
        times.containerCreated,
      ),
      provisioning: seconds(times.reserved, times.runnerOnline),
      githubAssignment: seconds(times.runnerOnline, times.started),
      queueToStart: seconds(times.queued, times.started),
      cleanup: seconds(times.completed, times.cleaned),
    },
  };
}

export async function timingPercentiles(db: DB, from: Date, to: Date) {
  return (
    await db.pool.query(
      `WITH timeline AS (
       SELECT (j.metadata->>'queued_at')::timestamptz AS queued,
         (j.metadata->>'queued_webhook_at')::timestamptz AS webhook,
         (j.metadata->>'discovered_at')::timestamptz AS discovered,
         (j.metadata->>'started_at')::timestamptz AS started,
         (j.metadata->>'completed_at')::timestamptz AS completed,timing.*
       FROM jobs j ${joins} WHERE j.updated_at BETWEEN $1 AND $2 AND runner.name IS NOT NULL
     ), durations AS (
       SELECT stage,extract(epoch FROM finish-beginning)::double precision AS seconds
       FROM timeline CROSS JOIN LATERAL (VALUES
         ('webhook',queued,webhook),('discovery',queued,discovered),
         ('scheduler',discovered,reserved),('registration',reserved,registered),
         ('commandDelivery',issued,received),('containerCreation',creating,created),
         ('provisioning',reserved,online),('githubAssignment',online,started),
         ('queueToStart',queued,started),('cleanup',completed,cleaned)
       ) sample(stage,beginning,finish) WHERE finish>=beginning
     )
     SELECT stage,count(*)::int AS samples,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS p50,
       CASE WHEN count(*)>=20 THEN percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds) END AS p95,
       CASE WHEN count(*)>=100 THEN percentile_cont(0.99) WITHIN GROUP (ORDER BY seconds) END AS p99
     FROM durations GROUP BY stage ORDER BY stage`,
      [from, to],
    )
  ).rows;
}
