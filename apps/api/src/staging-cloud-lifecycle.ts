import { transaction, type DB } from "@self-hosted-ci/database";
import { z } from "zod";
import { cloudWorkerKey } from "./cloud-workers.js";

const phases = [
  "cloud.worker.demand-requested",
  "cloud.worker.submitted",
  "cloud.worker.ready",
  "cloud.worker.retirement-fenced",
  "cloud.worker.retired",
] as const;
const githubId = z.string().regex(/^[1-9][0-9]{0,18}$/);
const demand = z.object({ jobId: githubId, repositoryId: githubId });
const submitted = z.object({ label: z.string() });
const instance = z.object({ instanceId: z.number().int().positive() });
const fence = instance.extend({
  drainCommandId: z.uuid(),
  generation: z.number().int().min(2),
});
const retired = instance.extend({
  automatic: z.literal(true),
  providerEventId: z.number().int().positive().optional(),
});
const enrollment = z.object({ generation: z.number().int().positive() });

type Audit = { id: string; action: string; detail: unknown; created_at: Date };

export async function inspectStagingCloudLifecycle(
  db: DB,
  expected: {
    worker: string;
    request: string;
    instanceId: number;
    since: string;
  },
) {
  const { worker, request, instanceId, since } = expected;
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    reason,
    worker,
    request,
    instanceId,
    since,
  });
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const {
      rows: [current],
    } = await client.query<{
      operation_request: string | null;
      operation_state: string | null;
      instance_id: string | null;
      state: string;
      generation: number;
      credential_expires_at: Date | null;
      access_remains: boolean;
      work_remains: boolean;
    }>(
      `SELECT op.value->>'request' AS operation_request,
              op.value->>'state' AS operation_state,
              op.value->>'instanceId' AS instance_id,
              s.state,s.generation,s.credential_expires_at,
              (EXISTS(SELECT 1 FROM server_credentials WHERE server_id=s.id)
                 OR EXISTS(SELECT 1 FROM server_enrollment_tokens WHERE server_id=s.id AND used_at IS NULL)) AS access_remains,
              (EXISTS(SELECT 1 FROM job_reservations WHERE server_id=s.id)
                 OR EXISTS(SELECT 1 FROM runner_instances WHERE server_id=s.id AND state NOT IN ('destroyed','failed'))) AS work_remains
         FROM servers s LEFT JOIN scheduler_state op ON op.key=$2||s.id::text
        WHERE s.id=$1`,
      [worker, cloudWorkerKey],
    );
    if (!current || current.operation_request !== request)
      return report(
        "failed",
        "The worker does not have the reviewed cloud request",
      );
    if (
      current.instance_id !== null &&
      current.instance_id !== String(instanceId)
    )
      return report(
        "failed",
        "The cloud request belongs to a different Linode instance",
      );

    const { rows } = await client.query<Audit>(
      `SELECT id,action,detail,created_at FROM audit_logs
        WHERE target=$1 AND detail->>'request'=$2 AND created_at >= $3
          AND actor='scheduler' AND action=ANY($4::text[])
        ORDER BY id LIMIT 6`,
      [worker, request, since, phases],
    );
    if (
      rows.some((entry, index) => entry.action !== phases[index]) ||
      current.operation_state === "cancelled" ||
      (current.operation_state === "retired" && rows.length !== phases.length)
    )
      return report(
        "failed",
        "Cloud lifecycle evidence is missing, duplicated or out of order",
      );
    if (rows.length < phases.length)
      return report("pending", `Waiting for ${phases[rows.length]}`);

    const [requested, submission, ready, fencing, retirement] = rows as [
      Audit,
      Audit,
      Audit,
      Audit,
      Audit,
    ];
    const trigger = demand.safeParse(requested.detail).data;
    const submit = submitted.safeParse(submission.detail).data;
    const provisioned = instance.safeParse(ready.detail).data;
    const fenced = fence.safeParse(fencing.detail).data;
    const removed = retired.safeParse(retirement.detail).data;
    if (
      !trigger ||
      submit?.label !== "ci-worker-" + request ||
      provisioned?.instanceId !== instanceId ||
      fenced?.instanceId !== instanceId ||
      removed?.instanceId !== instanceId ||
      current.instance_id !== String(instanceId) ||
      current.operation_state !== "retired"
    )
      return report(
        "failed",
        "Queue demand, provider identity or automatic retirement evidence disagrees",
      );
    if (
      current.state !== "decommissioned" ||
      current.generation !== fenced.generation ||
      current.credential_expires_at !== null ||
      current.access_remains ||
      current.work_remains
    )
      return report(
        "failed",
        "The retired worker still has access or work, or its fencing generation changed",
      );

    const { rows: enrollments } = await client.query<{
      detail: unknown;
      created_at: Date;
    }>(
      `SELECT detail,created_at FROM audit_logs
          WHERE target=$1 AND actor='agent' AND action='agent.enrolled' AND id>$2 AND id<$3
          ORDER BY id LIMIT 2`,
      [worker, ready.id, fencing.id],
    );
    const { rows: drain } = await client.query<{ completed_at: Date }>(
      `SELECT e.created_at AS completed_at FROM agent_commands c JOIN agent_events e ON e.command_id=c.id AND e.server_id=c.server_id
          WHERE c.id=$1 AND c.server_id=$2 AND c.generation=$3 AND c.type='DRAIN'
            AND c.state='completed' AND e.type='command.completed' AND e.created_at >= c.created_at
          ORDER BY e.created_at LIMIT 1`,
      [fenced.drainCommandId, worker, fenced.generation - 1],
    );
    const enrolled = enrollments[0];
    const completed = drain[0];
    if (
      enrollments.length !== 1 ||
      !enrolled ||
      !completed ||
      enrollment.safeParse(enrolled.detail).data?.generation !==
        fenced.generation - 1 ||
      completed.completed_at < enrolled.created_at
    )
      return report(
        "failed",
        "Enrollment or completed drain evidence does not match the fenced worker generation",
      );
    return {
      status: "passed" as const,
      worker,
      request,
      instanceId,
      since,
      triggeringJob: trigger.jobId,
      triggeringRepository: trigger.repositoryId,
      generation: fenced.generation,
      requestedAt: requested.created_at,
      submittedAt: submission.created_at,
      readyAt: ready.created_at,
      enrolledAt: enrolled.created_at,
      drainedAt: completed.completed_at,
      fencedAt: fencing.created_at,
      retiredAt: retirement.created_at,
      ...(removed.providerEventId !== undefined && {
        providerEventId: removed.providerEventId,
      }),
    };
  });
}
