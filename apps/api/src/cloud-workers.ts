import { createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  compatible,
  selectCandidates,
  image,
  serverConfigSchema,
  pendingSwitchStates,
  type SchedulerSettings,
} from "@self-hosted-ci/shared";
import type { Environment } from "./config.js";
import { conflict, HttpError, notFound } from "./errors.js";
import { audit } from "./queue.js";
import { recentAuth } from "./routes/auth.js";
import { readSettings } from "./scheduler.js";
import {
  loadAutoscaleJobs,
  parseAutoscaling,
  type ScaleDemandJob,
} from "./autoscaling-policy.js";
import { autoscaleWorkerKey, cloudPowerSettings } from "./cloud-power.js";

export const cloudWorkerKey = "ci-managed-worker:";
const prefix = cloudWorkerKey;
const slug = z.string().regex(/^[a-z0-9-]{1,64}$/);
const providerId = z.number().int().positive();
const template = z.strictObject({
  account: z.uuid().transform((id) => id.toLowerCase()),
  region: slug,
  type: slug,
  image: z.string().regex(/^private\/[0-9]{1,18}$/),
  firewall: providerId,
  sshPublicKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/),
  maximumWorkers: z.number().int().min(1).max(10),
  maximumHourlyMicros: z.number().int().min(10).max(10_000_000),
});
const identity = template
  .pick({
    account: true,
    region: true,
    type: true,
    image: true,
    firewall: true,
  })
  .strip();
const demandConfig = z.strictObject({
  workerId: z.uuid(),
  repositoryIds: z
    .array(z.string().regex(/^[1-9][0-9]{0,17}$/))
    .min(1)
    .max(20),
  profile: slug,
  architecture: z.enum(["amd64", "arm64"]),
  image,
});
type DemandConfig = z.infer<typeof demandConfig>;
const operation = identity.extend({
  request: z.uuid(),
  templateHash: z.string(),
  hourlyLimit: z.number().int().positive(),
  state: z.enum([
    "requested",
    "submitted",
    "booting",
    "ready",
    "retiring",
    "retired",
    "cancelled",
  ]),
  instanceId: providerId.optional(),
  issue: z.string().optional(),
  demand: z
    .object({
      jobId: z.string().regex(/^[1-9][0-9]{0,18}$/),
      routingLabel: slug,
      reviewHash: z.string(),
    })
    .optional(),
});
type Operation = z.infer<typeof operation>;
type Provider = ReturnType<typeof client>;

const instance = z.object({
  id: providerId,
  label: z.string(),
  tags: z.array(z.string()),
  type: slug,
  region: slug,
  image: z.string(),
  status: z.string(),
  interface_generation: z.literal("legacy_config"),
  disk_encryption: z.literal("enabled"),
});
const firewall = z.object({
  id: providerId,
  status: z.literal("enabled"),
  rules: z.object({ inbound_policy: z.literal("DROP") }),
});
const planPrice = z.object({
  id: slug,
  vcpus: z.number().int().positive().optional(),
  memory: z.number().int().positive().optional(),
  disk: z.number().int().positive().optional(),
  price: z.object({ hourly: z.number().positive() }),
  region_prices: z.array(z.object({ id: slug, hourly: z.number().positive() })),
});
const providerAccount = z.object({
  euuid: z.uuid().transform((id) => id.toLowerCase()),
});
const backupsOff = z.object({ backups_enabled: z.literal(false) });

function setup(env: Environment) {
  if (!env.CI_LINODE_PROVISION || !env.CI_LINODE_PROVISION_TOKEN) return;
  try {
    const plan = template.parse(JSON.parse(env.CI_LINODE_PROVISION));
    return {
      plan,
      token: env.CI_LINODE_PROVISION_TOKEN,
      hash: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
    };
  } catch {
    throw new HttpError(
      503,
      "Review the protected CI_LINODE_PROVISION template",
    );
  }
}

function client(token: string, transport: typeof fetch) {
  return async (
    path: string,
    method = "GET",
    body?: object,
    filter?: object,
  ) => {
    try {
      return await transport("https://api.linode.com/v4" + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: "Bearer " + token,
          ...(body && { "Content-Type": "application/json" }),
          ...(filter && { "X-Filter": JSON.stringify(filter) }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      // The provider may have handled a write before the response was lost.
      return undefined;
    }
  };
}

async function data(response: Response | undefined) {
  return response?.ok ? response.json().catch(() => undefined) : undefined;
}

const label = (op: Operation) => "ci-worker-" + op.request;
const tag = (op: Operation) => "ci-managed-" + op.request;

function owned(raw: unknown, op: Operation) {
  const parsed = instance.safeParse(raw).data;
  return parsed &&
    (!op.instanceId || parsed.id === op.instanceId) &&
    parsed.label === label(op) &&
    parsed.tags.includes(tag(op)) &&
    parsed.type === op.type &&
    parsed.region === op.region &&
    parsed.image === op.image
    ? parsed
    : undefined;
}

export async function tryLockCloudWorkers(c: PoolClient) {
  return (
    (
      await c.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(3458102) AS locked",
      )
    ).rows[0]?.locked === true
  );
}

async function lock(c: PoolClient) {
  await c.query("SELECT pg_advisory_xact_lock(3458102)");
}

async function save(c: PoolClient, id: string, op: Operation) {
  await c.query(
    `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
    [prefix + id, op],
  );
}

async function server(c: PoolClient, id: string) {
  return (
    await c.query(
      `SELECT s.id,s.name,s.priority,s.configuration,s.state,s.mode,s.credential_hash,s.heartbeat_at,
       EXISTS(SELECT 1 FROM job_reservations WHERE server_id=s.id) AS reserved,
       EXISTS(SELECT 1 FROM runner_instances WHERE server_id=s.id AND state NOT IN ('destroyed','failed')) AS runners,
       EXISTS(SELECT 1 FROM server_credentials WHERE server_id=s.id) AS credentials,
       EXISTS(SELECT 1 FROM server_switch_operations WHERE state=ANY($2::text[]) AND (source_id=s.id OR target_id=s.id)) AS switching
     FROM servers s WHERE s.id=$1 FOR UPDATE OF s`,
      [id, pendingSwitchStates],
    )
  ).rows[0];
}

function fresh(worker: Awaited<ReturnType<typeof server>>) {
  return (
    worker?.mode === "dedicated" &&
    worker.state === "standby" &&
    !worker.credential_hash &&
    !worker.heartbeat_at &&
    !worker.credentials &&
    !worker.switching &&
    !worker.reserved &&
    !worker.runners
  );
}

async function safeToRetire(c: PoolClient, id: string) {
  const settings = readSettings(
    (
      await c.query(
        "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
      )
    ).rows[0]?.value,
  );
  const worker = await server(c, id);
  return (
    worker?.mode === "dedicated" &&
    worker.state === "decommissioned" &&
    !worker.credential_hash &&
    !worker.credentials &&
    !worker.switching &&
    !worker.reserved &&
    !worker.runners &&
    id !== settings.activeServerId &&
    id !== settings.failover.fallbackServerId
  );
}

async function newRequest(
  c: PoolClient,
  configured: NonNullable<ReturnType<typeof setup>>,
) {
  const { plan } = configured;
  const hourlyLimit = Math.floor(
    plan.maximumHourlyMicros / plan.maximumWorkers,
  );
  const used = (
    await c.query<{ count: number; hourly: string }>(
      `SELECT count(*)::int AS count,coalesce(sum((value->>'hourlyLimit')::bigint),0)::text AS hourly
       FROM scheduler_state WHERE key LIKE $1 AND value->>'state' NOT IN ('retired','cancelled')`,
      [prefix + "%"],
    )
  ).rows[0]!;
  if (
    used.count >= plan.maximumWorkers ||
    Number(used.hourly) + hourlyLimit > plan.maximumHourlyMicros
  )
    return;
  return {
    ...identity.parse(plan),
    request: randomUUID(),
    templateHash: configured.hash,
    hourlyLimit,
    state: "requested" as const,
  };
}

export function cloudDemandConfig(env: Environment) {
  if (
    !env.CI_LINODE_DEMAND ||
    !env.CI_LINODE_PROVISION ||
    !env.CI_LINODE_PROVISION_TOKEN
  )
    return;
  try {
    return demandConfig.parse(JSON.parse(env.CI_LINODE_DEMAND));
  } catch {
    return undefined;
  }
}

const hashDemand = (review: DemandConfig) =>
  createHash("sha256").update(JSON.stringify(review)).digest("hex");

type DemandCapacity = {
  reserveCpu: number;
  reserveMemoryMb: number;
  minimumFreeDiskGb: number;
  cpu: number;
  memoryMb: number;
  diskGb: number;
};

async function reviewedCapacity(
  c: PoolClient,
  review: DemandConfig,
  worker: Awaited<ReturnType<typeof server>>,
): Promise<DemandCapacity | undefined> {
  const configuration = serverConfigSchema.safeParse(
    worker?.configuration,
  ).data;
  if (!configuration) return;
  const {
    rows: [p],
  } = await c.query<{ cpu: number; memory_mb: number; disk_gb: number }>(
    "SELECT cpu,memory_mb,disk_gb FROM runner_profiles WHERE name=$1 AND architecture=$2 AND image=$3 AND approved FOR SHARE",
    [review.profile, review.architecture, review.image],
  );
  if (!p) return;
  const { reserveCpu, reserveMemoryMb, minimumFreeDiskGb } = configuration;
  return {
    reserveCpu,
    reserveMemoryMb,
    minimumFreeDiskGb,
    cpu: p.cpu,
    memoryMb: p.memory_mb,
    diskGb: p.disk_gb,
  };
}

function matchesDemand(
  review: DemandConfig,
  settings: SchedulerSettings,
  worker: Awaited<ReturnType<typeof server>>,
  candidate: ScaleDemandJob,
  instance: string,
  activePollSeconds: number,
) {
  const { job, policy } = candidate;
  return (
    Date.now() - job.refreshed_at.getTime() <=
      Math.max(120, activePollSeconds * 3) * 1000 &&
    review.repositoryIds.includes(job.repo_id) &&
    job.metadata.visibility === "private" &&
    job.metadata.private === true &&
    job.metadata.installed === true &&
    (!policy.profile || policy.profile === review.profile) &&
    compatible(job.labels, review.profile, review.architecture, instance) &&
    !!selectCandidates(settings, policy, [
      {
        id: worker.id,
        name: worker.name,
        priority: worker.priority,
        state: worker.state,
        architecture: review.architecture,
        healthy: true,
        load: 0,
      },
    ]).servers.length
  );
}

/** Called with the cloud advisory lock and scheduler settings row already locked. */
export async function requestCloudForDemand(
  c: PoolClient,
  env: Environment,
  review: DemandConfig,
  settings: SchedulerSettings,
  jobs: ScaleDemandJob[],
  instance: string,
  hourlyCents: number,
  scaling: NonNullable<ReturnType<typeof parseAutoscaling>>,
) {
  const configured = setup(env);
  if (!configured || cloudPowerSettings(env)?.instances[review.workerId])
    return;
  const worker = await server(c, review.workerId);
  if (
    !fresh(worker) ||
    review.workerId === settings.activeServerId ||
    review.workerId === settings.failover.fallbackServerId
  )
    return;
  const pending = (
    await c.query(
      `SELECT 1 FROM scheduler_state s JOIN servers w ON s.key=$1||w.id::text
     WHERE w.id=$2 OR s.value->>'state' IN ('requested','submitted','booting')
       OR (s.value->>'state'='ready' AND w.credential_hash IS NULL) LIMIT 1`,
      [prefix, review.workerId],
    )
  ).rowCount;
  if (pending || !(await reviewedCapacity(c, review, worker))) return;
  if (
    (
      await c.query(
        "SELECT 1 FROM server_switch_operations WHERE state=ANY($1::text[]) LIMIT 1",
        [pendingSwitchStates],
      )
    ).rowCount
  )
    return;
  const candidate = jobs.find((job) =>
    matchesDemand(
      review,
      settings,
      worker,
      job,
      instance,
      env.GITHUB_ACTIVE_POLL_SECONDS,
    ),
  );
  if (!candidate) return;
  const op = await newRequest(c, configured);
  const rate = scaling.workerHourlyCents[review.workerId];
  if (
    !op ||
    !rate ||
    rate < Math.ceil(op.hourlyLimit / 10_000) ||
    hourlyCents + rate > scaling.hourlyBudgetCents
  )
    return;
  if (scaling.apply) {
    await save(c, review.workerId, {
      ...op,
      demand: {
        jobId: candidate.job.id,
        routingLabel: instance,
        reviewHash: hashDemand(review),
      },
    });
    await audit(
      c,
      "scheduler",
      "cloud.worker.demand-requested",
      review.workerId,
      { jobId: candidate.job.id, repositoryId: candidate.job.repo_id },
    );
  }
  return { name: worker.name as string };
}

async function validateDemand(
  c: PoolClient,
  env: Environment,
  op: Operation,
  id: string,
  routingLabel: string | undefined,
  lockJob = false,
): Promise<DemandCapacity | undefined> {
  const review = cloudDemandConfig(env);
  const scaling = parseAutoscaling(env.CI_AUTOSCALE);
  const demand = op.demand;
  if (
    !demand ||
    !review ||
    !scaling?.apply ||
    id !== review.workerId ||
    routingLabel !== demand.routingLabel ||
    demand.reviewHash !== hashDemand(review) ||
    cloudPowerSettings(env)?.instances[id]
  )
    return;
  const settings = readSettings(
    (
      await c.query(
        "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
      )
    ).rows[0]?.value,
  );
  if (
    settings.paused ||
    settings.mode !== "automatic" ||
    id === settings.activeServerId ||
    id === settings.failover.fallbackServerId
  )
    return;
  const worker = await server(c, id);
  if (!fresh(worker)) return;
  const {
    rows: [limits],
  } = await c.query<{ reserved: number; switching: boolean }>(
    `SELECT (SELECT count(*)::int FROM job_reservations) AS reserved,
      EXISTS(SELECT 1 FROM server_switch_operations WHERE state=ANY($1::text[])) AS switching`,
    [pendingSwitchStates],
  );
  if (!limits || limits.switching || limits.reserved >= settings.maximum)
    return;
  const rate = scaling.workerHourlyCents[id] ?? 0;
  const priced = (
    await c.query<{ id: string }>(
      `SELECT w.id FROM servers w LEFT JOIN scheduler_state s ON s.key=$1||w.id::text
     LEFT JOIN scheduler_state p ON p.key=$3||w.id::text
     WHERE w.id<>$2 AND (w.state IN ('active','standby','draining') OR
       s.value->>'state' IN ('cloud-starting','cloud-stopping') OR
       p.value->>'state' NOT IN ('cancelled','retired'))`,
      [autoscaleWorkerKey, id, prefix],
    )
  ).rows;
  const fleetCents = priced.reduce(
    (sum, worker) => sum + (scaling.workerHourlyCents[worker.id] ?? 0),
    0,
  );
  if (
    rate < Math.ceil(op.hourlyLimit / 10_000) ||
    fleetCents + rate > scaling.hourlyBudgetCents
  )
    return;
  const jobs = await loadAutoscaleJobs(
    c,
    settings,
    scaling.waitSeconds,
    demand.routingLabel,
    demand.jobId,
    lockJob,
  );
  if (
    !jobs.some((candidate) =>
      matchesDemand(
        review,
        settings,
        worker,
        candidate,
        demand.routingLabel,
        env.GITHUB_ACTIVE_POLL_SECONDS,
      ),
    )
  )
    return;
  return reviewedCapacity(c, review, worker);
}

function summary(op: Operation | undefined) {
  if (!op) return null;
  return {
    state: op.state,
    instanceId: op.instanceId,
    label: label(op),
    region: op.region,
    type: op.type,
    image: op.image,
    firewall: op.firewall,
    hourlyLimit: op.hourlyLimit,
    issue: op.issue,
    triggeredByQueue: !!op.demand,
  };
}

export function cloudWorkerRoutes(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/servers/:id/cloud-worker", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const row = (
      await db.pool.query(
        `SELECT s.mode,s.state,s.credential_hash IS NOT NULL OR s.heartbeat_at IS NOT NULL AS enrolled,p.value
       FROM servers s LEFT JOIN scheduler_state p ON p.key=$2 WHERE s.id=$1`,
        [id, prefix + id],
      )
    ).rows[0];
    if (!row) throw notFound("Unknown server");
    const configured = setup(env);
    const stored = row.value ? operation.parse(row.value) : undefined;
    const plan = configured?.plan;
    res.json({
      enabled: !!plan,
      planHash: configured?.hash,
      eligible:
        row.mode === "dedicated" && row.state === "standby" && !row.enrolled,
      plan: plan
        ? {
            region: plan.region,
            type: plan.type,
            image: plan.image,
            firewall: plan.firewall,
            hourlyLimit: Math.floor(
              plan.maximumHourlyMicros / plan.maximumWorkers,
            ),
          }
        : null,
      operation: summary(stored),
    });
  });
  router.post(
    "/servers/:id/cloud-worker",
    recentAuth(env),
    async (req, res) => {
      const id = z.uuid().parse(req.params.id);
      const input = z
        .strictObject({
          action: z.enum(["create", "retire", "cancel"]),
          confirmation: z.string().min(1).max(80),
          planHash: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .parse(req.body);
      const configured = setup(env);
      if (!configured)
        throw new HttpError(503, "Managed Linode provisioning is disabled");
      const result = await transaction(db, async (c) => {
        await lock(c);
        if (input.action === "retire" && !(await safeToRetire(c, id)))
          throw conflict(
            "Decommission the dedicated worker and confirm all runner and reservation cleanup first",
          );
        const worker = await server(c, id);
        if (!worker) throw notFound("Unknown server");
        if (input.confirmation !== worker.name)
          throw conflict("Confirm the exact server name");
        const row = (
          await c.query("SELECT value FROM scheduler_state WHERE key=$1", [
            prefix + id,
          ])
        ).rows[0];
        let op = row ? operation.parse(row.value) : undefined;
        if (input.action === "create") {
          if (input.planHash !== configured.hash)
            throw conflict(
              "The reviewed plan is stale. Refresh and review the current plan.",
            );
          if (op && op.state !== "cancelled")
            throw conflict("This server already has a cloud lifecycle record");
          if (!fresh(worker))
            throw conflict("Use a newly added, unenrolled dedicated worker");
          op = await newRequest(c, configured);
          if (!op)
            throw conflict(
              "The managed worker count or hourly compute budget is exhausted",
            );
        } else {
          if (!op || op.account !== configured.plan.account)
            throw conflict(
              "No operation belongs to the configured cloud account",
            );
          if (input.action === "cancel" && op.state === "requested")
            op = { ...op, state: "cancelled", issue: undefined };
          else if (
            input.action === "retire" &&
            op.instanceId &&
            ["ready", "booting"].includes(op.state)
          )
            op = { ...op, state: "retiring", issue: undefined };
          else
            throw conflict(
              "The current cloud operation cannot be changed this way",
            );
        }
        await save(c, id, op);
        await audit(
          c,
          res.locals.session.userId,
          "cloud.worker." + input.action,
          id,
          { request: op.request },
        );
        return summary(op);
      });
      res.status(202).json(result);
    },
  );
  return router;
}

async function launchChecks(
  api: Provider,
  op: Operation,
  capacity?: DemandCapacity,
) {
  const [account, plan, settings, rules] = await Promise.all([
    api("/account").then(data),
    api("/linode/types/" + op.type).then(data),
    api("/account/settings").then(data),
    api("/networking/firewalls/" + op.firewall).then(data),
  ]);
  if (providerAccount.safeParse(account).data?.euuid !== op.account)
    return "Verify the Linode account ID and provisioning credential";
  if (!backupsOff.safeParse(settings).success)
    return "The Linode account must report automatic backups disabled";
  const entry = planPrice.safeParse(plan).data;
  const price =
    entry?.region_prices.find(({ id }) => id === op.region)?.hourly ??
    entry?.price.hourly;
  if (
    !entry ||
    entry.id !== op.type ||
    !price ||
    Math.ceil(price * 1_000_000) > op.hourlyLimit
  )
    return "The advertised hourly compute price is unavailable or above the approved limit";
  if (
    capacity &&
    (!entry.vcpus ||
      !entry.memory ||
      !entry.disk ||
      entry.vcpus - capacity.reserveCpu <
        (entry.vcpus <= 2 ? Math.min(capacity.cpu, 1.5) : capacity.cpu) ||
      entry.memory - capacity.reserveMemoryMb < capacity.memoryMb ||
      entry.disk / 1024 - capacity.minimumFreeDiskGb < capacity.diskGb)
  )
    return "The provider plan lacks capacity for the reviewed runner profile and reserves";
  if (firewall.safeParse(rules).data?.id !== op.firewall)
    return "The reviewed Linode firewall must be enabled with a default DROP inbound policy";
}

export async function reconcileCloudWorkers(
  db: DB,
  env: Environment,
  transport = fetch,
  routingLabel?: string,
) {
  const configured = setup(env);
  if (!configured) return;
  const api = client(configured.token, transport);
  const create = await transaction(db, async (c) => {
    if (!(await tryLockCloudWorkers(c))) return;
    const row = (
      await c.query(
        `SELECT key,value FROM scheduler_state WHERE key LIKE $1 AND value->>'state' IN
       ('requested','submitted','booting','retiring') ORDER BY updated_at,key LIMIT 1`,
        [prefix + "%"],
      )
    ).rows[0];
    if (!row) return;
    const op = operation.parse(row.value);
    const id = row.key.slice(prefix.length) as string;
    const update = (patch: Partial<Operation>) =>
      save(c, id, { ...op, ...patch });
    if (op.account !== configured.plan.account) {
      await update({
        issue: "The current account differs from the approved account",
      });
      return;
    }
    if (op.state === "requested") {
      const capacity = op.demand
        ? await validateDemand(c, env, op, id, routingLabel)
        : undefined;
      if (op.demand && !capacity) {
        await update({
          issue:
            "The approved queue demand is no longer eligible. Review, cancel, or wait for the same job to become eligible again.",
        });
        return;
      }
      const issue =
        op.templateHash !== configured.hash
          ? "The provisioning template changed. Cancel and review a new request."
          : await launchChecks(api, op, capacity);
      if (issue || !fresh(await server(c, id))) {
        await update({
          issue: issue ?? "The worker entry has changed and is no longer fresh",
        });
        return;
      }
      if (
        op.demand &&
        !(await validateDemand(c, env, op, id, routingLabel, true))
      ) {
        await update({
          issue: "The triggering job changed while checking provider readiness",
        });
        return;
      }
      // Commit the submission intent before POST. Submitted operations never send another create request.
      await update({ state: "submitted", issue: undefined });
      await audit(c, "scheduler", "cloud.worker.submitted", id, {
        label: label(op),
      });
      return op;
    }
    if (
      providerAccount.safeParse(await data(await api("/account"))).data
        ?.euuid !== op.account
    ) {
      await update({
        issue: "Verify the Linode account ID and provisioning credential",
      });
      return;
    }
    if (op.state === "submitted") {
      const response = z
        .object({
          results: z.number().int().min(0).max(1),
          data: z.array(z.unknown()).max(1),
        })
        .safeParse(
          await data(
            await api("/linode/instances", "GET", undefined, {
              label: label(op),
            }),
          ),
        ).data;
      const actual =
        response?.results === 1 && response.data.length === 1
          ? owned(response.data[0], op)
          : undefined;
      await update(
        actual
          ? { state: "booting", instanceId: actual.id, issue: undefined }
          : {
              issue:
                "Awaiting a uniquely matching instance. Investigate the request in Linode before taking further action.",
            },
      );
      return;
    }
    if (!op.instanceId) return;
    const path = "/linode/instances/" + op.instanceId;
    const actual = owned(await data(await api(path)), op);
    if (!actual) {
      await update({
        issue:
          "Linode did not confirm the recorded instance and ownership markers",
      });
      return;
    }
    if (op.state === "booting") {
      const attached = z
        .object({ data: z.array(firewall).length(1), results: z.literal(1) })
        .safeParse(await data(await api(path + "/firewalls"))).data;
      if (attached?.data[0]?.id !== op.firewall) {
        await update({
          issue:
            "Awaiting the approved Linode firewall attachment. Boot was withheld.",
        });
      } else if (actual.status === "running") {
        await update({ state: "ready", issue: undefined });
        await audit(c, "scheduler", "cloud.worker.ready", id, {
          instanceId: actual.id,
        });
      } else if (actual.status === "offline" && fresh(await server(c, id))) {
        const reply = await api(path + "/boot", "POST");
        await update({
          issue: reply?.ok ? undefined : "Linode has not confirmed boot",
        });
      } else {
        await update({
          issue:
            "Awaiting offline deployment or verifying the worker is still unenrolled",
        });
      }
    } else if (op.state === "retiring") {
      if (!(await safeToRetire(c, id))) {
        await update({
          issue:
            "Retirement blocked by worker state, runner cleanup or scheduler placement",
        });
      } else if (actual.status === "running") {
        const reply = await api(path + "/shutdown", "POST");
        await update({
          issue: reply?.ok ? undefined : "Linode has not confirmed shutdown",
        });
      } else if (actual.status === "offline") {
        const reply = await api(path, "DELETE");
        await update(
          reply?.ok
            ? { state: "retired", issue: undefined }
            : {
                issue:
                  "Deletion was not confirmed. Verify the instance in Linode before releasing this capacity slot.",
              },
        );
        if (reply?.ok)
          await audit(c, "scheduler", "cloud.worker.retired", id, {
            instanceId: actual.id,
          });
      } else {
        await update({
          issue: "Awaiting confirmed provider shutdown before deletion",
        });
      }
    }
  });
  if (!create) return;
  const op = create;
  await api("/linode/instances", "POST", {
    label: label(op),
    tags: [tag(op)],
    region: op.region,
    type: op.type,
    image: op.image,
    firewall_id: op.firewall,
    interface_generation: "legacy_config",
    disk_encryption: "enabled",
    booted: false,
    backups_enabled: false,
    root_pass: "Aa1!" + randomBytes(48).toString("base64url"),
    authorized_keys: [configured.plan.sshPublicKey],
  });
}
