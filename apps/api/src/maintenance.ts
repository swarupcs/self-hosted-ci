import { createHmac } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { schema, type DB } from "@self-hosted-ci/database";

const notifications = schema.notifications;

/** Signs a notification body so receivers can verify it came from this control plane. */
export function signNotification(
  body: string,
  secret: string,
  timestamp: number,
) {
  return (
    "sha256=" +
    createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")
  );
}
export function notificationTarget(raw = process.env.NOTIFICATION_WEBHOOK_URL) {
  if (!raw) return null;
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username || u.password)
    throw new Error(
      "Notification webhook must be an HTTPS URL without credentials",
    );
  return u;
}
/**
 * Delivers selected notifications to an operator-configured HTTPS webhook with bounded retries.
 * The destination comes only from protected backend configuration, never from dashboard input.
 */
export async function deliverNotifications(
  db: DB,
  fetcher: typeof fetch = fetch,
) {
  const target = notificationTarget();
  const secret = process.env.NOTIFICATION_WEBHOOK_SECRET;
  if (!target || !secret) return 0;
  // Bounded retries: at most five attempts within one day, served by notification_delivery.
  const rows = await db.orm
    .select({
      id: notifications.id,
      event: notifications.event,
      target: notifications.target,
      detail: notifications.detail,
      created_at: notifications.createdAt,
    })
    .from(notifications)
    .where(
      and(
        isNull(notifications.deliveredAt),
        lt(notifications.deliveryAttempts, 5),
        gt(notifications.createdAt, sql`now() - interval '1 day'`),
      ),
    )
    .orderBy(notifications.id)
    .limit(20);
  let delivered = 0;
  for (const n of rows) {
    const body = JSON.stringify({
        id: String(n.id),
        event: n.event,
        target: n.target,
        detail: n.detail,
        createdAt: n.created_at,
      }),
      timestamp = Math.floor(Date.now() / 1000);
    try {
      const response = await fetcher(target.href, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "X-CI-Timestamp": String(timestamp),
          "X-CI-Signature": signNotification(body, secret, timestamp),
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(String(response.status));
      await db.orm
        .update(notifications)
        .set({
          deliveredAt: sql`now()`,
          deliveryAttempts: sql`${notifications.deliveryAttempts} + 1`,
          deliveryError: null,
        })
        .where(eq(notifications.id, n.id));
      delivered++;
    } catch (e) {
      await db.orm
        .update(notifications)
        .set({
          deliveryAttempts: sql`${notifications.deliveryAttempts} + 1`,
          deliveryError: `Delivery failed (${e instanceof Error ? e.message.slice(0, 40) : "error"})`,
        })
        .where(eq(notifications.id, n.id));
    }
  }
  return delivered;
}
/** Aggregates telemetry into hourly rows, then applies configured retention to bounded tables. */
export async function maintain(db: DB) {
  const retention = {
    auditDays: 365,
    eventDays: 90,
    metricDays: 7,
    logDays: 7,
    ...((
      await db.orm.query.systemSettings.findFirst({
        where: eq(schema.systemSettings.key, "retention"),
      })
    )?.value as Partial<Record<string, number>> | undefined),
  } as Record<"auditDays" | "eventDays" | "metricDays" | "logDays", number>;
  await db.pool.query(
    `INSERT INTO server_metrics_hourly(server_id,hour,cpu,memory,disk,samples)
     SELECT server_id,date_trunc('hour',created_at),avg((data->>'cpuPercent')::real),avg((data->>'memoryPercent')::real),avg((data->>'diskGb')::real),count(*)
     FROM server_metrics WHERE created_at<date_trunc('hour',now()) AND created_at>=date_trunc('hour',now())-interval '2 days' GROUP BY 1,2
     ON CONFLICT(server_id,hour) DO UPDATE SET cpu=excluded.cpu,memory=excluded.memory,disk=excluded.disk,samples=excluded.samples`,
  );
  await db.pool.query(
    "UPDATE job_failures SET log_excerpt=NULL WHERE log_excerpt IS NOT NULL AND log_fetched_at<now()-$1::int*interval '1 day'",
    [retention.logDays],
  );
  await db.pool.query(
    "DELETE FROM failure_analyses WHERE created_at<now()-interval '90 days'",
  );
  await db.pool.query(
    "DELETE FROM job_failures WHERE created_at<now()-interval '365 days'",
  );
  await db.pool.query(
    "DELETE FROM ci_observations WHERE created_at<now()-CASE WHEN kind='log' THEN interval '7 days' ELSE interval '90 days' END",
  );
  await db.pool.query(`DELETE FROM scheduler_state AS stale WHERE
    (key LIKE 'workflow-preflight-task:%' AND updated_at<now()-interval '1 day')
    OR (key LIKE 'ci-preview:record:%' AND value->>'state' IN ('expired','closed') AND updated_at<now()-interval '90 days')
    OR (key LIKE 'ci-owner-alert:seen:%' AND updated_at<now()-interval '90 days')
    OR (key LIKE 'ci-owner-alert:delivery:%' AND updated_at<now()-interval '30 days')
    OR (key LIKE 'ci-owner-alert:group:%' AND value->>'open'='false' AND updated_at<now()-interval '90 days')
    OR (key LIKE 'ci-owner-alert:ack:%' AND updated_at<now()-interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM scheduler_state current_group
        WHERE current_group.key=stale.value->>'group'
          AND concat_ws(':',current_group.value#>>'{first,repo}',current_group.value#>>'{first,id}',
                        current_group.value#>>'{first,attempt}')=stale.value->>'incident'))
    OR ((key LIKE 'workflow-preflight-report:%' OR key LIKE 'regression-cache:%')
      AND updated_at<now()-interval '90 days')`);
  const t = schema;
  const olderThan = (column: AnyPgColumn, days: number) =>
    lt(column, sql`now() - ${days}::int * interval '1 day'`);
  const expired = (column: AnyPgColumn) => lt(column, sql`now()`);
  const finished = inArray(t.agentCommands.state, [
    "completed",
    "failed",
    "expired",
  ]);
  // Each delete is independent and idempotent; a failure leaves the next run to continue.
  await db.orm
    .delete(t.authenticationLimits)
    .where(expired(t.authenticationLimits.resetAt));
  await db.orm
    .delete(t.serverCredentials)
    .where(expired(t.serverCredentials.expiresAt));
  await db.orm.delete(t.oauthStates).where(expired(t.oauthStates.expiresAt));
  await db.orm
    .delete(t.signInChallenges)
    .where(expired(t.signInChallenges.expiresAt));
  await db.orm
    .delete(t.passkeyChallenges)
    .where(expired(t.passkeyChallenges.expiresAt));
  await db.orm.delete(t.sessions).where(expired(t.sessions.expiresAt));
  await db.orm
    .delete(t.operatorSessions)
    .where(expired(t.operatorSessions.expiresAt));
  await db.orm
    .delete(t.serverEnrollmentTokens)
    .where(olderThan(t.serverEnrollmentTokens.expiresAt, 1));
  await db.orm
    .delete(t.githubWebhookDeliveries)
    .where(olderThan(t.githubWebhookDeliveries.receivedAt, 30));
  await db.orm
    .delete(t.runnerLogChunks)
    .where(olderThan(t.runnerLogChunks.createdAt, retention.logDays));
  await db.orm
    .delete(t.serverMetrics)
    .where(olderThan(t.serverMetrics.createdAt, retention.metricDays));
  await db.orm
    .delete(t.serverMetricsHourly)
    .where(olderThan(t.serverMetricsHourly.hour, 400));
  for (const [table, column] of [
    [t.agentEvents, t.agentEvents.createdAt],
    [t.operationalEvents, t.operationalEvents.createdAt],
    [t.notifications, t.notifications.createdAt],
    [t.jobStatusEvents, t.jobStatusEvents.createdAt],
    [t.githubOperations, t.githubOperations.createdAt],
  ] as const)
    await db.orm.delete(table).where(olderThan(column, retention.eventDays));
  await db.orm
    .delete(t.auditLogs)
    .where(olderThan(t.auditLogs.createdAt, retention.auditDays));
  await db.pool
    .query(`DELETE FROM system_settings s WHERE key LIKE 'workflow-drift-review:%'
    AND NOT EXISTS(SELECT 1 FROM audit_logs a WHERE a.id::text=split_part(s.key,':',2) AND a.action='repository.workflow-drift')`);
  // Sealed payloads (which may contain JIT configuration) are erased once a command ends.
  await db.orm
    .update(t.agentCommands)
    .set({ payload: "" })
    .where(and(finished, ne(t.agentCommands.payload, "")));
  await db.orm
    .delete(t.agentCommands)
    .where(
      and(finished, olderThan(t.agentCommands.createdAt, retention.eventDays)),
    );
}
