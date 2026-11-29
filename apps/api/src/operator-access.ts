import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import { conflict, HttpError, notFound } from "./errors.js";
import type { Environment } from "./config.js";
import type { GitHubSync } from "./github.js";
import { operatorCookie, githubOperatorId } from "./operator-session.js";
import { hash } from "./crypto.js";
import { csrfToken } from "./auth.js";
import { audit } from "./queue.js";
import { recentAuth } from "./routes/auth.js";
import { recordGitHubOperation, requireOperation } from "./actions.js";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";

const id = z.string().regex(/^\d{1,18}$/);
const grant = z.strictObject({
  repositories: z.array(id).max(100),
  canRetry: z.boolean(),
  enabled: z.boolean(),
});
const allowedScope = `(r.id::text=ANY($1::text[]) AND ${privateAdmission})`;
type Operator = {
  id: string;
  repositories: string[];
  can_retry: boolean;
  expires_at: Date;
};

export function operatorAccess(
  db: DB,
  env: Environment,
  sync: GitHubSync | undefined,
  secure: boolean,
  origins: string[],
): express.Router {
  const routes = express.Router();
  const cookie = operatorCookie(secure);
  routes.use(async (req, res, next) => {
    const value = req.cookies[cookie];
    if (typeof value !== "string") {
      res.sendStatus(401);
      return;
    }
    const {
      rows: [identity],
    } = await db.pool.query<Operator>(
      `SELECT a.id,a.repositories,a.can_retry,s.expires_at FROM operator_sessions s JOIN operator_accounts a ON a.id=s.operator_id
       WHERE s.token_hash=$1 AND s.expires_at>now() AND a.enabled`,
      [hash(value)],
    );
    if (!identity) {
      res.sendStatus(401);
      return;
    }
    if (
      !["GET", "HEAD"].includes(req.method) &&
      (!origins.includes(req.get("origin") ?? "") ||
        req.get("x-csrf-token") !==
          csrfToken(value, env.COMMAND_ENCRYPTION_KEY))
    ) {
      res.status(403).json({ error: "CSRF check failed" });
      return;
    }
    res.locals.operator = identity;
    next();
  });
  routes.get("/session", (req, res) => {
    const identity: Operator = res.locals.operator;
    res.json({
      role: "operator",
      canRetry: identity.can_retry,
      expiresAt: identity.expires_at,
      csrf: csrfToken(req.cookies[cookie], env.COMMAND_ENCRYPTION_KEY),
    });
  });
  routes.post("/logout", async (req, res) => {
    await db.pool.query("DELETE FROM operator_sessions WHERE token_hash=$1", [
      hash(req.cookies[cookie]),
    ]);
    res.clearCookie(cookie, {
      httpOnly: true,
      secure,
      sameSite: env.COOKIE_SAME_SITE,
      path: "/",
    });
    res.sendStatus(204);
  });
  routes.get("/jobs", async (_req, res) => {
    const identity: Operator = res.locals.operator;
    const { rows } = await db.pool.query(
      `SELECT j.id::text,j.run_id::text,r.name AS repository,j.status,j.conclusion,
      j.metadata->>'name' AS name,j.updated_at AS "updatedAt", j.attempt=w.attempt AS current
      FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs w ON w.id=j.run_id
      WHERE ${allowedScope} ORDER BY j.updated_at DESC,j.id DESC LIMIT 100`,
      [identity.repositories],
    );
    res.json({ items: rows, canRetry: identity.can_retry });
  });
  routes.get("/jobs/:id", async (req, res) => {
    const job = id.parse(req.params.id),
      identity: Operator = res.locals.operator;
    const {
      rows: [row],
    } = await db.pool.query(
      `SELECT j.id::text,j.run_id::text,r.name AS repository,j.status,j.conclusion,
      j.metadata->>'name' AS name,j.metadata->'steps' AS steps,j.metadata->>'started_at' AS "startedAt",j.metadata->>'completed_at' AS "completedAt"
      FROM jobs j JOIN repositories r ON r.id=j.repo_id WHERE ${allowedScope} AND j.id=$2`,
      [identity.repositories, job],
    );
    if (!row) throw notFound("Job unavailable");
    res.json(row);
  });
  routes.post("/jobs/:id/rerun", async (req, res) => {
    const identity: Operator = res.locals.operator;
    if (!identity.can_retry)
      throw new HttpError(403, "This operator has read-only access");
    const job = id.parse(req.params.id);
    if (
      !Number.isSafeInteger(Number(job)) ||
      Number(job) <= 0 ||
      String(Number(job)) !== job
    )
      throw notFound("Job unavailable");
    const {
      rows: [scope],
    } = await db.pool.query(
      `SELECT j.run_id,j.repo_id,r.name,w.attempt
      FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs w ON w.id=j.run_id WHERE ${allowedScope} AND j.id=$2`,
      [identity.repositories, job],
    );
    if (!scope) throw notFound("Job unavailable");
    if (!sync) throw new HttpError(503, "GitHub App is unavailable");
    await requireOperation(db, "rerun");
    const result = await recordGitHubOperation(
      db,
      "rerun",
      String(scope.run_id),
      scope.repo_id,
      "operator:" + identity.id,
      { attempt: scope.attempt, jobId: job },
      () =>
        sync.github.api.request(
          "POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun",
          {
            owner: sync.github.c.github.owner,
            repo: scope.name,
            job_id: Number(job),
          },
        ),
      async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "operator-rerun:" + scope.run_id + ":" + scope.attempt,
        ]);
        const {
          rows: [current],
        } = await c.query(
          `SELECT j.status,j.conclusion,r.name,r.policy,wr.branch,wr.event,wr.head_repo_id,j.repo_id,wr.attempt
          FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs wr ON wr.id=j.run_id JOIN operator_accounts a ON a.id=$2
          WHERE j.id=$1 AND a.enabled AND a.can_retry AND j.repo_id::text=ANY(a.repositories)
          AND ${privateAdmission} AND ${runAfterRepositoryReview}
          AND j.attempt=wr.attempt FOR SHARE OF j,r,wr,a`,
          [job, identity.id],
        );
        const policy = policySchema.safeParse(current?.policy).data;
        if (
          !current ||
          current.attempt !== scope.attempt ||
          current.name !== scope.name ||
          current.status !== "completed" ||
          !["failure", "timed_out"].includes(current.conclusion) ||
          String(current.head_repo_id) !== String(current.repo_id) ||
          !policy?.trusted ||
          !policy.enabled ||
          policy.paused ||
          !policy.events.includes(current.event) ||
          !policy.branches.includes(current.branch)
        )
          throw conflict("Job is outside the current retry policy");
        if (
          (
            await c.query(
              `SELECT 1 FROM github_operations WHERE target=$1 AND kind IN ('rerun','rerun-failed')
          AND detail->>'attempt'=$2 LIMIT 1`,
              [String(scope.run_id), String(scope.attempt)],
            )
          ).rowCount
        )
          throw conflict("A rerun has already been requested for this attempt");
      },
    );
    res.status(202).json(result);
  });
  return routes;
}

export function operatorAdministration(
  db: DB,
  env: Environment,
): express.Router {
  const routes = express.Router();
  routes.get("/operator-accounts", async (_req, res) => {
    const { rows } = await db.pool.query(
      `SELECT id,github_id::text AS "githubId",repositories,can_retry AS "canRetry",enabled FROM operator_accounts ORDER BY github_id LIMIT 100`,
    );
    res.json({ items: rows });
  });
  routes.put(
    "/operator-accounts/:githubId",
    recentAuth(env),
    async (req, res) => {
      const githubId = id.parse(req.params.githubId);
      const input = grant.parse(req.body);
      const repositories = [...new Set(input.repositories)];
      if (
        !Number.isSafeInteger(Number(githubId)) ||
        Number(githubId) <= 0 ||
        String(Number(githubId)) !== githubId ||
        !githubOperatorId(env, githubId)
      )
        throw conflict(
          "Use a canonical GitHub account ID outside the administrator allowlist",
        );
      if (input.enabled && !repositories.length)
        throw conflict("Select at least one repository");
      await transaction(db, async (c) => {
        if (repositories.length) {
          const matched = await c.query(
            `SELECT r.id FROM repositories r WHERE ${allowedScope}`,
            [repositories],
          );
          if (matched.rowCount !== repositories.length)
            throw conflict("One or more repositories are unavailable");
        }
        const {
          rows: [row],
        } = await c.query(
          `INSERT INTO operator_accounts(id,github_id,repositories,can_retry,enabled)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(github_id) DO UPDATE SET repositories=excluded.repositories,can_retry=excluded.can_retry,enabled=excluded.enabled RETURNING id`,
          [randomUUID(), githubId, repositories, input.canRetry, input.enabled],
        );
        await c.query("DELETE FROM operator_sessions WHERE operator_id=$1", [
          row.id,
        ]);
        await audit(c, res.locals.session.userId, "operator.grant", row.id, {
          githubId,
          repositories,
          canRetry: input.canRetry,
          enabled: input.enabled,
        });
      });
      res.sendStatus(204);
    },
  );
  return routes;
}
