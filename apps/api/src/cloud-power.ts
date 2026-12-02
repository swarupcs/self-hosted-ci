import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { pendingSwitchStates } from "@self-hosted-ci/shared";
import type { Environment } from "./config.js";
import { audit } from "./queue.js";
import { readSettings, workerHealth } from "./scheduler.js";

export const autoscaleWorkerKey = "ci-autoscale-worker:";
const instanceMap = z
  .record(z.uuid(), z.number().int().positive())
  .refine(
    (map) =>
      Object.keys(map).length <= 20 &&
      new Set(Object.values(map)).size === Object.keys(map).length,
  );
const instance = z.object({
  id: z.number().int().positive(),
  status: z.string(),
  tags: z.array(z.string()),
});
const intent = z.object({
  state: z.enum(["cloud-starting", "cloud-stopping"]),
  changedAt: z.iso.datetime(),
  attempts: z.number().int().nonnegative().default(0),
  lastAttempt: z.iso.datetime().optional(),
});
export function cloudPowerSettings(env: Environment) {
  return env.CI_LINODE_INSTANCES && env.CI_LINODE_TOKEN
    ? {
        instances: instanceMap.parse(JSON.parse(env.CI_LINODE_INSTANCES)),
        token: env.CI_LINODE_TOKEN,
      }
    : undefined;
}

export async function reconcileCloudPower(
  db: DB,
  env: Environment,
  transport = fetch,
) {
  const setup = cloudPowerSettings(env);
  if (!setup) return;
  const policy = z
    .object({
      apply: z.literal(true),
      hourlyBudgetCents: z.number().int().positive(),
      workerHourlyCents: z.record(z.uuid(), z.number().int().positive()),
    })
    .safeParse(JSON.parse(env.CI_AUTOSCALE ?? "null")).data;
  await transaction(db, async (c) => {
    if (
      !(await c.query("SELECT pg_try_advisory_xact_lock(3458101) AS locked"))
        .rows[0].locked
    )
      return;
    const settings = readSettings(
      (
        await c.query(
          "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
        )
      ).rows[0]?.value,
    );
    const row = (
      await c.query(
        `SELECT s.*,p.key,p.value,
        EXISTS(SELECT 1 FROM job_reservations WHERE server_id=s.id) AS reserved,
        EXISTS(SELECT 1 FROM runner_instances WHERE server_id=s.id AND state NOT IN ('destroyed','failed')) AS runners,
        EXISTS(SELECT 1 FROM server_switch_operations WHERE state=ANY($3::text[]) AND (source_id=s.id OR target_id=s.id)) AS switching
      FROM scheduler_state p JOIN servers s ON p.key=$1::text||s.id::text
      WHERE s.id=ANY($2::uuid[]) AND s.mode='dedicated' AND s.state='paused'
        AND p.value->>'state' IN ('cloud-starting','cloud-stopping')
      ORDER BY p.updated_at LIMIT 1 FOR UPDATE OF s,p`,
        [autoscaleWorkerKey, Object.keys(setup.instances), pendingSwitchStates],
      )
    ).rows[0];
    if (!row) return;
    // Rotate pending rows through the bounded poll even when the provider is unavailable.
    await c.query("UPDATE scheduler_state SET updated_at=now() WHERE key=$1", [
      row.key,
    ]);
    if (
      row.switching ||
      row.reserved ||
      row.runners ||
      !row.credential_hash ||
      row.id === settings.activeServerId ||
      row.id === settings.failover.fallbackServerId
    )
      return;
    const request = intent.parse(row.value);
    const id = setup.instances[row.id]!;
    const url = `https://api.linode.com/v4/linode/instances/${id}`;
    const send = (path = "", method = "GET") =>
      transport(url + path, {
        method,
        redirect: "error",
        headers: { Authorization: `Bearer ${setup.token}` },
        signal: AbortSignal.timeout(8000),
      }).catch(() => undefined);
    const reply = await send();
    if (!reply?.ok) return;
    const actual = instance.safeParse(
      await reply.json().catch(() => undefined),
    ).data;
    if (
      !actual ||
      actual.id !== id ||
      !actual.tags.includes(`ci-spare-${row.id}`)
    )
      return;

    const boot = request.state === "cloud-starting";
    const now = new Date().toISOString();
    if (
      (!boot && actual.status === "offline") ||
      (boot &&
        actual.status === "running" &&
        row.heartbeat_at?.getTime() > Date.parse(request.changedAt) &&
        !workerHealth(row, env.AGENT_OFFLINE_THRESHOLD_SECONDS).issues.length)
    ) {
      await c.query(
        "UPDATE scheduler_state SET value=$2,updated_at=now() WHERE key=$1",
        [row.key, { state: "paused", changedAt: now }],
      );
      await audit(
        c,
        "scheduler",
        `autoscaling.cloud.${boot ? "ready" : "offline"}`,
        row.id,
        { provider: "linode" },
      );
      return;
    }
    // A paused policy can observe the completion of an existing request. It cannot send another.
    if (
      !policy ||
      settings.paused ||
      settings.mode !== "automatic" ||
      actual.status !== (boot ? "offline" : "running") ||
      request.attempts >= 3 ||
      (request.lastAttempt &&
        Date.now() - Date.parse(request.lastAttempt) < 300_000)
    )
      return;
    if (boot) {
      if (!policy.workerHourlyCents[row.id]) return;
      const priced = (
        await c.query(
          `SELECT s.id FROM servers s LEFT JOIN scheduler_state p ON p.key=$1::text||s.id::text
         WHERE s.state IN ('active','standby','draining') OR
          (s.state='paused' AND p.value->>'state' IN ('cloud-starting','cloud-stopping'))`,
          [autoscaleWorkerKey],
        )
      ).rows;
      const total = priced.reduce(
        (sum, { id }) => sum + (policy.workerHourlyCents[id] ?? 0),
        0,
      );
      if (total > policy.hourlyBudgetCents) return;
    }
    // The paused worker and intent were committed before calling the provider.
    const result = await send(boot ? "/boot" : "/shutdown", "POST");
    await c.query(
      "UPDATE scheduler_state SET value=$2,updated_at=now() WHERE key=$1",
      [
        row.key,
        { ...request, attempts: request.attempts + 1, lastAttempt: now },
      ],
    );
    await audit(
      c,
      "scheduler",
      `autoscaling.cloud.${boot ? "boot" : "shutdown"}`,
      row.id,
      { provider: "linode", accepted: result?.ok === true },
    );
  });
}
