import { transaction, type DB } from "@self-hosted-ci/database";
import type { releaseEnvelope } from "@self-hosted-ci/engine/security/releases";
import { heartbeatSchema } from "@self-hosted-ci/shared";
import { z } from "zod";
import { workerHealth } from "./scheduler.js";

type Release = z.infer<typeof releaseEnvelope>["document"];
type ApprovedNativeRelease = Release & { build: NonNullable<Release["build"]> };

export function reviewedStagingReleasePair(
  upgrade: Release,
  rollback: Release,
) {
  if (
    !upgrade.build ||
    !rollback.build ||
    !upgrade.artifactBytes ||
    !rollback.artifactBytes ||
    upgrade.id === rollback.id ||
    upgrade.build.commit === rollback.build.commit ||
    upgrade.sequence <= rollback.sequence ||
    upgrade.architecture !== rollback.architecture ||
    upgrade.architecture !== upgrade.build.architecture ||
    rollback.architecture !== rollback.build.architecture
  )
    return;
  return {
    upgrade: { ...upgrade, build: upgrade.build },
    rollback: { ...rollback, build: rollback.build },
  };
}

const completion = z.object({
  release: z.uuid(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  version: z.string().min(1).max(40),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().positive(),
  installedSequence: z.number().int().positive(),
  generation: z.number().int().positive(),
  command: z.uuid(),
  resumeCommand: z.uuid(),
  restoredState: z.enum(["active", "standby"]),
  rollbackFrom: z.uuid().optional(),
});
type Completion = z.infer<typeof completion>;
const { scheduling, installedRelease } =
  heartbeatSchema.shape.agent.unwrap().shape;
const agentState = z.object({ scheduling, installedRelease });

type CommandRow = {
  id: string;
  type: string;
  generation: number;
  state: string;
  created_at: Date;
  acknowledged_at: Date | null;
};

type WorkerRow = {
  generation: number;
  state: string;
  capabilities: unknown;
  agent_state: unknown;
  heartbeat_at: Date | null;
  credential_expires_at: Date | null;
};

export async function inspectStagingRollout(
  db: DB,
  expected: { worker: string; since: string; offlineSeconds: number },
  releases: { upgrade: ApprovedNativeRelease; rollback: ApprovedNativeRelease },
) {
  const { worker, since, offlineSeconds } = expected;
  const { upgrade, rollback } = releases;
  const report = (status: "pending" | "failed", reason: string) => ({
    status,
    reason,
    worker,
    since,
  });
  const matches = (entry: Completion, release: ApprovedNativeRelease) =>
    entry.release === release.id &&
    entry.commit === release.build.commit &&
    entry.version === release.version &&
    entry.artifactSha256 === release.sha256 &&
    entry.sequence === release.sequence &&
    entry.installedSequence === upgrade.sequence;
  return transaction(db, async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { rows } = await client.query<{ detail: unknown; created_at: Date }>(
      `SELECT detail,created_at FROM audit_logs
       WHERE actor='scheduler' AND action='worker.rollout.completed_worker'
       AND target=$1 AND created_at >= $2
       ORDER BY created_at,id LIMIT 3`,
      [worker, since],
    );
    if (rows.length > 2)
      return report(
        "failed",
        "More than two rollouts completed since the staging start",
      );
    const [first, second] = rows;
    if (!first)
      return report("pending", "Waiting for the reviewed upgrade to complete");
    const upgraded = completion.safeParse(first.detail).data;
    if (!upgraded || !matches(upgraded, upgrade) || upgraded.rollbackFrom)
      return report(
        "failed",
        "First completion did not match the reviewed signed upgrade",
      );
    if (!second)
      return report("pending", "Waiting for the reviewed rollback to complete");
    const restored = completion.safeParse(second.detail).data;
    if (
      !restored ||
      !matches(restored, rollback) ||
      restored.rollbackFrom !== upgrade.id ||
      restored.generation !== upgraded.generation ||
      restored.restoredState !== upgraded.restoredState
    )
      return report(
        "failed",
        "Second completion did not match the reviewed rollback on the same worker generation and role",
      );

    const ids = [
      upgraded.command,
      upgraded.resumeCommand,
      restored.command,
      restored.resumeCommand,
    ];
    if (new Set(ids).size !== ids.length)
      return report("failed", "The transitions reused a command identifier");
    const { rows: commands } = await client.query<CommandRow>(
      `SELECT c.id,c.type,c.generation,c.state,c.created_at,
         (SELECT min(e.created_at) FROM agent_events e WHERE e.server_id=c.server_id
           AND e.command_id=c.id AND e.type='command.completed') AS acknowledged_at
       FROM agent_commands c WHERE c.server_id=$1 AND c.id=ANY($2::uuid[])`,
      [worker, ids],
    );
    const byId = new Map(commands.map((row) => [row.id, row]));
    const stages = [
      {
        id: upgraded.command,
        type: "PREPARE_UPGRADE",
        earliest: new Date(since),
        latest: first.created_at,
      },
      {
        id: upgraded.resumeCommand,
        type: "RESUME",
        earliest: first.created_at,
        latest: second.created_at,
      },
      {
        id: restored.command,
        type: "PREPARE_UPGRADE",
        earliest: first.created_at,
        latest: second.created_at,
      },
      {
        id: restored.resumeCommand,
        type: "RESUME",
        earliest: second.created_at,
        latest: new Date(),
      },
    ];
    for (const { id, type, earliest, latest } of stages) {
      const row = byId.get(id);
      if (
        !row ||
        row.type !== type ||
        row.generation !== restored.generation ||
        row.created_at < earliest ||
        row.created_at > latest ||
        ["failed", "expired"].includes(row.state)
      )
        return report(
          "failed",
          "A recorded command is missing, has the wrong generation or timing, or failed",
        );
      if (row.state !== "completed" || !row.acknowledged_at)
        return report(
          "pending",
          "Waiting for worker acknowledgements of the upgrade and resume commands",
        );
    }

    const upgradeResume = byId.get(upgraded.resumeCommand)!;
    const rollbackPrepare = byId.get(restored.command)!;
    const rollbackResume = byId.get(restored.resumeCommand)!;
    if (upgradeResume.acknowledged_at! > rollbackPrepare.created_at)
      return report(
        "failed",
        "The rollback began before the worker acknowledged the upgrade resume",
      );

    const {
      rows: [current],
    } = await client.query<WorkerRow>(
      `SELECT generation,state,capabilities,agent_state,heartbeat_at,credential_expires_at
       FROM servers WHERE id=$1`,
      [worker],
    );
    if (
      !current ||
      current.generation !== restored.generation ||
      current.state !== restored.restoredState
    )
      return report(
        "failed",
        "The worker generation or restored scheduling role changed",
      );
    const { capabilities, issues } = workerHealth(current, offlineSeconds);
    const agent = agentState.safeParse(current.agent_state).data;
    const installed = agent?.installedRelease;
    if (
      capabilities?.architecture !== rollback.architecture ||
      installed?.id !== rollback.id ||
      installed.commit !== rollback.build.commit ||
      installed.version !== rollback.version ||
      installed.sequence !== upgrade.sequence ||
      installed.pending
    )
      return report(
        "failed",
        "The current worker report disagrees with the committed rollback or sequence floor",
      );
    if (
      issues.length ||
      agent?.scheduling !== "enabled" ||
      !current.heartbeat_at ||
      current.heartbeat_at < rollbackResume.acknowledged_at!
    )
      return report(
        "pending",
        "Waiting for a fresh healthy heartbeat with local scheduling enabled",
      );

    return {
      status: "passed" as const,
      worker,
      since,
      generation: restored.generation,
      architecture: rollback.architecture,
      sequenceFloor: installed.sequence,
      upgrade: { ...upgraded, completedAt: first.created_at },
      rollback: { ...restored, completedAt: second.created_at },
      heartbeatAt: current.heartbeat_at,
    };
  });
}
