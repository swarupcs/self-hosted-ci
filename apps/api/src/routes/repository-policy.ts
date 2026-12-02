import express from "express";
import { eq, sql } from "drizzle-orm";
import { schema, transaction, type DB } from "@self-hosted-ci/database";
import {
  policySchema,
  publicTrustInput,
  repositoryEligibilityOverride,
  repositorySettingsSchema,
} from "@self-hosted-ci/shared";
import { z } from "zod";
import type { Environment } from "../config.js";
import type { GitHubSync } from "../github.js";
import { conflict, notFound } from "../errors.js";
import { audit } from "../queue.js";
import { notifyQueue } from "../queue-signals.js";
import {
  effectiveRepositoryPolicy,
  invalidateRepositoryExecution,
  lockRepositoryPolicy,
  materializePolicy,
  readRepositorySettings,
  repositorySecurityInvalidated,
  repositorySettingsKey,
} from "../repository-policy.js";
import { recentAuth } from "./auth.js";

const idSchema = z.coerce.number().int().positive();
const repositories = schema.repositories;

export function repositoryPolicyRoutes(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const router = express.Router();
  const recent = recentAuth(env);
  const settingsPath = "/settings/repository-policy";
  const repoPath = "/repositories/:id";
  const getRepo = async (id: number) => {
    const repo = await db.orm.query.repositories.findFirst({
      where: eq(repositories.id, id),
    });
    if (!repo) throw notFound("Unknown repository");
    return repo;
  };
  router.get(settingsPath, async (_req, res) => {
    res.json({
      settings: await readRepositorySettings(db.orm),
      publicExecutionSupported: false,
    });
  });
  router.post(settingsPath + "/preview", async (req, res) => {
    const settings = repositorySettingsSchema.parse(req.body);
    const previous = await readRepositorySettings(db.orm);
    const rows = await db.orm
      .select()
      .from(repositories)
      .orderBy(repositories.id);
    const summary: Record<string, number> = {};
    const changed = [];
    for (const row of rows) {
      const before = effectiveRepositoryPolicy(row, previous);
      const after = effectiveRepositoryPolicy(row, settings);
      const key = after.visibility + ":" + after.effectiveRunner;
      summary[key] = (summary[key] ?? 0) + 1;
      if (JSON.stringify(before) !== JSON.stringify(after))
        changed.push({ name: row.name, before, after });
    }
    res.json({
      summary,
      changedCount: changed.length,
      changes: changed.slice(0, 50),
    });
  });
  router.patch(settingsPath, recent, async (req, res) => {
    const patch = repositorySettingsSchema.partial().parse(req.body);
    const settings = await transaction(db, async (c, tx) => {
      await lockRepositoryPolicy(c);
      const previous = await readRepositorySettings(tx);
      const next = repositorySettingsSchema.parse({
        ...previous,
        ...Object.fromEntries(
          Object.keys(req.body).map((key) => [
            key,
            patch[key as keyof typeof patch],
          ]),
        ),
      });
      if (JSON.stringify(previous) === JSON.stringify(next)) return next;
      await tx
        .insert(schema.systemSettings)
        .values({ key: repositorySettingsKey, value: next })
        .onConflictDoUpdate({
          target: schema.systemSettings.key,
          set: { value: next },
        });
      await tx
        .delete(schema.githubSyncState)
        .where(eq(schema.githubSyncState.key, "discovery"));
      // Keyset paging keeps every statement bounded while publishing the policy atomically.
      let after = 0;
      for (;;) {
        const page = await tx
          .select()
          .from(repositories)
          .where(sql`${repositories.id} > ${after}`)
          .orderBy(repositories.id)
          .limit(100);
        if (!page.length) break;
        for (const row of page) {
          const result = materializePolicy(row, next);
          await tx
            .update(repositories)
            .set({ ...result, updatedAt: sql`now()`, nextPollAt: sql`now()` })
            .where(eq(repositories.id, row.id));
          if (row.eligible && !result.eligible)
            await invalidateRepositoryExecution(
              c,
              row.id,
              repositorySecurityInvalidated,
            );
        }
        after = page.at(-1)!.id;
      }
      await audit(
        c,
        res.locals.session.userId,
        "settings.repository-policy.changed",
        undefined,
        { previous, next },
      );
      await notifyQueue(c, "inventory");
      await notifyQueue(c, "scheduler");
      return next;
    });
    res.json({ settings, publicExecutionSupported: false });
  });
  router.get(repoPath + "/effective-policy", async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const workflowId = idSchema.optional().parse(req.query.workflowId);
    const [row, settings] = await Promise.all([
      getRepo(id),
      readRepositorySettings(db.orm),
    ]);
    res.json(effectiveRepositoryPolicy(row, settings, workflowId));
  });
  router.patch(repoPath + "/eligibility", recent, async (req, res) => {
    const id = idSchema.parse(req.params.id);
    const { override } = z
      .strictObject({ override: repositoryEligibilityOverride })
      .parse(req.body);
    const effective = await transaction(db, async (c, tx) => {
      await lockRepositoryPolicy(c);
      const [row] = await tx
        .select()
        .from(repositories)
        .where(eq(repositories.id, id))
        .for("update");
      if (!row) throw notFound("Unknown repository");
      const settings = await readRepositorySettings(tx);
      const policy = policySchema.parse(row.policy);
      const previous = policy.eligibilityOverride ?? "inherit";
      if (previous === override)
        return effectiveRepositoryPolicy(row, settings);
      policy.eligibilityOverride = override;
      const next = { ...row, policy };
      const materialized = materializePolicy(next, settings);
      await tx
        .update(repositories)
        .set({
          ...materialized,
          policy,
          updatedAt: sql`now()`,
          nextPollAt: sql`now()`,
        })
        .where(eq(repositories.id, id));
      if (row.eligible && !materialized.eligible)
        await invalidateRepositoryExecution(
          c,
          id,
          repositorySecurityInvalidated,
        );
      const effective = effectiveRepositoryPolicy(
        { ...next, ...materialized },
        settings,
      );
      await audit(
        c,
        res.locals.session.userId,
        "repository.eligibility.changed",
        String(id),
        {
          previous,
          override,
          reasons: effective.reasons,
        },
      );
      await notifyQueue(c, "inventory");
      await notifyQueue(c, "scheduler");
      return effective;
    });
    res.json(effective);
  });
  router.post(
    repoPath + "/public-trust/:operation",
    recent,
    async (req, res) => {
      const id = idSchema.parse(req.params.id);
      const operation = z
        .enum(["approve", "revoke"])
        .parse(req.params.operation);
      const requested =
        operation === "approve" ? publicTrustInput.parse(req.body) : null;
      const observed = await getRepo(id);
      if (requested) {
        if (!sync)
          throw conflict(
            "Configure the GitHub App before reviewing public trust",
          );
        const base = { owner: sync.github.c.github.owner, repo: observed.name };
        try {
          const repository = await sync.github.api.rest.repos.get(base);
          if (
            repository.data.id !== id ||
            repository.data.private ||
            repository.data.visibility !== "public" ||
            repository.data.archived ||
            repository.data.disabled ||
            repository.data.fork ||
            repository.data.owner.login.toLowerCase() !==
              base.owner.toLowerCase()
          )
            throw new Error("Repository identity changed");
          for (const branch of new Set(requested.branches)) {
            const result = await sync.github.api.rest.repos.getBranch({
              ...base,
              branch,
            });
            if (!result.data.protected)
              throw new Error("Branch protection required");
          }
          for (const workflow_id of new Set(requested.workflows)) {
            const result = await sync.github.api.rest.actions.getWorkflow({
              ...base,
              workflow_id,
            });
            if (
              result.data.id !== workflow_id ||
              result.data.state !== "active"
            )
              throw new Error("Active workflow required");
          }
        } catch {
          throw conflict(
            "Verify the public repository, active workflow IDs, repository access, and protected branches in GitHub",
          );
        }
      }
      const result = await transaction(db, async (c, tx) => {
        await lockRepositoryPolicy(c);
        const [row] = await tx
          .select()
          .from(repositories)
          .where(eq(repositories.id, id))
          .for("update");
        if (!row) throw notFound("Unknown repository");
        const settings = await readRepositorySettings(tx);
        if (
          requested &&
          (row.name !== observed.name ||
            row.updatedAt.getTime() !== observed.updatedAt.getTime() ||
            row.metadata.installed !== true ||
            row.metadata.visibility !== "public" ||
            row.metadata.visibilityPending ||
            (Array.isArray(row.metadata.identityReasons) &&
              row.metadata.identityReasons.length > 0))
        )
          throw conflict(
            "Refresh repository discovery before approving public trust",
          );
        const policy = policySchema.parse(row.policy);
        const previous = policy.publicTrust;
        const actor = res.locals.session.userId;
        const approval = requested
          ? {
              workflows: [...new Set(requested.workflows)].sort(
                (a, b) => a - b,
              ),
              branches: [...new Set(requested.branches)].sort(),
            }
          : undefined;
        if (
          JSON.stringify(approval) ===
          JSON.stringify(
            previous && {
              workflows: previous.workflows,
              branches: previous.branches,
            },
          )
        )
          return effectiveRepositoryPolicy(row, settings);
        if (approval)
          policy.publicTrust = {
            ...approval,
            approvedBy: actor,
            approvedAt: new Date().toISOString(),
          };
        else delete policy.publicTrust;
        await tx
          .update(repositories)
          .set({ policy, updatedAt: sql`now()`, nextPollAt: sql`now()` })
          .where(eq(repositories.id, id));
        await tx
          .insert(schema.repositoryTrustHistory)
          .values({ repoId: id, policy });
        await audit(
          c,
          actor,
          "repository.public-trust." + operation,
          String(id),
          { previous, approval: policy.publicTrust },
        );
        await notifyQueue(c, "inventory");
        return effectiveRepositoryPolicy({ ...row, policy }, settings);
      });
      res.json(result);
    },
  );
  return router;
}
