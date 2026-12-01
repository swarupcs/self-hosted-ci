import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import type { GitHubSync } from "./github.js";
import { audit } from "./queue.js";
import { HttpError } from "./errors.js";

type Kind =
  "dispatch" | "cancel" | "rerun" | "rerun-failed" | "enable" | "disable";
/** Permission each GitHub Actions operation needs on the GitHub App installation. */
export const requiredPermissions: Record<
  string,
  { permission: string; level: "read" | "write" }
> = {
  monitor: { permission: "actions", level: "read" },
  dispatch: { permission: "actions", level: "write" },
  cancel: { permission: "actions", level: "write" },
  rerun: { permission: "actions", level: "write" },
  "rerun-failed": { permission: "actions", level: "write" },
  enable: { permission: "actions", level: "write" },
  disable: { permission: "actions", level: "write" },
  logs: { permission: "actions", level: "read" },
  artifacts: { permission: "actions", level: "read" },
  inspect: { permission: "contents", level: "read" },
  runners: { permission: "administration", level: "write" },
};
export function permissionGaps(
  granted: Record<string, string> | null | undefined,
) {
  if (!granted) return null;
  return Object.entries(requiredPermissions)
    .filter(([, need]) => {
      const have = granted[need.permission];
      return need.level === "write"
        ? have !== "write"
        : !["read", "write"].includes(have ?? "");
    })
    .map(([operation, need]) => ({ operation, ...need }));
}
async function permissions(db: DB) {
  return ((
    await db.pool.query(
      "SELECT value FROM github_sync_state WHERE key='permissions'",
    )
  ).rows[0]?.value ?? null) as Record<string, string> | null;
}
export async function requireOperation(db: DB, operation: string) {
  const gaps = permissionGaps(await permissions(db));
  const gap = gaps?.find((g) => g.operation === operation);
  if (gap)
    throw new HttpError(
      409,
      `GitHub App needs ${gap.permission}:${gap.level} for ${operation}; update the App permissions and accept them on the installation`,
    );
}
/** Follows GitHub's redirect for a short-lived signed download URL without proxying the content. */
export async function signedLocation(
  sync: GitHubSync,
  route: string,
  params: Record<string, unknown>,
) {
  let redirect: string | null = null;
  const response = await sync.github.api
    .request(route, {
      ...params,
      request: {
        scopedRepositoryAuthorization: !!(
          params.request as
            { scopedRepositoryAuthorization?: boolean } | undefined
        )?.scopedRepositoryAuthorization,
        redirect: "manual",
        fetch: async (url: string, init: RequestInit) => {
          const destination = new URL(url);
          if (destination.origin !== "https://api.github.com")
            throw new Error("Unexpected GitHub API location");
          const response = await fetch(url, { ...init, redirect: "manual" });
          if (response.status === 302)
            redirect = response.headers.get("location");
          return response;
        },
      },
    } as never)
    .catch(
      (e: {
        status?: number;
        response?: { headers?: Record<string, string> };
      }) => {
        if (e.status === 302 && redirect)
          return { headers: { location: redirect } };
        if (e.status === 302 && e.response?.headers?.location)
          return e.response;
        throw e;
      },
    );
  const location =
    (response as { headers?: Record<string, string>; url?: string }).headers
      ?.location ?? (response as { url?: string }).url;
  if (!location) throw new Error("GitHub did not provide a download location");
  const u = new URL(location);
  if (u.protocol !== "https:") throw new Error("Unexpected download location");
  return u.href;
}
export async function recordGitHubOperation(
  db: DB,
  kind: Kind,
  target: string,
  repoId: string | number | null,
  actor: string,
  detail: Record<string, unknown>,
  call: () => Promise<unknown>,
  authorize?: (client: PoolClient) => Promise<void>,
) {
  const id = randomUUID();
  await transaction(db, async (c) => {
    await authorize?.(c);
    await c.query(
      "INSERT INTO github_operations(id,kind,target,repo_id,actor,detail) VALUES($1,$2,$3,$4,$5,$6)",
      [id, kind, target, repoId, actor, JSON.stringify(detail)],
    );
    await audit(
      c,
      actor,
      kind === "enable" || kind === "disable"
        ? "workflow." + kind
        : kind === "dispatch"
          ? "workflow.dispatch"
          : "run." + kind,
      target,
      detail,
    );
  });
  try {
    await call();
    await db.pool.query(
      "UPDATE github_operations SET state='pending',updated_at=now() WHERE id=$1",
      [id],
    );
  } catch (e) {
    const status = (e as { status?: number }).status;
    await db.pool.query(
      "UPDATE github_operations SET state='failed',error=$2,updated_at=now() WHERE id=$1",
      [id, `GitHub rejected the request (${status ?? "network"})`],
    );
    throw new HttpError(
      status === 403 || status === 404 || status === 409 || status === 422
        ? 409
        : 502,
      `GitHub rejected the request (${status ?? "network"})`,
    );
  }
  return { id, state: "pending" };
}
export function actions(db: DB, sync: GitHubSync | undefined): express.Router {
  const router = express.Router();
  const configured = (res: express.Response) => {
    if (!sync) res.status(503).json({ error: "GitHub App not configured" });
    return sync;
  };
  const record = recordGitHubOperation.bind(null, db);
  const repositoryActions = (
    s: GitHubSync,
    repoId: string | number,
    level: "read" | "write",
  ) => s.github.repositoryAuthorization?.(Number(repoId), { actions: level });
  router.get("/github/permissions", async (_req, res) => {
    const granted = await permissions(db);
    res.json({
      granted,
      required: requiredPermissions,
      missing: permissionGaps(granted),
    });
  });
  router.get("/github/operations", async (req, res) => {
    const target = z.string().max(40).optional().parse(req.query.target);
    res.json({
      items: (
        await db.pool.query(
          "SELECT id,kind,target,repo_id,state,error,actor,created_at,updated_at FROM github_operations WHERE ($1::text IS NULL OR target=$1) ORDER BY created_at DESC LIMIT 100",
          [target ?? null],
        )
      ).rows,
    });
  });
  router.post("/runs/:id/action", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id),
      input = z
        .strictObject({ action: z.enum(["cancel", "rerun", "rerun-failed"]) })
        .parse(req.body);
    await requireOperation(db, input.action);
    const run = (
      await db.pool.query(
        "SELECT w.*,r.name FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1",
        [id],
      )
    ).rows[0];
    if (!run) {
      res.sendStatus(404);
      return;
    }
    const paths = {
      cancel: "cancel",
      rerun: "rerun",
      "rerun-failed": "rerun-failed-jobs",
    };
    res.status(202).json(
      await record(
        input.action,
        String(id),
        run.repo_id,
        res.locals.session.userId,
        { attempt: run.attempt, status: run.status },
        async () =>
          s.github.api.request(
            `POST /repos/{owner}/{repo}/actions/runs/{run_id}/${paths[input.action]}`,
            {
              owner: s.github.c.github.owner,
              repo: run.name,
              run_id: id,
              ...(await repositoryActions(s, run.repo_id, "write")),
            },
          ),
      ),
    );
  });
  router.post("/jobs/:id/rerun", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id);
    await requireOperation(db, "rerun");
    const job = (
      await db.pool.query(
        "SELECT j.*,r.name,w.attempt AS run_attempt FROM jobs j JOIN repositories r ON r.id=j.repo_id JOIN workflow_runs w ON w.id=j.run_id WHERE j.id=$1",
        [id],
      )
    ).rows[0];
    if (!job) {
      res.sendStatus(404);
      return;
    }
    res.status(202).json(
      await record(
        "rerun",
        String(job.run_id),
        job.repo_id,
        res.locals.session.userId,
        { attempt: job.run_attempt, jobId: id },
        async () =>
          s.github.api.request(
            "POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun",
            {
              owner: s.github.c.github.owner,
              repo: job.name,
              job_id: id,
              ...(await repositoryActions(s, job.repo_id, "write")),
            },
          ),
      ),
    );
  });
  router.post("/workflows/:id/dispatch", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id),
      input = z
        .strictObject({
          ref: z
            .string()
            .min(1)
            .max(255)
            .regex(/^[A-Za-z0-9._/-]+$/),
          inputs: z
            .record(z.string().max(100), z.string().max(4096))
            .default({}),
        })
        .parse(req.body);
    if (Object.keys(input.inputs).length > 25)
      throw new HttpError(400, "At most 25 workflow inputs are supported");
    await requireOperation(db, "dispatch");
    const w = (
      await db.pool.query(
        "SELECT w.*,r.name AS repo_name FROM workflows w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1",
        [id],
      )
    ).rows[0];
    if (!w) {
      res.sendStatus(404);
      return;
    }
    res.status(202).json(
      await record(
        "dispatch",
        String(id),
        w.repo_id,
        res.locals.session.userId,
        { ref: input.ref, since: Date.now() },
        async () =>
          s.github.api.request(
            "POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches",
            {
              owner: s.github.c.github.owner,
              repo: w.repo_name,
              workflow_id: id,
              ...(await repositoryActions(s, w.repo_id, "write")),
              ...input,
            },
          ),
      ),
    );
  });
  router.post("/workflows/:id/state", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id),
      input = z.strictObject({ enabled: z.boolean() }).parse(req.body),
      kind = input.enabled ? "enable" : "disable";
    await requireOperation(db, kind);
    const w = (
      await db.pool.query(
        "SELECT w.*,r.name AS repo_name FROM workflows w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1",
        [id],
      )
    ).rows[0];
    if (!w) {
      res.sendStatus(404);
      return;
    }
    res.status(202).json(
      await record(
        kind,
        String(id),
        w.repo_id,
        res.locals.session.userId,
        {},
        async () =>
          s.github.api.request(
            `PUT /repos/{owner}/{repo}/actions/workflows/{workflow_id}/${kind}`,
            {
              owner: s.github.c.github.owner,
              repo: w.repo_name,
              workflow_id: id,
              ...(await repositoryActions(s, w.repo_id, "write")),
            },
          ),
      ),
    );
  });
  router.get("/runs/:id/artifacts", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const run = (
      await db.pool.query(
        "SELECT r.name,r.id AS repo_id FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1",
        [id],
      )
    ).rows[0];
    if (!run) {
      res.sendStatus(404);
      return;
    }
    const data = (
      await s.github.api.request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts",
        {
          owner: s.github.c.github.owner,
          repo: run.name,
          run_id: id,
          per_page: 100,
          ...(await repositoryActions(s, run.repo_id, "read")),
        },
      )
    ).data;
    res.json({
      items: data.artifacts.map((a) => ({
        id: a.id,
        name: a.name,
        sizeInBytes: a.size_in_bytes,
        expired: a.expired,
        createdAt: a.created_at,
        expiresAt: a.expires_at,
      })),
    });
  });
  // Downloads return a short-lived GitHub-signed URL to an authenticated administrator only.
  router.post("/runs/:id/artifacts/:artifact/download", async (req, res) => {
    const s = configured(res);
    if (!s) return;
    const id = z.coerce.number().int().positive().parse(req.params.id),
      artifact = z.coerce.number().int().positive().parse(req.params.artifact);
    const run = (
      await db.pool.query(
        "SELECT r.name,r.id AS repo_id FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1",
        [id],
      )
    ).rows[0];
    if (!run) {
      res.sendStatus(404);
      return;
    }
    const authorization = await repositoryActions(s, run.repo_id, "read");
    const owned = await s.github.api.request(
      "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}",
      {
        owner: s.github.c.github.owner,
        repo: run.name,
        artifact_id: artifact,
        ...authorization,
      },
    );
    if (owned.data.workflow_run?.id !== id) {
      res.sendStatus(404);
      return;
    }
    const url = await signedLocation(
      s,
      "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}",
      {
        owner: s.github.c.github.owner,
        repo: run.name,
        artifact_id: artifact,
        archive_format: "zip",
        ...authorization,
      },
    );
    await transaction(db, (c) =>
      audit(
        c,
        res.locals.session.userId,
        "artifact.download",
        String(artifact),
        { runId: id },
      ),
    );
    res.json({ url });
  });
  const logs =
    (kind: "runs" | "jobs") =>
    async (req: express.Request, res: express.Response) => {
      const s = configured(res);
      if (!s) return;
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const row = (
        await db.pool.query(
          kind === "runs"
            ? "SELECT r.name,r.id AS repo_id FROM workflow_runs w JOIN repositories r ON r.id=w.repo_id WHERE w.id=$1"
            : "SELECT r.name,r.id AS repo_id FROM jobs j JOIN repositories r ON r.id=j.repo_id WHERE j.id=$1",
          [id],
        )
      ).rows[0];
      if (!row) {
        res.sendStatus(404);
        return;
      }
      const url = await signedLocation(
        s,
        kind === "runs"
          ? "GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs"
          : "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
        {
          owner: s.github.c.github.owner,
          repo: row.name,
          ...(await repositoryActions(s, row.repo_id, "read")),
          ...(kind === "runs" ? { run_id: id } : { job_id: id }),
        },
      );
      await transaction(db, (c) =>
        audit(c, res.locals.session.userId, "logs.download", `${kind}:${id}`),
      );
      res.json({ url });
    };
  router.post("/runs/:id/logs", logs("runs"));
  router.post("/jobs/:id/logs", logs("jobs"));
  return router;
}
/**
 * Confirms submitted operations from synchronized GitHub state. Operations are reported as
 * confirmed only when GitHub shows the result; otherwise they become unconfirmed after 15 minutes.
 */
export async function confirmOperations(db: DB) {
  const rows = (
    await db.pool.query(
      "SELECT * FROM github_operations WHERE state='pending' ORDER BY created_at LIMIT 100",
    )
  ).rows;
  for (const op of rows) {
    let confirmed = false;
    if (op.kind === "cancel") {
      const run = (
        await db.pool.query(
          "SELECT status,conclusion FROM workflow_runs WHERE id=$1",
          [op.target],
        )
      ).rows[0];
      confirmed = run?.status === "completed" && run.conclusion === "cancelled";
    } else if (op.kind === "rerun" || op.kind === "rerun-failed") {
      const run = (
        await db.pool.query("SELECT attempt FROM workflow_runs WHERE id=$1", [
          op.target,
        ])
      ).rows[0];
      confirmed = !!run && run.attempt > Number(op.detail.attempt ?? 0);
    } else if (op.kind === "dispatch") {
      confirmed = !!(
        await db.pool.query(
          "SELECT 1 FROM workflow_runs WHERE workflow_id=$1 AND event='workflow_dispatch' AND (metadata->>'created_at')::timestamptz>=$2::timestamptz-interval '5 seconds'",
          [op.target, op.created_at],
        )
      ).rowCount;
    } else {
      const w = (
        await db.pool.query("SELECT state FROM workflows WHERE id=$1", [
          op.target,
        ])
      ).rows[0];
      confirmed =
        op.kind === "enable"
          ? w?.state === "active"
          : String(w?.state ?? "").startsWith("disabled");
    }
    if (confirmed)
      await db.pool.query(
        "UPDATE github_operations SET state='confirmed',updated_at=now() WHERE id=$1",
        [op.id],
      );
    else if (Date.now() - new Date(op.created_at).getTime() > 15 * 60000)
      await db.pool.query(
        "UPDATE github_operations SET state='unconfirmed',error='GitHub has not reported the requested result yet',updated_at=now() WHERE id=$1",
        [op.id],
      );
  }
}
