import { publicActionReader } from "../public-action-content.js";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import { z } from "zod";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  policySchema,
  compatible,
  selectCandidates,
  repositoryEligibilityOverride,
  runnerRoutingOverride,
  type RepositoryPolicy,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import type { GitHubSync } from "../github.js";
import { inspectRunnerRouting, onboardingSnippet } from "../inventory.js";
import {
  canReviewPublicAction,
  inspectWorkflowActions,
  readActionContent,
  type ActionUsage,
} from "../workflow-actions.js";
import { audit } from "../queue.js";
import { conflict, notFound } from "../errors.js";
import type { Environment } from "../config.js";
import {
  desiredRouting,
  routingRequestKey,
  routingStateKey,
} from "../runner-routing.js";
import { notifyQueue } from "../queue-signals.js";
import {
  effectiveRepositoryPolicy,
  observedVisibility,
  invalidateRepositoryExecution,
  lockRepositoryPolicy,
  materializePolicy,
  readRepositorySettings,
  repositorySecurityInvalidated,
} from "../repository-policy.js";
import { recentAuth } from "./auth.js";
import { inspectRepositoryStack } from "../repository-stack.js";
import {
  inspectWorkflowDependencies,
  reviewedWorkflowCatalog,
} from "../workflow-dependencies.js";
import { readSettings, workerHealth } from "../scheduler.js";
import {
  migrationPreview,
  publishMigrationDraft,
} from "../workflow-migration.js";

const templateId = z.enum(["node", "monorepo", "playwright", "light"]);
const policyTemplates = {
  node: { maximum: 1, priority: "normal", provisionRetries: 2 },
  monorepo: { maximum: 1, priority: "normal", provisionRetries: 2 },
  playwright: { maximum: 1, priority: "normal", provisionRetries: 2 },
  light: { maximum: 1, priority: "low", provisionRetries: 1 },
} as const;
const templateInput = z.strictObject({ template: templateId });
const migrationInput = z.strictObject({
  workflowId: z.number().int().positive(),
  job: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,99}$/),
  profile: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,23}$/)
    .optional(),
  catalogUpgrade: z.literal(true).optional(),
});

function templateProposal(
  repo: {
    id: number;
    eligible: boolean;
    metadata: Record<string, unknown>;
    policy: unknown;
  },
  template: z.infer<typeof templateId>,
) {
  if (!repo.eligible || observedVisibility(repo) !== "private")
    throw conflict("Templates apply to eligible private repositories");
  const before = policySchema.safeParse(repo.policy);
  if (!before.success)
    throw conflict(
      "Review the existing repository policy before applying a template",
    );
  const after = policySchema.parse({
    ...before.data,
    ...policyTemplates[template],
    profile: template,
    runnerRouting: "self-hosted",
  });
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([before.data, after]))
    .digest("hex");
  return { before: before.data, after, fingerprint };
}

async function applyPolicy(
  c: PoolClient,
  id: number,
  p: RepositoryPolicy,
  actor: string,
  preferences?: Pick<RepositoryPolicy, "eligibilityOverride" | "runnerRouting">,
) {
  await lockRepositoryPolicy(c);
  const tx = ormFor(c),
    t = schema.repositories;
  const [r] = await tx
    .select({
      name: t.name,
      eligible: t.eligible,
      metadata: t.metadata,
      policy: t.policy,
    })
    .from(t)
    .where(eq(t.id, id))
    .for("update");
  if (!r) throw notFound("Unknown repository");
  const reasons = (r.metadata.eligibility ?? []) as string[];
  if (
    !r.eligible &&
    ((p.trusted && !r.policy.trusted) || (p.enabled && !r.policy.enabled))
  )
    throw conflict(
      `${r.name} is not eligible: ${reasons.join("; ") || "review discovery state"}`,
    );
  const servers = [p.serverId, p.fallbackServerId, ...p.serverIds].filter(
    (v): v is string => !!v,
  );
  if (servers.length) {
    const known = (
      await tx
        .select({ id: schema.servers.id })
        .from(schema.servers)
        .where(
          and(
            inArray(schema.servers.id, servers),
            notInArray(schema.servers.state, ["revoked", "decommissioned"]),
          ),
        )
    ).map((x) => x.id);
    if (servers.some((s) => !known.includes(s)))
      throw conflict("Policy references an unknown or retired server");
  }
  const previousRouting = policySchema.parse(r.policy);
  p = {
    ...p,
    eligibilityOverride:
      preferences?.eligibilityOverride ?? previousRouting.eligibilityOverride,
    publicTrust: previousRouting.publicTrust,
    runnerRouting: preferences?.runnerRouting ?? previousRouting.runnerRouting,
    workflowRouting: previousRouting.workflowRouting,
    priority: p.priority ?? previousRouting.priority,
    branchPriorities: p.branchPriorities ?? previousRouting.branchPriorities,
    workflowPriorities:
      p.workflowPriorities ?? previousRouting.workflowPriorities,
    jobPriorities: p.jobPriorities ?? previousRouting.jobPriorities,
    provisionRetries: p.provisionRetries ?? previousRouting.provisionRetries,
  };
  const materialized = preferences
    ? materializePolicy(
        { id, ...r, policy: p },
        await readRepositorySettings(tx),
      )
    : undefined;
  await tx
    .update(t)
    .set({
      ...materialized,
      policy: p,
      updatedAt: sql`now()`,
      nextPollAt: sql`now()`,
    })
    .where(eq(t.id, id));
  // Every policy change is kept for trust auditing.
  await tx
    .insert(schema.repositoryTrustHistory)
    .values({ repoId: id, policy: p });
  if (
    (previousRouting.trusted && !p.trusted) ||
    (previousRouting.enabled && !p.enabled) ||
    (r.eligible && materialized?.eligible === false)
  )
    await invalidateRepositoryExecution(c, id, repositorySecurityInvalidated);
  await notifyQueue(c, "inventory");
  await notifyQueue(c, "scheduler");
  const trustChanged = !!r.policy.trusted !== p.trusted;
  await audit(
    c,
    actor,
    trustChanged
      ? p.trusted
        ? "repository.trusted"
        : "repository.untrusted"
      : "repository.policy",
    String(id),
    p,
  );
}
async function queueRoutingReconciliation(
  c: PoolClient,
  id: number,
  actor: string,
) {
  const tx = ormFor(c);
  const t = schema.repositories;
  const updated = await tx
    .update(t)
    .set({ nextPollAt: sql`now()` })
    .where(eq(t.id, id))
    .returning({ id: t.id });
  if (!updated.length) throw notFound("Unknown repository");
  const value = randomUUID();
  await tx
    .insert(schema.githubSyncState)
    .values({ key: routingRequestKey(id), value })
    .onConflictDoUpdate({
      target: schema.githubSyncState.key,
      set: { value, updatedAt: sql`now()` },
    });
  await notifyQueue(c, "inventory");
  await audit(c, actor, "repository.routing.reconcile", String(id));
}

export function repositories(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  router.post("/repositories/:id/policy-template/preview", async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const { template } = templateInput.parse(req.body);
    const {
      rows: [repo],
    } = await db.pool.query(
      "SELECT id,eligible,metadata,policy FROM repositories WHERE id=$1",
      [id],
    );
    if (!repo) throw notFound("Unknown repository");
    res.json(templateProposal(repo, template));
  });
  router.post("/repositories/:id/policy-template", recent, async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const input = templateInput
      .extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(req.body);
    await transaction(db, async (c) => {
      await lockRepositoryPolicy(c);
      const {
        rows: [repo],
      } = await c.query(
        "SELECT id,eligible,metadata,policy FROM repositories WHERE id=$1 FOR UPDATE",
        [id],
      );
      if (!repo) throw notFound("Unknown repository");
      const proposal = templateProposal(repo, input.template);
      if (proposal.fingerprint !== input.fingerprint)
        throw conflict(
          "Repository policy changed. Refresh the template preview.",
        );
      await applyPolicy(c, id, proposal.after, res.locals.session.userId, {
        runnerRouting: proposal.after.runnerRouting,
      });
    });
    res.json({ ok: true });
  });

  async function migrationTarget(
    access: Pick<PoolClient, "query">,
    id: number,
    input: z.infer<typeof migrationInput>,
    lock = false,
  ) {
    if (!sync) throw conflict("GitHub App is not configured");
    const {
      rows: [row],
    } = await access.query(
      `SELECT r.*,w.path,w.state AS workflow_state FROM repositories r
      JOIN workflows w ON w.repo_id=r.id WHERE r.id=$1 AND w.id=$2${lock ? " FOR SHARE OF r,w" : ""}`,
      [id, input.workflowId],
    );
    if (!row) throw notFound("Unknown repository workflow");
    const policy = policySchema.safeParse(row.policy).data;
    const branch = row.metadata?.default_branch;
    if (
      !row.eligible ||
      row.metadata?.installed !== true ||
      row.metadata?.visibilityPending ||
      observedVisibility(row) !== "private" ||
      !policy?.trusted ||
      !policy.branches.includes(branch) ||
      !policy.events.includes("push") ||
      row.workflow_state !== "active"
    )
      throw conflict(
        "An eligible, trusted private repository with an active workflow and approved default-branch pushes is required",
      );
    const catalogCommit = input.catalogUpgrade
      ? env.REVIEWED_WORKFLOW_CATALOG_SHA
      : undefined;
    if (input.catalogUpgrade && !catalogCommit)
      throw conflict("The reviewed workflow catalog is not configured");
    if (!catalogCommit && !input.profile)
      throw conflict("Select an approved runner profile");
    const profile = catalogCommit
      ? []
      : (
          await access.query(
            "SELECT architecture FROM runner_profiles WHERE name=$1 AND approved",
            [input.profile],
          )
        ).rows;
    if (
      !catalogCommit &&
      ((policy.profile && policy.profile !== input.profile) ||
        !profile.some((item) =>
          policy.architectures.includes(item.architecture),
        ))
    )
      throw conflict(
        "An approved profile matching repository architecture and policy is required",
      );
    return {
      ...input,
      profile: input.profile ?? "node",
      catalogCommit,
      branch,
      instance: sync.github.c.instance?.name ?? "personal-ci",
      repoId: id,
      repo: row.name,
      path: row.path,
    };
  }
  router.post(
    "/repositories/:id/workflow-migration/preview",
    async (req, res) => {
      const input = migrationInput.parse(req.body);
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const target = await migrationTarget(db.pool, id, input);
      const { fingerprint, baseSha, before, after, line, variable } =
        await migrationPreview(sync!.github, target);
      res.json({
        fingerprint,
        baseSha,
        path: target.path,
        before,
        after,
        line,
        variable,
      });
    },
  );
  router.post(
    "/repositories/:id/workflow-migration/draft",
    recent,
    async (req, res) => {
      const { fingerprint, confirmed, ...input } = migrationInput
        .extend({
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          confirmed: z.literal(true),
        })
        .parse(req.body);
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const result = await transaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "workflow-routing-draft:" + id + ":" + input.workflowId,
        ]);
        const target = await migrationTarget(c, id, input, true);
        const preview = await migrationPreview(sync!.github, target);
        if (preview.fingerprint !== fingerprint || !confirmed)
          throw conflict(
            "The workflow or default-branch head changed. Refresh the migration preview.",
          );
        const draft = await publishMigrationDraft(
          sync!.github,
          target,
          preview,
        );
        await audit(
          c,
          res.locals.session.userId,
          "repository.workflow-migration.draft",
          String(id),
          {
            workflowId: input.workflowId,
            job: input.job,
            number: draft.number,
            existing: draft.existing,
          },
        );
        return draft;
      });
      res.json(result);
    },
  );
  router.patch("/repositories/:id/policy", recent, async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id),
      p = policySchema.parse(req.body);
    await transaction(db, (c) =>
      applyPolicy(c, id, p, res.locals.session.userId),
    );
    res.json({ ok: true });
  });
  const bulk = z.strictObject({
    ids: z.array(z.coerce.number().int().positive()).min(1).max(200),
    changes: z
      .strictObject({
        eligibilityOverride: repositoryEligibilityOverride,
        runnerRouting: runnerRoutingOverride,
        reconcileRouting: z.literal(true),
        trusted: z.boolean(),
        enabled: z.boolean(),
        paused: z.boolean(),
        assignment: z.enum([
          "global",
          "preferred",
          "dedicated",
          "pool",
          "architecture",
        ]),
        serverId: z.uuid().nullable(),
        serverIds: z.array(z.uuid()).max(16),
        profile: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,23}$/)
          .nullable(),
        maximum: z.number().int().min(1).max(16),
        architectures: z.array(z.enum(["amd64", "arm64"])).min(1),
      })
      .partial(),
    confirm: z.literal(true),
  });
  router.post("/repositories/bulk/preview", async (req, res) => {
    const input = bulk.parse({ ...req.body, confirm: true });
    const settings = await readRepositorySettings(db.orm);
    const rows = await db.orm
      .select()
      .from(schema.repositories)
      .where(inArray(schema.repositories.id, input.ids));
    const indexed = new Map(rows.map((row) => [row.id, row]));
    const { reconcileRouting, ...changes } = input.changes;
    res.json({
      items: [...new Set(input.ids)].map((id) => {
        const row = indexed.get(id);
        if (!row) return { id, error: "Unknown repository" };
        const policy = policySchema.safeParse({ ...row.policy, ...changes });
        return policy.success
          ? {
              id,
              name: row.name,
              reconcileRouting,
              before: effectiveRepositoryPolicy(row, settings),
              after: effectiveRepositoryPolicy(
                { ...row, policy: policy.data },
                settings,
              ),
            }
          : { id, name: row.name, error: "Invalid repository policy" };
      }),
    });
  });
  // Sensitive bulk operations use the same recent-authentication boundary as single-repository changes.
  router.post(
    "/repositories/bulk",
    (req, res, next) =>
      req.body?.changes &&
      [
        "trusted",
        "eligibilityOverride",
        "runnerRouting",
        "reconcileRouting",
      ].some((key) => key in req.body.changes)
        ? recent(req, res, next)
        : next(),
    async (req, res) => {
      const input = bulk.parse(req.body);
      const results = await transaction(db, async (c) => {
        await lockRepositoryPolicy(c);
        const { reconcileRouting, ...changes } = input.changes;
        const out: { id: number; ok: boolean; error?: string }[] = [];
        for (const id of new Set(input.ids)) {
          const r = await ormFor(c).query.repositories.findFirst({
            columns: { policy: true },
            where: eq(schema.repositories.id, id),
          });
          if (!r) {
            out.push({ id, ok: false, error: "Unknown repository" });
            continue;
          }
          const parsed = policySchema.safeParse({
            ...policySchema.parse(r.policy),
            ...changes,
          });
          if (!parsed.success) {
            out.push({
              id,
              ok: false,
              error: parsed.error.issues[0]?.message ?? "Invalid policy",
            });
            continue;
          }
          await c.query("SAVEPOINT bulk_item");
          try {
            if (Object.keys(changes).length)
              await applyPolicy(
                c,
                id,
                parsed.data,
                res.locals.session.userId,
                changes.eligibilityOverride || changes.runnerRouting
                  ? {
                      eligibilityOverride: changes.eligibilityOverride,
                      runnerRouting: changes.runnerRouting,
                    }
                  : undefined,
              );
            if (reconcileRouting)
              await queueRoutingReconciliation(
                c,
                id,
                res.locals.session.userId,
              );
            await c.query("RELEASE SAVEPOINT bulk_item");
            out.push({ id, ok: true });
          } catch (e) {
            await c.query("ROLLBACK TO SAVEPOINT bulk_item");
            out.push({
              id,
              ok: false,
              error:
                e instanceof Error && "status" in e
                  ? e.message
                  : "Update failed",
            });
          }
        }
        await audit(
          c,
          res.locals.session.userId,
          "repository.bulk",
          undefined,
          { count: input.ids.length, changes: input.changes },
        );
        return out;
      });
      res.json({ results });
    },
  );
  const target = z.coerce.number().int().positive();
  router.get("/repositories/:id/routing", async (req, res) => {
    const id = target.parse(req.params.id);
    const repo = await db.orm.query.repositories.findFirst({
      where: eq(schema.repositories.id, id),
    });
    if (!repo) throw notFound("Unknown repository");
    const state = await db.orm.query.githubSyncState.findFirst({
      where: eq(schema.githubSyncState.key, routingStateKey(id)),
    });
    res.json({
      desired: effectiveRepositoryPolicy(
        repo,
        await readRepositorySettings(db.orm),
      ).desiredRunner,
      installed: repo.metadata.installed !== false,
      override: policySchema.parse(repo.policy).runnerRouting ?? "default",
      workflowOverrides: policySchema.parse(repo.policy).workflowRouting ?? {},
      report: repo.metadata.installed === false ? null : (state?.value ?? null),
    });
  });
  router.patch("/repositories/:id/routing", recent, async (req, res) => {
    const id = target.parse(req.params.id);
    const { routing, workflowId } = z
      .strictObject({
        routing: runnerRoutingOverride,
        workflowId: target.optional(),
      })
      .parse(req.body);
    await transaction(db, async (c, tx) => {
      await lockRepositoryPolicy(c);
      const t = schema.repositories;
      const [repo] = await tx
        .select()
        .from(t)
        .where(eq(t.id, id))
        .for("update");
      if (!repo) throw notFound("Unknown repository");
      if (workflowId) {
        const workflow = await tx.query.workflows.findFirst({
          where: and(
            eq(schema.workflows.id, workflowId),
            eq(schema.workflows.repoId, id),
          ),
        });
        if (!workflow) throw notFound("Unknown workflow in this repository");
      }
      const policy = policySchema.parse(repo.policy);
      const previous = workflowId
        ? policy.workflowRouting?.[workflowId]
        : policy.runnerRouting;
      if ((previous ?? "default") === routing) return;
      if (workflowId)
        policy.workflowRouting = {
          ...policy.workflowRouting,
          [workflowId]: routing,
        };
      else policy.runnerRouting = routing;
      await tx
        .update(t)
        .set({ policy, nextPollAt: sql`now()` })
        .where(eq(t.id, id));
      await audit(
        c,
        res.locals.session.userId,
        "repository.routing.changed",
        String(id),
        { previous, routing, workflowId },
      );
      await notifyQueue(c, "inventory");
      await notifyQueue(c, "scheduler");
    });
    res.sendStatus(202);
  });
  router.post(
    "/repositories/:id/routing/reconcile",
    recent,
    async (req, res) => {
      if (!sync) {
        res.status(503).json({ error: "GitHub App not configured" });
        return;
      }
      const id = target.parse(req.params.id);
      await transaction(db, (c) =>
        queueRoutingReconciliation(c, id, res.locals.session.userId),
      );
      res.sendStatus(202);
    },
  );
  router.get("/repositories/:id", async (req, res) => {
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const repo = (
      await db.pool.query("SELECT * FROM repositories WHERE id=$1", [id])
    ).rows[0];
    if (!repo) throw notFound("Unknown repository");
    const [workflows, runs, jobs, runners, history, audits, counts] =
      await Promise.all([
        db.pool.query(
          "SELECT * FROM workflows WHERE repo_id=$1 ORDER BY name",
          [id],
        ),
        db.pool.query(
          "SELECT * FROM workflow_runs WHERE repo_id=$1 ORDER BY updated_at DESC LIMIT 25",
          [id],
        ),
        db.pool.query(
          "SELECT j.*,d.reason AS waiting_reason FROM jobs j LEFT JOIN job_scheduling_decisions d ON d.job_id=j.id WHERE j.repo_id=$1 ORDER BY j.updated_at DESC LIMIT 25",
          [id],
        ),
        db.pool.query(
          "SELECT name,state,server_id,job_id,actual_job_id,created_at,failure_reason FROM runner_instances WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 25",
          [id],
        ),
        db.pool.query(
          "SELECT policy,created_at FROM repository_trust_history WHERE repo_id=$1 ORDER BY id DESC LIMIT 25",
          [id],
        ),
        db.pool.query(
          "SELECT id,actor,action,created_at,detail FROM audit_logs WHERE target=$1 ORDER BY id DESC LIMIT 50",
          [String(id)],
        ),
        db.pool.query(
          "SELECT count(*) FILTER (WHERE status='queued')::int AS queued,count(*) FILTER (WHERE status='in_progress')::int AS running FROM jobs WHERE repo_id=$1",
          [id],
        ),
      ]);
    res.json({
      repository: repo,
      workflows: workflows.rows,
      runs: runs.rows,
      jobs: jobs.rows,
      runners: runners.rows,
      policyHistory: history.rows,
      audit: audits.rows,
      counts: counts.rows[0],
    });
  });
  router.get("/repositories/:id/onboarding", async (req, res) => {
    if (!sync) {
      res.status(503).json({ error: "GitHub App not configured" });
      return;
    }
    const inspectPublic =
      z.literal("1").optional().parse(req.query.publicActions) === "1";
    res.set("Cache-Control", "private, no-store");
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const repo = (
      await db.pool.query("SELECT * FROM repositories WHERE id=$1", [id])
    ).rows[0];
    if (!repo) throw notFound("Unknown repository");
    const branch =
      typeof repo.metadata?.default_branch === "string"
        ? repo.metadata.default_branch
        : undefined;
    const access =
      repo.metadata?.installed !== false && !repo.metadata?.visibilityPending;
    const sourceRepository = {
      owner: sync.github.c.github.owner,
      repo: repo.name,
    };
    const [
      workflowRows,
      profiles,
      workers,
      savedRouting,
      schedulingSettings,
      stack,
      sourceCommit,
    ] = await Promise.all([
      db.pool.query(
        "SELECT * FROM workflows WHERE repo_id=$1 ORDER BY (state='active') DESC,name LIMIT 21",
        [id],
      ),
      db.pool.query(
        "SELECT name,architecture,image,cpu,memory_mb FROM runner_profiles WHERE approved ORDER BY name,architecture",
      ),
      db.pool.query(
        "SELECT id,name,state,priority,capabilities,heartbeat_at,credential_expires_at,agent_state FROM servers WHERE state IN ('active','standby') ORDER BY priority,id LIMIT 100",
      ),
      db.orm.query.githubSyncState.findFirst({
        where: eq(schema.githubSyncState.key, routingStateKey(id)),
      }),
      db.orm.query.systemSettings.findFirst({
        where: eq(schema.systemSettings.key, "scheduler"),
      }),
      access && Date.now() >= (sync.github.blockedUntil ?? 0)
        ? inspectRepositoryStack(sync.github, repo.name, branch).catch(() => ({
            evidence: [],
            complete: false,
          }))
        : { evidence: [], complete: false },
      access && branch && Date.now() >= (sync.github.blockedUntil ?? 0)
        ? sync.github.api.rest.repos
            .getBranch({ ...sourceRepository, branch })
            .then(({ data }) =>
              /^[a-f0-9]{40}$/.test(data.commit.sha)
                ? data.commit.sha
                : undefined,
            )
            .catch(() => undefined)
        : undefined,
    ]);
    const workflows = workflowRows.rows.slice(0, 20);
    const routes =
      z
        .object({
          workflows: z.array(
            z.object({
              id: z.union([z.string(), z.number()]),
              sourceSha: z.string().optional(),
              routes: z
                .array(
                  z.object({
                    variable: z.string(),
                    status: z.string(),
                    actual: z.string(),
                  }),
                )
                .default([]),
            }),
          ),
        })
        .safeParse(savedRouting?.value).data?.workflows ?? [];
    const policy = policySchema.safeParse(repo.policy).data;
    const instance = sync.github.c.instance?.name ?? "personal-ci";
    const technologies = new Set(
      stack.evidence.map((entry) => entry.technology),
    );
    const monorepo = [
      "Turborepo",
      "JavaScript workspaces",
      "pnpm workspaces",
    ].some((tech) => technologies.has(tech));
    const profile = policy?.profile ?? (monorepo ? "monorepo" : "node");
    const candidates = workers.rows.flatMap((worker) => {
      const { capabilities, issues } = workerHealth(
        worker,
        env.AGENT_OFFLINE_THRESHOLD_SECONDS,
      );
      return capabilities &&
        !issues.length &&
        !capabilities.pressure &&
        !["paused", "draining"].includes(worker.agent_state?.scheduling)
        ? [
            {
              id: worker.id,
              name: worker.name,
              state: worker.state,
              priority: worker.priority,
              healthy: true,
              architecture: capabilities.architecture,
              load: 0,
              capabilities,
            },
          ]
        : [];
    });
    const settings = readSettings(schedulingSettings?.value);
    const selectable = new Set(
      policy && !settings.paused
        ? selectCandidates(settings, policy, candidates).servers.map(
            (server) => server.id,
          )
        : [],
    );
    const healthy = candidates.filter(({ id }) => selectable.has(id));
    const reports = [];
    const actionReferences: ActionUsage[] = [];
    const references: (ReturnType<
      typeof inspectRunnerRouting
    >["reusableWorkflows"][number] & { workflowId: number })[] = [];
    for (const w of workflows) {
      if (!/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(w.path)) {
        reports.push({
          workflow: w.name,
          path: w.path,
          state: w.state,
          error: "Unsupported workflow path",
        });
        continue;
      }
      try {
        if (!access || Date.now() < (sync.github.blockedUntil ?? 0))
          throw new Error("unavailable");
        const result = await sync.github.api.rest.repos.getContent({
          owner: sync.github.c.github.owner,
          repo: repo.name,
          path: w.path,
          ref: sourceCommit ?? branch,
        });
        if (
          Array.isArray(result.data) ||
          !("content" in result.data) ||
          result.data.encoding !== "base64" ||
          result.data.size > 1024 ** 2
        )
          throw new Error("unavailable");
        const inspection = inspectRunnerRouting(
          Buffer.from(result.data.content, "base64").toString("utf8"),
          instance,
        );
        const sourceSha = result.data.sha;
        actionReferences.push(
          ...inspection.actionReferences
            .slice(0, 49 - actionReferences.length)
            .map((usage) => ({ ...usage, workflow: w.path })),
        );
        references.push(
          ...inspection.reusableWorkflows.map((reference) => ({
            ...reference,
            workflowId: Number(w.id),
          })),
        );
        const routing = routes.find((item) => String(item.id) === String(w.id));
        const selfHosted =
          desiredRouting(
            repo.policy,
            repo.eligible,
            Number(w.id),
            repo.metadata,
          ) === "self-hosted";
        const jobs = inspection.jobs.map((job) => {
          const guarded =
            !inspection.warnings.some((warning) =>
              warning.includes("never route"),
            ) && !inspection.dynamicReference
              ? inspection.guardedJobs.find(
                  (route) => route.name === job.name && route.branch === branch,
                )
              : undefined;
          const routedLabels = guarded?.labels ?? job.labels;
          const labelled = profiles.rows.find((p) =>
            compatible(routedLabels, p.name, p.architecture, instance),
          );
          const profileName =
            job.features.services ||
            job.features.container ||
            job.features.imageBuild
              ? null
              : job.features.browser
                ? "playwright"
                : labelled
                  ? labelled.name
                  : profile;
          const matching = profiles.rows.filter(
            (p) =>
              p.name === profileName &&
              (job.architecture === "portable" ||
                job.architecture === p.architecture) &&
              (!policy || policy.architectures.includes(p.architecture)) &&
              (!policy?.profile || policy.profile === p.name),
          );
          const verified = matching.map((p) => ({
            name: p.name,
            architecture: p.architecture,
            cpu: p.cpu,
            memoryMb: p.memory_mb,
            workers: healthy.filter(
              ({ capabilities }) =>
                capabilities.architecture === p.architecture &&
                capabilities.images.some(
                  (i) => i.verified && i.image === p.image,
                ),
            ).length,
          }));
          const platform =
            job.runner === "platform" &&
            job.status === "labels-compatible" &&
            !inspection.warnings.length;
          const synchronized =
            guarded &&
            routing?.sourceSha === sourceSha &&
            routing?.routes.some(
              (route) =>
                route.variable === guarded.variable &&
                route.status === "configured" &&
                route.actual === "self-hosted",
            );
          const supportedRoute = Boolean(
            selfHosted &&
            (platform || synchronized) &&
            matching.some((p) =>
              compatible(routedLabels, p.name, p.architecture, instance),
            ),
          );
          return { ...job, profileName, profiles: verified, supportedRoute };
        });
        reports.push({
          workflow: w.name,
          path: w.path,
          state: w.state,
          editUrl: `${repo.metadata?.html_url ?? ""}/edit/${repo.metadata?.default_branch ?? "main"}/${w.path}`,
          workflowId: Number(w.id),
          sourceDrift: !!routing?.sourceSha && routing.sourceSha !== sourceSha,
          ...inspection,
          jobs,
        });
      } catch {
        reports.push({
          workflow: w.name,
          path: w.path,
          state: w.state,
          error:
            "Workflow content unavailable; Contents read permission may be missing",
        });
      }
    }
    const actionReport = actionReferences.length
      ? await inspectWorkflowActions(
          { ...sourceRepository, ref: sourceCommit ?? "" },
          actionReferences,
          async (path, ref) => {
            if (Date.now() < (sync.github.blockedUntil ?? 0))
              throw new Error("GitHub budget unavailable");
            return readActionContent(() =>
              sync.github.api.rest.repos.getContent({
                ...sourceRepository,
                path,
                ref,
              }),
            );
          },
          inspectPublic && access ? { readPublic: publicActionReader() } : {},
        )
      : undefined;
    if (actionReport) {
      const dockerJobs = new Set(
        actionReport.findings
          .filter(({ status }) => status === "docker")
          .map(({ workflow, job }) => JSON.stringify([workflow, job])),
      );
      for (const report of reports) {
        if (!("jobs" in report)) continue;
        for (const job of report.jobs) {
          if (!dockerJobs.has(JSON.stringify([report.path, job.name])))
            continue;
          if (!job.reasons.includes("Docker actions are unsupported"))
            job.reasons.push("Docker actions are unsupported");
          job.supportedRoute = false;
          job.status = "requires-review";
          job.migrationFallback = undefined;
        }
      }
    }
    const active = reports.filter((report) => report.state === "active");
    const jobs = active.flatMap((r) => ("jobs" in r ? (r.jobs ?? []) : []));
    const coverage =
      active.length > 0 &&
      active.every((r) => "jobs" in r && r.jobs?.length) &&
      workflowRows.rows.length <= 20;
    const routingReady = Boolean(
      coverage && jobs.length && jobs.every((j) => j.supportedRoute),
    );
    const infrastructureReady = Boolean(
      jobs.length && jobs.every((j) => j.profiles.some((p) => p.workers > 0)),
    );
    const trusted = policy?.trusted === true;
    const admittedVisibility = observedVisibility(repo) === "private";
    const allowed = Boolean(
      branch &&
      policy?.branches.includes(branch) &&
      policy.events.includes("push"),
    );
    const dependencyReport =
      access && branch
        ? await inspectWorkflowDependencies(
            { owner: sync.github.c.github.owner, repo: repo.name, ref: branch },
            references,
            async (target) => {
              if (Date.now() < (sync.github.blockedUntil ?? 0))
                throw new Error("GitHub budget unavailable");
              const { data } =
                await sync.github.api.rest.repos.getContent(target);
              if (
                Array.isArray(data) ||
                !("content" in data) ||
                data.type !== "file" ||
                data.encoding !== "base64" ||
                data.size > 256 * 1024
              )
                throw new Error("Dependency source unavailable");
              return Buffer.from(data.content, "base64").toString("utf8");
            },
            instance,
          )
        : null;
    const catalog = reviewedWorkflowCatalog(env.REVIEWED_WORKFLOW_CATALOG_SHA);
    const adoption = references
      .slice(0, 32)
      .flatMap(({ reference, job, workflowId }) => {
        const candidate = catalog.find(
          ({ reference: reviewed }) =>
            reviewed.split("@")[0] === reference.split("@")[0],
        );
        return candidate && reference !== candidate.reference
          ? [{ job, workflowId, before: reference, after: candidate.reference }]
          : [];
      });
    res.json({
      repository: repo.name,
      eligible: repo.eligible,
      eligibility: repo.metadata?.eligibility ?? [],
      trusted: !!repo.policy?.trusted,
      actionsEnabled: workflows.length > 0,
      workflows: reports,
      canUsePrivateTools: repo.eligible && access && admittedVisibility,
      stack,
      actionReport: actionReport && {
        ...actionReport,
        commit: sourceCommit,
        publicInspectionRequested: inspectPublic && access,
        canInspectPublicActions:
          access &&
          actionReport.findings.some(({ reference }) =>
            canReviewPublicAction(
              { ...sourceRepository, ref: sourceCommit ?? "" },
              reference,
            ),
          ),
      },
      dependencyReport,
      workflowCatalog: catalog,
      adoption,
      readiness: [
        {
          label: "Installation and verified repository identity",
          ready: access && !!branch && stack.complete,
        },
        {
          label: "Repository eligible for isolated self-hosted execution",
          ready: repo.eligible && admittedVisibility,
        },
        { label: "Repository trusted", ready: trusted },
        {
          label: "CI enabled and default-branch push allowed",
          ready: !!policy?.enabled && !policy.paused && allowed,
        },
        {
          label: "Active workflows have reviewed self-hosted routes",
          ready: routingReady,
        },
        {
          label:
            "Recommended profiles have a healthy worker with a verified image",
          ready: infrastructureReady,
        },
      ],
      status: !workflows.length
        ? "no-workflows"
        : !repo.eligible || !access || !admittedVisibility
          ? "blocked-by-policy"
          : !trusted
            ? "trust-approval-required"
            : !routingReady
              ? "workflow-review-required"
              : !infrastructureReady
                ? "infrastructure-required"
                : !stack.complete ||
                    !policy?.enabled ||
                    policy.paused ||
                    !allowed
                  ? "configuration-required"
                  : "onboarded",
      snippet: onboardingSnippet(profile, instance),
      notice:
        "The platform never edits external repositories automatically. Apply the snippet in a reviewed commit.",
    });
  });
  return router;
}
