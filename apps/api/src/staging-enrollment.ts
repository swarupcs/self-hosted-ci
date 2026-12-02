import { transaction, type DB } from "@self-hosted-ci/database";
import { z } from "zod";
import { workerHealth } from "./scheduler.js";

type Worker = {
  generation: number;
  state: string;
  capabilities: unknown;
  heartbeat_at: Date | null;
  credential_expires_at: Date | null;
  reported_idle: boolean;
  unused_tokens: boolean;
};

const enrollment = z.object({ generation: z.number().int().positive() });

export async function inspectStagingEnrollment(
  db: DB,
  expected: {
    worker: string;
    since: string;
    architecture: "amd64" | "arm64";
    offlineSeconds: number;
  },
) {
  const { worker, since, architecture, offlineSeconds } = expected;
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    reason,
    worker,
    since,
    architecture,
  });
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { rows } = await client.query<{
      detail: unknown;
      created_at: Date;
      token_consumed: boolean;
    }>(
      `SELECT a.detail,a.created_at,EXISTS(
         SELECT 1 FROM server_enrollment_tokens t WHERE t.server_id=$1::uuid
           AND t.used_at=a.created_at AND t.expires_at>t.used_at
       ) AS token_consumed
       FROM audit_logs a
       WHERE a.target=$1::text AND a.actor='agent' AND a.action='agent.enrolled' AND a.created_at >= $2
       ORDER BY a.created_at,a.id LIMIT 2`,
      [worker, since],
    );
    if (rows.length > 1)
      return report(
        "failed",
        "More than one successful enrollment was recorded for this worker",
      );
    const {
      rows: [current],
    } = await client.query<Worker>(
      `SELECT generation,state,capabilities,heartbeat_at,credential_expires_at,
         coalesce(agent_state->'reportedRunnerCount'='0'::jsonb,false) AS reported_idle,
         EXISTS(SELECT 1 FROM server_enrollment_tokens t WHERE t.server_id=s.id
           AND t.used_at IS NULL AND t.expires_at>now()) AS unused_tokens
       FROM servers s WHERE id=$1`,
      [worker],
    );
    if (
      !current ||
      current.state === "revoked" ||
      current.state === "decommissioned"
    )
      return report(
        "failed",
        "The requested worker is missing or its access has been revoked",
      );
    const [record] = rows;
    if (!record)
      return report("pending", "Waiting for successful worker enrollment");
    const recorded = enrollment.safeParse(record.detail).data;
    if (
      !recorded ||
      current.generation !== recorded.generation ||
      !record.token_consumed ||
      current.unused_tokens
    )
      return report(
        "failed",
        "The worker generation or single-use token evidence disagrees with the enrollment",
      );
    if (current.state !== "standby")
      return report(
        "failed",
        "The worker left standby before acceptance evidence was collected",
      );
    const { capabilities, issues } = workerHealth(current, offlineSeconds);
    if (capabilities && capabilities.architecture !== architecture)
      return report("failed", "The worker reported a different architecture");
    if (
      !current.heartbeat_at ||
      current.heartbeat_at < record.created_at ||
      !current.reported_idle ||
      issues.length ||
      !capabilities?.linux ||
      !capabilities.cgroupV2 ||
      !capabilities.images.some((image) => image.verified)
    )
      return report(
        "pending",
        "Waiting for a fresh idle Linux heartbeat with verified runtime and images",
      );
    return {
      status: "passed" as const,
      worker,
      since,
      architecture,
      generation: recorded.generation,
      enrolledAt: record.created_at,
      heartbeatAt: current.heartbeat_at,
      verifiedImages: capabilities.images.filter((image) => image.verified)
        .length,
    };
  });
}
