import { transaction, type DB } from "@self-hosted-ci/database";
import {
  capabilitiesSchema,
  runtimeVerificationFailureSchema,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import { z } from "zod";
import { audit } from "./queue.js";
import { workerHealth } from "./scheduler.js";

const invalidatedAction = "worker.network.invalidated";
const recoveredAction = "worker.network.recovered";
export const recoveryInput =
  runtimeVerificationFailureSchema.shape.changedInputs.element;
type Capabilities = z.infer<typeof capabilitiesSchema>;
type Input = z.infer<typeof recoveryInput>;

const invalidated = runtimeVerificationFailureSchema.extend({
  generation: z.number().int().positive(),
});
const recovered = invalidated.extend({
  verifiedAt: z.number().int().positive(),
  attempt: z.number().int().min(1).max(5),
});

function freshRecovery(
  report: Capabilities,
  invalidatedAt: string,
  now: number,
) {
  const runtime = report.runtimeStatus;
  const recovery = runtime?.recovery;
  const invalidationSeconds = Date.parse(invalidatedAt) / 1000;
  if (
    !report.linux ||
    !report.cgroupV2 ||
    !report.verified ||
    !runtime?.brokerResponsive ||
    runtime.issue ||
    recovery?.phase !== "recovered" ||
    recovery.code !== "VERIFIED" ||
    recovery.lastAttemptAt < invalidationSeconds ||
    !runtime.verifiedAt ||
    !runtime.checkedAt ||
    runtime.verifiedAt < invalidationSeconds ||
    (recovery.lastVerifiedAt !== null &&
      runtime.verifiedAt <= recovery.lastVerifiedAt) ||
    runtime.checkedAt < runtime.verifiedAt ||
    runtime.checkedAt * 1000 > now + 30_000 ||
    now - runtime.checkedAt * 1000 >= 120_000
  )
    return;
  return { verifiedAt: runtime.verifiedAt, attempt: recovery.attempt };
}

/** Capture changes between heartbeats while the worker row is locked. */
export async function recordNetworkRecoveryEvidence(
  client: PoolClient,
  worker: string,
  generation: number,
  previous: unknown,
  current: Capabilities,
  now: number,
) {
  const failure = current.runtimeVerificationFailure;
  if (!failure || !failure.changedInputs.length) return;
  const invalidatedAt = Date.parse(failure.invalidatedAt);
  if (invalidatedAt > now + 30_000 || invalidatedAt < now - 86_400_000) return;

  const last = capabilitiesSchema.safeParse(previous).data;
  const lastFailure = last?.runtimeVerificationFailure;
  const sameFailure = lastFailure?.invalidatedAt === failure.invalidatedAt;
  const detail = { ...failure, generation };
  if (!current.verified) {
    if (!sameFailure || last?.verified)
      await audit(
        client,
        "worker:" + worker,
        invalidatedAction,
        worker,
        detail,
      );
    return;
  }

  const proof = freshRecovery(current, failure.invalidatedAt, now);
  if (!proof) return;
  const priorProof =
    sameFailure && last
      ? freshRecovery(last, failure.invalidatedAt, now)
      : undefined;
  if (priorProof?.verifiedAt !== proof.verifiedAt)
    await audit(client, "worker:" + worker, recoveredAction, worker, {
      ...detail,
      ...proof,
    });
}

export async function inspectNetworkRecovery(
  db: DB,
  expected: {
    worker: string;
    since: string;
    input: Input;
    offlineSeconds: number;
  },
) {
  const { worker, since, input, offlineSeconds } = expected;
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    reason,
    worker,
    since,
    input,
  });
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { rows } = await client.query<{
      action: string;
      detail: unknown;
      created_at: Date;
    }>(
      `SELECT action,detail,created_at FROM audit_logs
       WHERE actor=$1 AND target=$2 AND action IN ($4,$5) AND created_at >= $3
       ORDER BY created_at DESC,id DESC LIMIT 3`,
      ["worker:" + worker, worker, since, invalidatedAction, recoveredAction],
    );
    const [latest, first] = rows;
    if (!latest)
      return report(
        "pending",
        "Waiting for the worker to report the controlled network change",
      );
    if (rows.length > 2)
      return report(
        "failed",
        "Multiple network transitions were observed during the staging exercise",
      );
    if (latest.action === invalidatedAction) {
      const detail = invalidated.safeParse(latest.detail).data;
      if (
        !first &&
        detail?.changedInputs.includes(input) &&
        !detail.unreadableInputs.length
      )
        return report(
          "pending",
          "The requested change was observed. Waiting for fresh runtime verification",
        );
      return report(
        "failed",
        "The recorded invalidation did not match a single controlled network change",
      );
    }
    if (first?.action !== invalidatedAction)
      return report(
        "failed",
        "Recovery was reported without an observed admission-blocking heartbeat",
      );
    const outage = invalidated.safeParse(first.detail).data;
    const recovery = recovered.safeParse(latest.detail).data;
    if (
      !outage ||
      !recovery ||
      outage.generation !== recovery.generation ||
      outage.invalidatedAt !== recovery.invalidatedAt ||
      !outage.changedInputs.includes(input) ||
      outage.unreadableInputs.length ||
      JSON.stringify(outage.changedInputs) !==
        JSON.stringify(recovery.changedInputs) ||
      recovery.unreadableInputs.length ||
      recovery.verifiedAt * 1000 < Date.parse(outage.invalidatedAt)
    )
      return report(
        "failed",
        "The invalidation and fresh verification did not match the expected worker generation and network change",
      );

    const {
      rows: [current],
    } = await client.query<{
      generation: number;
      state: string;
      scheduling: string | null;
      capabilities: unknown;
      heartbeat_at: Date | null;
      credential_expires_at: Date | null;
    }>(
      `SELECT generation,state,agent_state->>'scheduling' AS scheduling,
         capabilities,heartbeat_at,credential_expires_at FROM servers WHERE id=$1`,
      [worker],
    );
    if (!current || current.generation !== recovery.generation)
      return report(
        "failed",
        "The worker is missing or its fencing generation changed",
      );
    const { capabilities, issues } = workerHealth(current, offlineSeconds);
    if (
      issues.length ||
      !capabilities ||
      !["active", "standby"].includes(current.state) ||
      current.scheduling !== "enabled" ||
      !current.heartbeat_at ||
      current.heartbeat_at < latest.created_at
    )
      return report(
        "pending",
        "Waiting for a fresh healthy heartbeat with local scheduling enabled",
      );
    if (
      capabilities.runtimeVerificationFailure?.invalidatedAt !==
        outage.invalidatedAt ||
      freshRecovery(capabilities, outage.invalidatedAt, Date.now())
        ?.verifiedAt !== recovery.verifiedAt
    )
      return report(
        "failed",
        "The current heartbeat no longer confirms the recovered verification",
      );
    return {
      status: "passed" as const,
      worker,
      input,
      since,
      ...recovery,
      invalidationObservedAt: first.created_at,
      recoveryObservedAt: latest.created_at,
      heartbeatAt: current.heartbeat_at,
    };
  });
}
