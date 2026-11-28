import { createHmac } from "node:crypto";
import type { DB } from "@self-hosted-ci/database";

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
  const rows = (
    await db.pool.query(
      "SELECT id,event,target,detail,created_at FROM notifications WHERE delivered_at IS NULL AND delivery_attempts<5 AND created_at>now()-interval '1 day' ORDER BY id LIMIT 20",
    )
  ).rows;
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
      await db.pool.query(
        "UPDATE notifications SET delivered_at=now(),delivery_attempts=delivery_attempts+1,delivery_error=NULL WHERE id=$1",
        [n.id],
      );
      delivered++;
    } catch (e) {
      await db.pool.query(
        "UPDATE notifications SET delivery_attempts=delivery_attempts+1,delivery_error=$2 WHERE id=$1",
        [
          n.id,
          `Delivery failed (${e instanceof Error ? e.message.slice(0, 40) : "error"})`,
        ],
      );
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
      await db.pool.query(
        "SELECT value FROM system_settings WHERE key='retention'",
      )
    ).rows[0]?.value ?? {}),
  };
  await db.pool.query(
    `INSERT INTO server_metrics_hourly(server_id,hour,cpu,memory,disk,samples)
     SELECT server_id,date_trunc('hour',created_at),avg((data->>'cpuPercent')::real),avg((data->>'memoryPercent')::real),avg((data->>'diskGb')::real),count(*)
     FROM server_metrics WHERE created_at<date_trunc('hour',now()) AND created_at>=date_trunc('hour',now())-interval '2 days' GROUP BY 1,2
     ON CONFLICT(server_id,hour) DO UPDATE SET cpu=excluded.cpu,memory=excluded.memory,disk=excluded.disk,samples=excluded.samples`,
  );
  const statements: [string, unknown[]][] = [
    ["DELETE FROM authentication_limits WHERE reset_at<now()", []],
    ["DELETE FROM server_credentials WHERE expires_at<now()", []],
    ["DELETE FROM oauth_states WHERE expires_at<now()", []],
    ["DELETE FROM sessions WHERE expires_at<now()", []],
    [
      "DELETE FROM server_enrollment_tokens WHERE expires_at<now()-interval '1 day'",
      [],
    ],
    [
      "DELETE FROM github_webhook_deliveries WHERE received_at<now()-interval '30 days'",
      [],
    ],
    [
      "DELETE FROM runner_log_chunks WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.logDays],
    ],
    [
      "DELETE FROM server_metrics WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.metricDays],
    ],
    [
      "DELETE FROM server_metrics_hourly WHERE hour<now()-interval '400 days'",
      [],
    ],
    [
      "DELETE FROM agent_events WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.eventDays],
    ],
    [
      "DELETE FROM operational_events WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.eventDays],
    ],
    [
      "DELETE FROM notifications WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.eventDays],
    ],
    [
      "DELETE FROM job_status_events WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.eventDays],
    ],
    [
      "DELETE FROM github_operations WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.eventDays],
    ],
    [
      "DELETE FROM audit_logs WHERE created_at<now()-$1::int*interval '1 day'",
      [retention.auditDays],
    ],
    [
      "UPDATE agent_commands SET payload='' WHERE state IN ('completed','failed','expired') AND payload!=''",
      [],
    ],
    [
      "DELETE FROM agent_commands WHERE created_at<now()-$1::int*interval '1 day' AND state IN ('completed','failed','expired')",
      [retention.eventDays],
    ],
  ];
  for (const [sql, args] of statements) await db.pool.query(sql, args);
}
