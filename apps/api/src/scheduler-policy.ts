import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import {
  policySchema,
  schedulerSettingsSchema,
  selectCandidates,
  type CandidateServer,
  type SchedulerSettings,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import { readSettings, workerHealth } from "./scheduler.js";
import { audit } from "./queue.js";
import { notifyQueue } from "./queue-signals.js";
import { conflict, notFound } from "./errors.js";
import { desiredRouting } from "./runner-routing.js";
import { privateAdmission } from "./repository-policy.js";
import { recentAuth } from "./routes/auth.js";
import type { Environment } from "./config.js";

export const schedulerChange = schedulerSettingsSchema
  .omit({ activeServerId: true })
  .extend({
    defaultProfile: schedulerSettingsSchema.shape.defaultProfile.unwrap(),
    failover: schedulerSettingsSchema.shape.failover.unwrap(),
    maxQueueAgeHours: schedulerSettingsSchema.shape.maxQueueAgeHours.unwrap(),
  })
  .partial()
  .strict();
type Change = z.infer<typeof schedulerChange>;
const requestSchema = z.strictObject({
  change: schedulerChange,
  expectedBefore: schedulerSettingsSchema,
  reason: z.string().trim().min(8).max(500),
});
export const schedulerProposalPrefix = "scheduler-proposal:";
type Proposal = {
  id: string;
  createdAt: string;
  proposer: string;
  reason: string;
  before: SchedulerSettings;
  after: SchedulerSettings;
  reverts?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  status: "pending" | "applied" | "rejected";
};

export async function lockScheduler(c: PoolClient) {
  const row = (
    await c.query(
      "SELECT value FROM system_settings WHERE key='scheduler' FOR UPDATE",
    )
  ).rows[0];
  return readSettings(row?.value);
}

export async function validateScheduler(
  c: PoolClient,
  current: SchedulerSettings,
  input: Change,
) {
  const next = schedulerSettingsSchema.parse({
    ...current,
    ...input,
    activeServerId: current.activeServerId,
  });
  if (next.placementStrategy === "priority") delete next.placementStrategy;
  if (next.failover.enabled) {
    const id = next.failover.fallbackServerId;
    if (!id) throw conflict("Select a fallback server to enable failover");
    if (id === next.activeServerId)
      throw conflict("The fallback server must differ from the active server");
    const fallback = (
      await c.query("SELECT state FROM servers WHERE id=$1 FOR SHARE", [id])
    ).rows[0];
    if (!fallback || ["revoked", "decommissioned"].includes(fallback.state))
      throw conflict("Fallback server is unavailable");
  }
  if (
    next.defaultProfile &&
    !(
      await c.query(
        "SELECT 1 FROM runner_profiles WHERE name=$1 AND approved FOR SHARE",
        [next.defaultProfile],
      )
    ).rowCount
  )
    throw conflict("Default profile must be an approved runner profile");
  return next;
}

export async function storeScheduler(
  c: PoolClient,
  next: SchedulerSettings,
  actor: string,
  detail: unknown,
) {
  await c.query("UPDATE system_settings SET value=$1 WHERE key='scheduler'", [
    JSON.stringify(next),
  ]);
  await audit(c, actor, "scheduling.updated", undefined, detail);
  await notifyQueue(c, "scheduler");
}

function desiredForRepository(
  policy: unknown,
  metadata: Record<string, unknown>,
  workflows: string[],
) {
  const ids = workflows.length ? workflows.map(Number) : [undefined];
  return ids.some(
    (id) => desiredRouting(policy, true, id, metadata) === "self-hosted",
  );
}

async function impact(
  c: PoolClient,
  env: Environment,
  before: SchedulerSettings,
  after: SchedulerSettings,
) {
  const [fleet, repositories] = await Promise.all([
    c.query(
      "SELECT * FROM servers WHERE state IN ('active','standby') ORDER BY priority,id",
    ),
    c.query(
      `SELECT r.id::text,r.name,r.policy,r.metadata,ARRAY(SELECT w.id::text FROM workflows w WHERE w.repo_id=r.id) AS workflows FROM repositories r WHERE ${privateAdmission} ORDER BY r.name,r.id`,
    ),
  ]);
  const candidates: CandidateServer[] = fleet.rows.map((row) => {
    const health = workerHealth(row, env.AGENT_OFFLINE_THRESHOLD_SECONDS);
    return {
      id: row.id,
      name: row.name,
      state: row.state,
      priority: row.priority,
      load: 0,
      architecture: health.capabilities?.architecture ?? null,
      healthy:
        health.issues.length === 0 &&
        (!row.agent_state?.scheduling ||
          row.agent_state.scheduling === "enabled"),
    };
  });
  const beforeWorkers = new Set<string>(),
    afterWorkers = new Set<string>();
  let beforeRepositories = 0,
    afterRepositories = 0,
    changed = 0;
  const examples = [];
  for (const row of repositories.rows) {
    const policy = policySchema.safeParse(row.policy).data;
    if (!policy?.trusted || !policy.enabled || policy.paused) continue;
    const workflowIds: string[] = row.workflows;
    if (!desiredForRepository(policy, row.metadata, workflowIds)) continue;
    const eligible = (settings: SchedulerSettings) =>
      settings.paused
        ? []
        : selectCandidates(settings, policy, candidates).servers;
    const a = eligible(before),
      b = eligible(after);
    if (a.length) beforeRepositories++;
    if (b.length) afterRepositories++;
    a.forEach((worker) => beforeWorkers.add(worker.name));
    b.forEach((worker) => afterWorkers.add(worker.name));
    if (isDeepStrictEqual(a.map((w) => w.id).sort(), b.map((w) => w.id).sort()))
      continue;
    changed++;
    if (examples.length < 100)
      examples.push({
        repository: row.name,
        before: a.map((w) => w.name),
        after: b.map((w) => w.name),
      });
  }
  return {
    beforeRepositories,
    afterRepositories,
    beforeWorkers: [...beforeWorkers],
    afterWorkers: [...afterWorkers],
    changed,
    examples,
  };
}

async function find(c: PoolClient, id: string) {
  const result = await c.query<{ value: Proposal }>(
    "SELECT value FROM system_settings WHERE key=$1 FOR UPDATE",
    [schedulerProposalPrefix + id],
  );
  if (!result.rows[0]) throw notFound("Scheduler proposal not found");
  return result.rows[0].value;
}

export function assertReview(
  proposal: Pick<Proposal, "status" | "proposer" | "before">,
  actor: string,
  current: SchedulerSettings,
  applying: boolean,
) {
  if (proposal.status !== "pending")
    throw conflict("The proposal has already been reviewed");
  if (proposal.proposer === actor && applying)
    throw conflict("A different administrator must approve this proposal");
  if (applying && !isDeepStrictEqual(current, proposal.before))
    throw conflict(
      "The scheduler policy changed since this proposal was created",
    );
}

async function propose(
  c: PoolClient,
  actor: string,
  reason: string,
  before: SchedulerSettings,
  after: SchedulerSettings,
  reverts?: string,
) {
  if (isDeepStrictEqual(before, after))
    throw conflict("The proposal has no policy changes");
  const proposal: Proposal = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    proposer: actor,
    reason,
    before,
    after,
    status: "pending",
    ...(reverts ? { reverts } : {}),
  };
  await c.query("INSERT INTO system_settings(key,value) VALUES($1,$2)", [
    schedulerProposalPrefix + proposal.id,
    JSON.stringify(proposal),
  ]);
  await audit(c, actor, "scheduling.proposed", proposal.id, {
    reason,
    reverts,
  });
  return proposal;
}

export function schedulerPolicyRoutes(
  db: DB,
  env: Environment,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  router.get("/planning/policies", async (req, res) => {
    const id = z.uuid().optional().parse(req.query.proposal);
    const [proposals, settings] = await Promise.all([
      db.pool.query(
        `SELECT value FROM system_settings WHERE key LIKE $1
         ORDER BY (key = $2) DESC NULLS LAST, coalesce(value->>'reviewedAt',value->>'createdAt') DESC,key LIMIT 100`,
        [
          schedulerProposalPrefix + "%",
          id ? schedulerProposalPrefix + id : null,
        ],
      ),
      db.pool.query("SELECT value FROM system_settings WHERE key='scheduler'"),
    ]);
    res.json({
      enforced: env.SCHEDULER_APPROVALS_REQUIRED,
      user: res.locals.session.userId,
      proposals: proposals.rows.map((row) => row.value),
      current: readSettings(settings.rows[0]?.value),
    });
  });
  router.post("/planning/policies/preview", async (req, res) => {
    const change = schedulerChange.parse(req.body);
    res.json(
      await transaction(db, async (c) => {
        const current = readSettings(
          (
            await c.query(
              "SELECT value FROM system_settings WHERE key='scheduler'",
            )
          ).rows[0]?.value,
        );
        const next = await validateScheduler(c, current, change);
        return {
          before: current,
          after: next,
          impact: await impact(c, env, current, next),
        };
      }),
    );
  });
  router.post("/planning/policies", recent, async (req, res) => {
    const { change, reason, expectedBefore } = requestSchema.parse(req.body);
    const proposal = await transaction(db, async (c) => {
      const before = await lockScheduler(c);
      if (!isDeepStrictEqual(before, expectedBefore))
        throw conflict(
          "The scheduler policy changed since the preview. Preview the change again",
        );
      return propose(
        c,
        res.locals.session.userId,
        reason,
        before,
        await validateScheduler(c, before, change),
      );
    });
    res.status(201).json(proposal);
  });
  router.post("/planning/policies/:id/review", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const { approve } = z
      .strictObject({ approve: z.boolean() })
      .parse(req.body);
    const actor: string = res.locals.session.userId;
    await transaction(db, async (c) => {
      const current = await lockScheduler(c);
      const proposal = await find(c, id);
      assertReview(proposal, actor, current, approve);
      if (approve) {
        const next = await validateScheduler(c, current, {
          ...proposal.after,
          placementStrategy: proposal.after.placementStrategy ?? "priority",
        });
        await storeScheduler(c, next, actor, {
          proposal: id,
          reverts: proposal.reverts,
        });
      }
      proposal.status = approve ? "applied" : "rejected";
      proposal.reviewedBy = actor;
      proposal.reviewedAt = new Date().toISOString();
      await c.query("UPDATE system_settings SET value=$2 WHERE key=$1", [
        schedulerProposalPrefix + id,
        JSON.stringify(proposal),
      ]);
      await audit(c, actor, `scheduling.${proposal.status}`, id);
    });
    res.sendStatus(204);
  });
  router.post("/planning/policies/:id/rollback", recent, async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    const { reason } = requestSchema.pick({ reason: true }).parse(req.body);
    const result = await transaction(db, async (c) => {
      const before = await lockScheduler(c);
      const previous = await find(c, id);
      if (
        previous.status !== "applied" ||
        !isDeepStrictEqual(before, previous.after)
      )
        throw conflict(
          "Only an applied proposal matching the current policy can be rolled back",
        );
      const after = await validateScheduler(c, before, {
        ...previous.before,
        placementStrategy: previous.before.placementStrategy ?? "priority",
      });
      return propose(c, res.locals.session.userId, reason, before, after, id);
    });
    res.status(201).json(result);
  });
  return router;
}
