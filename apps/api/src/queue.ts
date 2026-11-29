import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { and, eq, sql } from "drizzle-orm";
import { ormFor, schema } from "@self-hosted-ci/database";
import { commandPayload } from "@self-hosted-ci/shared";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";
import { notifyQueue } from "./queue-signals.js";
import type { cipher } from "./crypto.js";
export async function enqueue(
  c: PoolClient,
  crypt: ReturnType<typeof cipher>,
  serverId: string,
  generation: number,
  payload: unknown,
  runner?: string,
) {
  const parsed = commandPayload.parse(payload),
    id = randomUUID();
  // Payloads are sealed before storage; they may carry JIT runner configuration.
  await ormFor(c)
    .insert(schema.agentCommands)
    .values({
      id,
      serverId,
      generation,
      runnerName: runner ?? null,
      type: parsed.type,
      payload: crypt.seal(parsed),
      expiresAt: sql`now() + interval '5 minutes'`,
    });
  await notifyQueue(c, `worker:${serverId}`);
  return id;
}
export async function audit(
  c: PoolClient,
  actor: string,
  action: string,
  target?: string,
  detail: unknown = {},
) {
  const tx = ormFor(c);
  await tx
    .insert(schema.auditLogs)
    .values({ actor, action, target: target ?? null, detail: detail ?? {} });
  await tx.insert(schema.operationalEvents).values({
    type: action,
    detail: {
      target,
      ...(typeof detail === "object" && detail ? detail : { detail }),
    },
  });
  // A notification is queued only when the administrator subscribed to this event.
  const [subscribed] = await tx
    .select({ id: schema.notificationPreferences.id })
    .from(schema.notificationPreferences)
    .where(
      and(
        eq(schema.notificationPreferences.id, 1),
        eq(schema.notificationPreferences.enabled, true),
        sql`${schema.notificationPreferences.events} ? ${action}`,
      ),
    );
  if (subscribed)
    await tx
      .insert(schema.notifications)
      .values({ event: action, target: target ?? null, detail: detail ?? {} });
}

export type ClaimedCommand = {
  id: string;
  generation: number;
  payload: string;
  expires_at: Date;
};
/**
 * Claim up to 10 deliverable commands for one agent. Kept as reviewed SQL because it relies
 * on PostgreSQL semantics the query builder would only obscure:
 *  - `FOR UPDATE SKIP LOCKED` lets concurrent polls (or API replicas) claim disjoint rows;
 *  - only the server's current fencing `generation` is delivered, so a fenced-off worker can
 *    never receive commands issued after a forced cutover;
 *  - provisioning is withheld unless the server is `active` or `standby`;
 *  - redelivery is rate limited (15 s) and bounded (20 attempts), in `sequence` order.
 */
export async function claimCommands(
  c: PoolClient,
  server: { id: string; generation: number; state: string },
  allowProvision: boolean,
) {
  return (
    await c.query<ClaimedCommand>(
      `UPDATE agent_commands SET state='delivered',attempts=attempts+1,last_delivery=now()
       WHERE id IN (
         SELECT cmd.id FROM agent_commands cmd
         WHERE server_id=$1 AND generation=$2 AND state IN ('pending','delivered')
           AND (type!='PROVISION_RUNNER' OR ($4 AND $3 IN ('active','standby')
             AND EXISTS (
               SELECT 1 FROM runner_instances ri JOIN repositories r ON r.id=ri.repo_id
               JOIN jobs j ON j.id=ri.job_id JOIN workflow_runs wr ON wr.id=j.run_id
               WHERE ri.name=cmd.runner_name AND ${privateAdmission} AND ${runAfterRepositoryReview}
                 AND ri.failure_reason IS NULL AND ri.state='command_pending'
                 AND r.policy->>'trusted'='true' AND r.policy->>'enabled'='true'
                 AND coalesce(r.policy->>'paused','false')='false'
                 AND (r.policy->'branches') ? wr.branch AND (r.policy->'events') ? wr.event
                 AND wr.head_repo_id=r.id AND j.status='queued' AND j.attempt=wr.attempt
                 AND coalesce(
                   CASE WHEN r.metadata->>'routingOverridesAllowed' IS DISTINCT FROM 'false'
                     THEN coalesce(nullif(r.policy->'workflowRouting'->>(wr.workflow_id::text),'default'),
                                   nullif(r.policy->>'runnerRouting','default')) END,
                   r.metadata->>'defaultRunner','self-hosted')='self-hosted'
               FOR SHARE OF r)))
           AND expires_at>now() AND attempts<20
           AND (last_delivery IS NULL OR last_delivery<now()-interval '15 seconds')
         ORDER BY sequence LIMIT 10 FOR UPDATE SKIP LOCKED)
       RETURNING id,generation,payload,expires_at`,
      [server.id, server.generation, server.state, allowProvision],
    )
  ).rows;
}
