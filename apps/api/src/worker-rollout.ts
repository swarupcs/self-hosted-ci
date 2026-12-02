import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { PoolClient } from "pg";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  releaseEnvelope,
  workerRolloutPolicy,
  verifyReleaseSignature,
} from "@self-hosted-ci/engine/security/releases";
import { pendingSwitchStates } from "@self-hosted-ci/shared";
import { audit, enqueue } from "./queue.js";
import type { cipher } from "./crypto.js";
import { conflict, HttpError } from "./errors.js";
import { readSettings, workerHealth } from "./scheduler.js";

const rolloutKey = "worker-release-rollout";
const catalogPrefix = "worker-release-catalog:";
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
  ...workerRolloutPolicy.shape,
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
  parallel: z.array(attemptSchema).default([]),
  rollbackFrom: z.uuid().optional(),
  approvalSequence: z.number().int().positive().optional(),
  failedWorker: attemptSchema.optional(),
  failedParallel: z.array(attemptSchema).default([]),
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
export async function workerReleaseCatalog(
  db: DB,
  architecture?: string,
  afterSequence = 0,
) {
  const rows = (
    await db.pool.query(
      `SELECT value FROM scheduler_state s WHERE key LIKE $1
      AND ($2::text IS NULL OR value->'document'->>'architecture'=$2)
      AND (value->'document'->>'sequence')::bigint > $3
      AND NOT EXISTS (
      SELECT 1 FROM scheduler_state revoked
      WHERE revoked.key='worker-release-revoked:' || (s.value->'document'->>'id'))
      ORDER BY (value->'document'->>'sequence')::bigint DESC, key LIMIT 100`,
      [catalogPrefix + "%", architecture ?? null, afterSequence],
    )
  ).rows;
  return rows.flatMap(({ value }) => {
    const parsed = releaseEnvelope.safeParse(value);
    if (!parsed.success) return [];
    const { id, version, architecture, sequence, build } = parsed.data.document;
    return [{ id, version, architecture, sequence, commit: build?.commit }];
  });
}

export async function resolveCatalogUpgrade(
  c: PoolClient,
  keyFile: string | undefined,
  workerId: string,
  releaseId: string,
) {
  if (!keyFile)
    throw new HttpError(
      503,
      "Configure the worker release public key before staging a catalog release",
    );
  const rollout = await load(c);
  if (
    rollout?.current?.id === workerId ||
    rollout?.parallel.some((worker) => worker.id === workerId) ||
    (rollout?.status === "running" &&
      rollout.workers.includes(workerId) &&
      !rollout.finished.includes(workerId))
  )
    throw conflict("This worker is part of an in-progress rollout");
  const { rows } = await c.query(
    `SELECT value FROM scheduler_state WHERE key=$1 AND NOT EXISTS (
       SELECT 1 FROM scheduler_state WHERE key=$2)`,
    [catalogPrefix + releaseId, "worker-release-revoked:" + releaseId],
  );
  if (!rows.length)
    throw conflict("Selected release is unavailable or revoked");
  const publicKey = await readFile(keyFile, "utf8");
  try {
    const release = verifyReleaseSignature(rows[0].value, publicKey);
    if (
      release.document.id === releaseId &&
      release.document.build?.architecture === release.document.architecture &&
      release.document.artifactBytes
    )
      return release;
  } catch {
    // A previously approved release can become untrusted after key rotation.
  }
  throw conflict(
    "Selected release could not be verified with the current release key",
  );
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
    const lastSequence =
      old?.approvalSequence ?? old?.manifests[0].document.sequence ?? 0;
    if (autoStart && (old?.current || first.sequence <= lastSequence))
      return old;
    if (old?.current || old?.parallel.length || old?.status === "running")
      throw conflict("A worker rollout is in progress");
    if (first.sequence <= lastSequence)
      throw conflict("Release sequence must be newer than the last approval");
    const rollout: Rollout = {
      ...requested,
      status: autoStart ? "running" : "paused",
      finished: [],
      parallel: [],
      failedParallel: [],
    };
    for (const manifest of requested.manifests) {
      const key = catalogPrefix + manifest.document.id;
      const existing = (
        await c.query("SELECT value FROM scheduler_state WHERE key=$1", [key])
      ).rows[0];
      if (
        existing &&
        JSON.stringify(releaseEnvelope.parse(existing.value)) !==
          JSON.stringify(manifest)
      )
        throw conflict(
          "Release ID already belongs to a different signed manifest",
        );
      await c.query(
        "INSERT INTO scheduler_state(key,value) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [key, manifest],
      );
    }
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
      if (rollout.status !== "paused" || !previous)
        throw conflict("No drained worker upgrade is eligible for retry");
      const attempts = [previous, ...rollout.failedParallel];
      const commands = attempts.flatMap(({ command }) =>
        command ? [command] : [],
      );
      const live = (
        await c.query(
          "SELECT 1 FROM agent_commands WHERE id=ANY($1::uuid[]) AND expires_at>now() AND state!='failed'",
          [commands],
        )
      ).rowCount;
      if (live)
        throw conflict(
          "Wait for the previous upgrade authorizations to expire",
        );
      const [retry, ...additional] = attempts.map((attempt) => ({
        ...attempt,
        command: undefined,
        deadline: Date.now() + rollout.drainMinutes * 60_000,
      }));
      if (rollout.current) rollout.parallel.unshift(rollout.current);
      rollout.current = retry;
      rollout.parallel.unshift(...additional);
      delete rollout.failedWorker;
      rollout.failedParallel = [];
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
function insideWindow(window: Rollout["window"], now: Date) {
  if (!window) return true;
  const time = now.toISOString().slice(11, 16);
  const { start, end } = window;
  return start < end
    ? time >= start && time < end
    : time >= start || time < end;
}

export async function requestWorkerRollback(
  db: DB,
  keyFile: string,
  body: unknown,
  actor: string,
) {
  const input = z
    .strictObject({
      worker: z.uuid(),
      manifest: releaseEnvelope.optional(),
      releaseId: z.uuid().optional(),
      window: workerRolloutPolicy.shape.window,
    })
    .refine((value) => !!value.manifest !== !!value.releaseId)
    .parse(body);
  const raw =
    input.manifest ??
    (
      await db.pool.query("SELECT value FROM scheduler_state WHERE key=$1", [
        catalogPrefix + input.releaseId,
      ])
    ).rows[0]?.value;
  if (!raw) throw conflict("Selected release is unavailable");
  const release = verifyReleaseSignature(raw, await readFile(keyFile, "utf8"));
  if (
    !release.document.build ||
    !release.document.artifactBytes ||
    release.document.build.architecture !== release.document.architecture
  )
    throw conflict("Rollback requires a signed native release");
  return transaction(db, async (c) => {
    const old = await load(c);
    if (old?.current || old?.parallel.length || old?.status === "running")
      throw conflict("Finish or cancel the current rollout first");
    const worker = (
      await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [
        input.worker,
      ])
    ).rows[0];
    const installed = worker?.agent_state?.installedRelease;
    if (
      !worker ||
      !["active", "standby"].includes(worker.state) ||
      worker.agent_state?.scheduling !== "enabled" ||
      worker.agent_state?.upgradeReady !== true ||
      worker.agent_state?.rollbackReady !== true ||
      !installed ||
      installed.pending === true ||
      installed.id === release.document.id ||
      installed.sequence <= release.document.sequence ||
      worker.capabilities?.architecture !== release.document.architecture
    )
      throw conflict(
        "Choose a rollback-ready worker and a compatible older release",
      );
    const lastInstalled = (
      await c.query("SELECT value FROM scheduler_state WHERE key=$1", [
        "worker-installed-release:" + input.worker,
      ])
    ).rows[0]?.value;
    if (
      lastInstalled?.id === installed.id &&
      lastInstalled.sequence <= release.document.sequence
    )
      throw conflict(
        "Rollback target must be older than the installed release",
      );
    const revoked = await c.query(
      "SELECT 1 FROM scheduler_state WHERE key=$1",
      ["worker-release-revoked:" + release.document.id],
    );
    if (revoked.rowCount) throw conflict("Rollback release has been revoked");
    const rollout: Rollout = {
      manifests: [release],
      workers: [input.worker],
      window: input.window,
      concurrency: 1,
      drainMinutes: 30,
      status: "running",
      finished: [],
      parallel: [],
      failedParallel: [],
      rollbackFrom: installed.id,
      approvalSequence: Math.max(
        installed.sequence,
        old?.approvalSequence ?? old?.manifests[0].document.sequence ?? 0,
      ),
    };
    await save(c, rollout);
    await audit(c, actor, "worker.rollback.requested", input.worker, {
      from: installed.id,
      release: release.document.id,
    });
    return rollout;
  });
}

export async function advanceWorkerRollout(
  db: DB,
  crypt: ReturnType<typeof cipher>,
  offline: number,
  now = new Date(),
) {
  await transaction(db, async (c) => {
    const rollout = await load(c);
    if (!rollout) return;
    const active = [
      ...(rollout.current ? [rollout.current] : []),
      ...rollout.parallel,
    ];
    if (!active.length && rollout.status !== "running") return;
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
    const advance = async (
      id: string,
      current?: z.infer<typeof attemptSchema>,
    ) => {
      const removeAttempt = () => {
        if (current) active.splice(active.indexOf(current), 1);
      };
      const worker = (
        await c.query("SELECT * FROM servers WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      const release = rollout.manifests.find(
        (m) => m.document.architecture === worker?.capabilities?.architecture,
      );
      const fail = async (reason: string) => {
        if (!rollout.failure) {
          rollout.failure = reason;
        }
        if (current) {
          if (rollout.failedWorker) rollout.failedParallel.push(current);
          else rollout.failedWorker = current;
        }
        if (rollout.status !== "cancelled" && rollout.status !== "revoked")
          rollout.status = "paused";
        removeAttempt();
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
          const resumeCommand = await enqueue(c, crypt, id, worker.generation, {
            type: "RESUME",
          });
          await c.query(
            `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
            [
              "worker-installed-release:" + id,
              JSON.stringify({
                id: release.document.id,
                sequence: release.document.sequence,
              }),
            ],
          );
          rollout.finished.push(id);
          removeAttempt();
          await audit(c, "scheduler", "worker.rollout.completed_worker", id, {
            release: release.document.id,
            commit: installed.commit,
            version: installed.version,
            artifactSha256: release.document.sha256,
            sequence: release.document.sequence,
            installedSequence: installed.sequence,
            generation: current.generation,
            command: current.command,
            resumeCommand,
            restoredState: current.original,
            ...(rollout.rollbackFrom && { rollbackFrom: rollout.rollbackFrom }),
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
          removeAttempt();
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
          ...(rollout.rollbackFrom && { rollbackFrom: rollout.rollbackFrom }),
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
        if (
          installed?.id === release.document.id &&
          installed.pending !== true
        ) {
          rollout.finished.push(id);
          return;
        }
        if (
          rollout.rollbackFrom &&
          (worker.agent_state?.rollbackReady !== true ||
            installed?.id !== rollout.rollbackFrom ||
            installed.pending === true ||
            installed.sequence <= release.document.sequence)
        )
          return fail("Rollback requires the expected committed newer release");
        if (
          !rollout.rollbackFrom &&
          installed?.sequence >= release.document.sequence
        )
          return fail(
            "Target has already installed this sequence or a newer one",
          );
        active.push({
          id,
          generation: worker.generation,
          original: worker.state,
          deadline: Date.now() + rollout.drainMinutes * 60_000,
        });
        await c.query("UPDATE servers SET state='draining' WHERE id=$1", [id]);
        await enqueue(c, crypt, id, worker.generation, { type: "DRAIN" });
        await audit(c, "scheduler", "worker.rollout.draining", id, {
          release: release.document.id,
        });
      }
    };
    for (const attempt of [...active]) await advance(attempt.id, attempt);
    if (rollout.status === "running" && insideWindow(rollout.window, now)) {
      // Keep the first worker as a canary even when the requested concurrency is higher.
      const limit = rollout.finished.includes(rollout.workers[0]!)
        ? rollout.concurrency
        : 1;
      for (const id of rollout.workers) {
        if (active.length >= limit || rollout.status !== "running") break;
        if (
          !rollout.finished.includes(id) &&
          !active.some((item) => item.id === id)
        )
          await advance(id);
      }
    }
    rollout.current = active[0];
    rollout.parallel = active.slice(1);
    if (
      rollout.status === "running" &&
      rollout.finished.length === rollout.workers.length
    )
      rollout.status = "completed";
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
