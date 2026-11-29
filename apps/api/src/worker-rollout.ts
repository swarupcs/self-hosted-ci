import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { PoolClient } from "pg";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  releaseEnvelope,
  verifyReleaseSignature,
} from "@self-hosted-ci/engine/security/releases";
import { pendingSwitchStates } from "@self-hosted-ci/shared";
import { audit, enqueue } from "./queue.js";
import type { cipher } from "./crypto.js";
import { conflict } from "./errors.js";
import { readSettings, workerHealth } from "./scheduler.js";

const rolloutKey = "worker-release-rollout";
const approval = z.strictObject({
  manifests: z
    .array(releaseEnvelope)
    .min(1)
    .max(2)
    .transform(
      (
        items,
      ): [
        z.infer<typeof releaseEnvelope>,
        ...z.infer<typeof releaseEnvelope>[],
      ] => [items[0]!, ...items.slice(1)],
    ),
  workers: z
    .array(z.uuid())
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length),
  drainMinutes: z.number().int().min(5).max(120).default(30),
});
const attemptSchema = z.object({
  id: z.uuid(),
  generation: z.number(),
  original: z.enum(["active", "standby"]),
  deadline: z.number(),
  command: z.uuid().optional(),
});
const rolloutSchema = approval.extend({
  status: z.enum(["running", "paused", "cancelled", "completed", "revoked"]),
  finished: z.array(z.uuid()),
  failure: z.string().optional(),
  current: attemptSchema.optional(),
  failedWorker: attemptSchema.optional(),
});
type Rollout = z.infer<typeof rolloutSchema>;

async function load(c: PoolClient) {
  // The advisory lock also serializes initial approval when the record is absent.
  await c.query("SELECT pg_advisory_xact_lock(192734, 9)");
  const row = (
    await c.query("SELECT value FROM scheduler_state WHERE key=$1", [
      rolloutKey,
    ])
  ).rows[0];
  return row ? rolloutSchema.parse(row.value) : undefined;
}
async function save(c: PoolClient, rollout: Rollout) {
  await c.query(
    `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
    [rolloutKey, JSON.stringify(rollout)],
  );
}
export async function workerRolloutStatus(db: DB) {
  const row = (
    await db.pool.query("SELECT value FROM scheduler_state WHERE key=$1", [
      rolloutKey,
    ])
  ).rows[0];
  return row ? rolloutSchema.parse(row.value) : null;
}
export async function approveWorkerRollout(
  db: DB,
  keyFile: string,
  body: unknown,
  actor: string,
  autoStart = false,
) {
  const requested = approval.parse(body);
  const key = await readFile(keyFile, "utf8");
  const documents = requested.manifests.map(
    (manifest) => verifyReleaseSignature(manifest, key).document,
  );
  const first = documents[0]!;
  if (
    new Set(documents.map((d) => d.architecture)).size !== documents.length ||
    documents.some(
      (d) =>
        !d.build ||
        !d.artifactBytes ||
        d.build.architecture !== d.architecture ||
        d.build.commit !== first.build?.commit ||
        d.sequence !== first.sequence,
    )
  )
    throw conflict(
      "Approval requires matching signed native manifests for one commit and sequence",
    );
  return transaction(db, async (c) => {
    const old = await load(c);
    if (
      autoStart &&
      (old?.current ||
        (old && first.sequence <= old.manifests[0].document.sequence))
    )
      return old;
    if (old?.current || old?.status === "running")
      throw conflict("A worker rollout is in progress");
    if (old && first.sequence <= old.manifests[0].document.sequence)
      throw conflict("Release sequence must be newer than the last approval");
    const rollout: Rollout = {
      ...requested,
      status: autoStart ? "running" : "paused",
      finished: [],
    };
    await save(c, rollout);
    await audit(c, actor, "worker.release.approved", first.id, {
      commit: first.build?.commit,
    });
    return rollout;
  });
}
export async function setWorkerRollout(db: DB, body: unknown, actor: string) {
  const { status } = z
    .strictObject({
      status: z.enum(["running", "paused", "cancelled", "revoked", "retry"]),
    })
    .parse(body);
  return transaction(db, async (c) => {
    const rollout = await load(c);
    if (
      !rollout ||
      rollout.status === "revoked" ||
      (status !== "revoked" &&
        ["completed", "cancelled"].includes(rollout.status))
    )
      throw conflict("No controllable worker rollout");
    if (status === "running" && rollout.failure)
      throw conflict("Resolve the failed worker and approve a newer release");
    if (status === "revoked") {
      for (const { document } of rollout.manifests)
        await c.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'true') ON CONFLICT DO NOTHING",
          ["worker-release-revoked:" + document.id],
        );
    }
    if (status === "retry") {
      const previous = rollout.failedWorker;
      if (rollout.status !== "paused" || !previous || rollout.current)
        throw conflict("No drained worker upgrade is eligible for retry");
      if (previous.command) {
        const live = (
          await c.query(
            "SELECT 1 FROM agent_commands WHERE id=$1 AND expires_at>now() AND state!='failed'",
            [previous.command],
          )
        ).rowCount;
        if (live)
          throw conflict(
            "Wait for the previous upgrade authorization to expire",
          );
      }
      rollout.current = {
        ...previous,
        command: undefined,
        deadline: Date.now() + rollout.drainMinutes * 60_000,
      };
      delete rollout.failedWorker;
      delete rollout.failure;
      rollout.status = "running";
    } else rollout.status = status;
    await save(c, rollout);
    await audit(
      c,
      actor,
      "worker.rollout." + status,
      rollout.manifests[0].document.id,
    );
    return rollout;
  });
}
export async function advanceWorkerRollout(
  db: DB,
  crypt: ReturnType<typeof cipher>,
  offline: number,
) {
  await transaction(db, async (c) => {
    const rollout = await load(c);
    if (!rollout || (!rollout.current && rollout.status !== "running")) return;
    const current = rollout.current;
    const id =
      current?.id ??
      rollout.workers.find((worker) => !rollout.finished.includes(worker));
    if (!id) {
      rollout.status = "completed";
      await save(c, rollout);
      return;
    }
    const settings = readSettings(
      (
        await c.query(
          "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
        )
      ).rows[0]?.value,
    );
    const switching = (
      await c.query(
        "SELECT 1 FROM server_switch_operations WHERE state=ANY($1)",
        [pendingSwitchStates],
      )
    ).rowCount;
    const worker = (
      await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
    ).rows[0];
    const release = rollout.manifests.find(
      (m) => m.document.architecture === worker?.capabilities?.architecture,
    );
    const fail = async (reason: string) => {
      rollout.failure = reason;
      rollout.failedWorker = current;
      if (rollout.status !== "cancelled" && rollout.status !== "revoked")
        rollout.status = "paused";
      delete rollout.current;
      await save(c, rollout);
      await audit(c, "scheduler", "worker.rollout.failed", id, { reason });
    };
    if (current) {
      if (rollout.status === "revoked") return fail("Release revoked");
      if (
        !worker ||
        worker.state !== "draining" ||
        worker.generation !== current.generation ||
        !release
      )
        return fail("Worker state or fencing generation changed");
      if (Date.now() > current.deadline)
        return fail("Drain or upgrade deadline expired");
      const installed = worker.agent_state?.installedRelease;
      if (
        current.command &&
        installed?.id === release.document.id &&
        installed.pending !== true &&
        !workerHealth(worker, offline).issues.length
      ) {
        if (switching) return;
        if (
          (current.original === "active") !==
          (settings.activeServerId === id)
        )
          return fail("Active server assignment changed");
        await c.query("UPDATE servers SET state=$2 WHERE id=$1", [
          id,
          current.original,
        ]);
        await enqueue(c, crypt, id, worker.generation, { type: "RESUME" });
        rollout.finished.push(id);
        delete rollout.current;
        await save(c, rollout);
        await audit(c, "scheduler", "worker.rollout.completed_worker", id, {
          release: release.document.id,
        });
        return;
      }
      if (current.command) {
        const state = (
          await c.query("SELECT state FROM agent_commands WHERE id=$1", [
            current.command,
          ])
        ).rows[0]?.state;
        if (state === "failed" || state === "expired")
          await fail("Worker rejected the upgrade command");
        return;
      }
      if (rollout.status === "cancelled") {
        delete rollout.current;
        await save(c, rollout);
        return;
      }
      if (switching || rollout.status === "paused") return;
      const busy = (
        await c.query(
          "SELECT 1 FROM job_reservations WHERE server_id=$1 LIMIT 1",
          [id],
        )
      ).rowCount;
      if (busy || worker.agent_state?.scheduling !== "draining") return;
      current.command = await enqueue(c, crypt, id, worker.generation, {
        type: "PREPARE_UPGRADE",
        release,
      });
      current.deadline = Date.now() + 5 * 60_000;
    } else {
      if (switching || settings.paused) return;
      if (
        !worker ||
        !["standby", "active"].includes(worker.state) ||
        !release ||
        worker.agent_state?.upgradeReady !== true
      )
        return fail(
          "Target is unavailable, administratively restricted, or missing a compatible release",
        );
      if (
        !worker.heartbeat_at ||
        Date.now() - new Date(worker.heartbeat_at).getTime() >= offline * 1000
      )
        return fail("Target worker heartbeat is stale");
      if (worker.agent_state?.scheduling !== "enabled")
        return fail("Target already has a local scheduling restriction");
      const installed = worker.agent_state?.installedRelease;
      if (installed?.id === release.document.id && installed.pending !== true) {
        rollout.finished.push(id);
        await save(c, rollout);
        return;
      }
      if (installed?.sequence >= release.document.sequence)
        return fail(
          "Target has already installed this sequence or a newer one",
        );
      rollout.current = {
        id,
        generation: worker.generation,
        original: worker.state,
        deadline: Date.now() + rollout.drainMinutes * 60_000,
      };
      await c.query("UPDATE servers SET state='draining' WHERE id=$1", [id]);
      await enqueue(c, crypt, id, worker.generation, { type: "DRAIN" });
      await audit(c, "scheduler", "worker.rollout.draining", id, {
        release: release.document.id,
      });
    }
    await save(c, rollout);
  });
}

export async function reconcileWorkerApproval(
  db: DB,
  keyFile: string,
  approvalFile: string,
) {
  const raw = await readFile(approvalFile, "utf8");
  await approveWorkerRollout(
    db,
    keyFile,
    JSON.parse(raw),
    "release-publisher",
    true,
  );
}
