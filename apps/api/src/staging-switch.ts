import { transaction, type DB } from "@self-hosted-ci/database";
import { z } from "zod";

type SmokeEvidence = {
  worker: string;
  run: string;
  reservedAt: Date;
  reconciledAt: Date;
  githubJobTiming?: { startedAt: string; completedAt: string };
};

const history = z
  .array(
    z.object({
      state: z.enum([
        "requested",
        "validating",
        "draining",
        "waiting_for_cleanup",
        "activating",
        "completed",
      ]),
      at: z.iso
        .datetime({ offset: true })
        .transform((value) => new Date(value)),
    }),
  )
  .min(1)
  .max(1000);
const normalSwitch =
  /^(requested,validating,draining,)(waiting_for_cleanup,)?activating,completed$/;

/** Compare a normal cutover with already verified native smoke reports. */
export async function inspectStagingSwitch(
  db: DB,
  operation: string,
  runs: SmokeEvidence[],
) {
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    operation,
    reason,
  });
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const {
      rows: [record],
    } = await client.query<{
      source_id: string | null;
      target_id: string;
      source_state: string | null;
      target_state: string;
      state: string;
      forced: boolean;
      attempts: number;
      history: unknown;
      prior_mode: string | null;
      prior_active: string | null;
      mode: string | null;
      active: string | null;
    }>(
      `SELECT o.source_id,o.target_id,o.state,o.forced,o.attempts,o.history,
        source.state AS source_state,target.state AS target_state,
        o.previous_policy->>'mode' AS prior_mode,o.previous_policy->>'activeServerId' AS prior_active,
        settings.value->>'mode' AS mode,settings.value->>'activeServerId' AS active
        FROM server_switch_operations o
        LEFT JOIN servers source ON source.id=o.source_id
        JOIN servers target ON target.id=o.target_id
        LEFT JOIN system_settings settings ON settings.key='scheduler'
        WHERE o.id=$1`,
      [operation],
    );
    if (!record)
      return report("pending", "Waiting for the reviewed switch operation");
    const source = runs.find(
      (run) => run.worker.toLowerCase() === record.source_id,
    );
    const target = runs.find(
      (run) => run.worker.toLowerCase() === record.target_id,
    );
    if (
      runs.length !== 2 ||
      !source ||
      !target ||
      source === target ||
      record.prior_mode !== "single" ||
      record.prior_active !== record.source_id
    )
      return report(
        "failed",
        "The switch did not start from the reviewed source worker in single-active mode",
      );
    if (
      record.forced ||
      record.attempts !== 1 ||
      ["blocked", "failed", "cancelled"].includes(record.state)
    )
      return report(
        "failed",
        "The switch was forced, blocked, retried, failed or cancelled",
      );
    if (record.state !== "completed")
      return report("pending", "Waiting for the normal switch to complete");
    if (
      record.source_state !== "standby" ||
      record.target_state !== "active" ||
      record.mode !== "single" ||
      record.active !== record.target_id
    )
      return report(
        "failed",
        "The target is no longer the active worker or the source is no longer on standby",
      );

    const entries = history.safeParse(record.history).data;
    const transitions = entries?.filter(
      ({ state }, index) => state !== entries[index - 1]?.state,
    );
    if (
      !transitions ||
      !normalSwitch.test(transitions.map(({ state }) => state).join(",")) ||
      entries?.some(({ at }, index) => index > 0 && at < entries[index - 1]!.at)
    )
      return report(
        "failed",
        "The switch record lacks an ordered, unforced drain and activation history",
      );
    const requested = transitions[0]!.at;
    const activating = transitions.at(-2)!.at;
    const completed = transitions.at(-1)!.at;
    const timing = source.githubJobTiming;
    if (
      !timing ||
      !(
        Date.parse(timing.startedAt) < requested.getTime() &&
        requested.getTime() < Date.parse(timing.completedAt)
      )
    )
      return report(
        "failed",
        "GitHub timing did not show the source smoke job running when the switch was requested",
      );
    if (!(
      source.reservedAt <= requested &&
      requested <= source.reconciledAt &&
      source.reconciledAt <= activating &&
      completed <= target.reservedAt
    ))
      return report(
        "failed",
        "Runner cleanup or target provisioning did not occur in the required cutover order",
      );

    return {
      status: "passed" as const,
      operation,
      sourceWorker: source.worker,
      targetWorker: target.worker,
      sourceRun: source.run,
      targetRun: target.run,
      requestedAt: requested,
      sourceReconciledAt: source.reconciledAt,
      activatingAt: activating,
      completedAt: completed,
      targetReservedAt: target.reservedAt,
    };
  });
}
