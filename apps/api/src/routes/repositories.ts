import express from "express";
import { z } from "zod";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  policySchema,
  runnerRoutingOverride,
  type RepositoryPolicy,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import type { GitHubSync } from "../github.js";
import { inspectWorkflowFile, onboardingSnippet } from "../inventory.js";
import { audit } from "../queue.js";
import { conflict, notFound } from "../errors.js";
import type { Environment } from "../config.js";
import { desiredRouting, routingStateKey } from "../runner-routing.js";
import { recentAuth } from "./auth.js";

async function applyPolicy(
  c: PoolClient,
  id: number,
  p: RepositoryPolicy,
  actor: string,
) {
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
  if (!r.eligible && (p.trusted || p.enabled))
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
    runnerRouting: previousRouting.runnerRouting,
    workflowRouting: previousRouting.workflowRouting,
    priority: p.priority ?? previousRouting.priority,
    branchPriorities: p.branchPriorities ?? previousRouting.branchPriorities,
    workflowPriorities:
      p.workflowPriorities ?? previousRouting.workflowPriorities,
    jobPriorities: p.jobPriorities ?? previousRouting.jobPriorities,
    provisionRetries: p.provisionRetries ?? previousRouting.provisionRetries,
  };
  await tx
    .update(t)
    .set({ policy: p, nextPollAt: sql`now()` })
    .where(eq(t.id, id));
  // Every policy change is kept for trust auditing.
  await tx
    .insert(schema.repositoryTrustHistory)
    .values({ repoId: id, policy: p });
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
export function repositories(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  router.patch("/repositories/:id/policy", async (req, res) => {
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
  // Bulk trust changes are sensitive; other bulk updates still require explicit confirmation.
  router.post(
    "/repositories/bulk",
    (req, res, next) =>
      req.body?.changes && "trusted" in req.body.changes
        ? recent(req, res, next)
        : next(),
    async (req, res) => {
      const input = bulk.parse(req.body);
      const results = await transaction(db, async (c) => {
        const out: { id: number; ok: boolean; error?: string }[] = [];
        for (const id of input.ids) {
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
            ...input.changes,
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
            await applyPolicy(c, id, parsed.data, res.locals.session.userId);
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
      desired: desiredRouting(repo.policy, repo.eligible),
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
      const t = schema.repositories;
      const [repo] = await tx
        .select()
        .from(t)
        .where(eq(t.id, id))
        .for("update");
      if (!repo) throw notFound("Unknown repository");
      if (routing === "self-hosted" && !repo.eligible)
        throw conflict(
          "Only eligible private repositories can use self-hosted routing",
        );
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
        { routing, workflowId },
      );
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
      await transaction(db, async (c, tx) => {
        const t = schema.repositories;
        const updated = await tx
          .update(t)
          .set({ nextPollAt: sql`now()` })
          .where(eq(t.id, id))
          .returning({ id: t.id });
        if (!updated.length) throw notFound("Unknown repository");
        await audit(
          c,
          res.locals.session.userId,
          "repository.routing.reconcile",
          String(id),
        );
      });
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
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const repo = (
      await db.pool.query("SELECT * FROM repositories WHERE id=$1", [id])
    ).rows[0];
    if (!repo) throw notFound("Unknown repository");
    const workflows = (
      await db.pool.query(
        "SELECT * FROM workflows WHERE repo_id=$1 ORDER BY name LIMIT 20",
        [id],
      )
    ).rows;
    const profile =
      (
        await db.pool.query(
          "SELECT value->>'defaultProfile' AS p FROM system_settings WHERE key='scheduler'",
        )
      ).rows[0]?.p ?? "node";
    const instance = sync.github.c.instance?.name ?? "personal-ci";
    const reports = [];
    for (const w of workflows) {
      if (!/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(w.path)) {
        reports.push({
          workflow: w.name,
          path: w.path,
          error: "Unsupported workflow path",
        });
        continue;
      }
      try {
        const result = await sync.github.api.rest.repos.getContent({
          owner: sync.github.c.github.owner,
          repo: repo.name,
          path: w.path,
        });
        if (Array.isArray(result.data) || !("content" in result.data))
          throw new Error("unavailable");
        reports.push({
          workflow: w.name,
          path: w.path,
          state: w.state,
          editUrl: `${repo.metadata?.html_url ?? ""}/edit/${repo.metadata?.default_branch ?? "main"}/${w.path}`,
          ...inspectWorkflowFile(
            Buffer.from(result.data.content, "base64").toString("utf8"),
            instance,
          ),
        });
      } catch {
        reports.push({
          workflow: w.name,
          path: w.path,
          error:
            "Workflow content unavailable; Contents read permission may be missing",
        });
      }
    }
    const jobs = reports.flatMap((r) =>
      "jobs" in r ? (r.jobs as { status: string }[]) : [],
    );
    res.json({
      repository: repo.name,
      eligible: repo.eligible,
      eligibility: repo.metadata?.eligibility ?? [],
      trusted: !!repo.policy?.trusted,
      actionsEnabled: workflows.length > 0,
      workflows: reports,
      status: !workflows.length
        ? "no-workflows"
        : jobs.length && jobs.every((j) => j.status === "labels-compatible")
          ? "onboarded"
          : "requires-onboarding",
      snippet: onboardingSnippet(profile, instance),
      notice:
        "The platform never edits external repositories automatically. Apply the snippet in a reviewed commit.",
    });
  });
  return router;
}
