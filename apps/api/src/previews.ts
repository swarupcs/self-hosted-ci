import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import type { Environment } from "./config.js";
import type { GitHubSync } from "./github.js";
import { privateAdmission } from "./repository-policy.js";

const id = z.string().regex(/^[1-9]\d{0,15}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const project = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/),
  projectId: z.string().regex(/^prj_[a-zA-Z0-9]+$/),
});
const setup = z
  .strictObject({
    repositories: z.record(id, project),
    teamId: z
      .string()
      .regex(/^team_[a-zA-Z0-9]+$/)
      .optional(),
    ttlHours: z.number().int().min(1).max(72).default(12),
  })
  .refine(
    ({ repositories }) =>
      new Set(Object.values(repositories).map((p) => p.projectId)).size ===
      Object.keys(repositories).length,
  );
const hook = z.object({
  action: z.enum([
    "opened",
    "reopened",
    "synchronize",
    "labeled",
    "unlabeled",
    "closed",
    "edited",
    "ready_for_review",
    "converted_to_draft",
  ]),
  number: z.number().int().positive(),
  installation: z.object({ id: z.number() }),
  repository: z.object({
    id: z.number().int().positive(),
    private: z.literal(true),
  }),
  pull_request: z.object({ head: z.object({ sha }) }),
});
const prefix = "ci-preview:";
type Identity = { repo: string; pull: number; head: string };
type Preview = Identity & {
  state: "requested" | "building" | "ready" | "failed" | "expired" | "closed";
  expiresAt: string;
  providerId?: string;
  url?: string;
  projectId: string;
  teamId?: string;
};
const deployment = z.object({
  id: z.string().regex(/^dpl_[a-zA-Z0-9]+$/),
  readyState: z.string().optional(),
  state: z.string().optional(),
  url: z
    .string()
    .regex(/^[a-z0-9-]+\.vercel\.app$/i)
    .optional(),
});
const config = (env: Environment) =>
  env.CI_PREVIEW ? setup.parse(JSON.parse(env.CI_PREVIEW)) : undefined;

export async function queuePreview(
  c: PoolClient,
  raw: Buffer,
  env: Environment,
  installation: number,
) {
  const opts = config(env);
  if (!opts || !env.VERCEL_PREVIEW_TOKEN) return;
  const parsed = hook.safeParse(JSON.parse(raw.toString("utf8")));
  if (!parsed.success || parsed.data.installation.id !== installation) return;
  const repo = String(parsed.data.repository.id);
  if (!opts.repositories[repo]) return;
  const pull = parsed.data.number;
  await c.query(
    `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=clock_timestamp()`,
    [
      prefix + "intent:" + repo + ":" + pull,
      { repo, pull, head: parsed.data.pull_request.head.sha },
    ],
  );
}

export async function reconcilePreviews(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
  fetcher: typeof fetch = fetch,
) {
  if (!env.VERCEL_PREVIEW_TOKEN) return;
  const opts = config(env);
  const c = await db.pool.connect();
  let locked = false;
  try {
    locked = (await c.query("SELECT pg_try_advisory_lock(3458101) AS locked"))
      .rows[0].locked;
    if (!locked) return;
    const item = (
      await c.query<{ key: string; value: Identity; version: string }>(`
      SELECT key,value,updated_at::text AS version FROM scheduler_state
      WHERE (key LIKE 'ci-preview:intent:%' OR
       (key LIKE 'ci-preview:record:%' AND value->>'state' IN ('requested','building','ready','failed')))
       AND updated_at<=now()
      ORDER BY CASE
      WHEN key LIKE 'ci-preview:record:%' AND (value->>'expiresAt')::timestamptz<=now() THEN 0
      WHEN key LIKE 'ci-preview:intent:%' THEN 1 ELSE 2 END,updated_at
      LIMIT 1`)
    ).rows[0];
    if (!item) return;
    const { repo, pull } = item.value;
    const key = prefix + "record:" + repo + ":" + pull;
    const old = (
      await c.query<{ value: Preview }>(
        "SELECT value FROM scheduler_state WHERE key=$1",
        [key],
      )
    ).rows[0]?.value;
    const write = async (value: Preview) => {
      await c.query(
        `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=clock_timestamp()`,
        [key, value],
      );
    };
    const finish = async () => {
      if (item.key !== key)
        await c.query(
          "DELETE FROM scheduler_state WHERE key=$1 AND updated_at=$2::timestamptz",
          [item.key, item.version],
        );
    };
    const provider = async (
      path: string,
      method: string,
      teamId?: string,
      body?: unknown,
      params?: Record<string, string>,
    ) => {
      const url = new URL(path, "https://api.vercel.com");
      if (teamId) url.searchParams.set("teamId", teamId);
      for (const [k, v] of Object.entries(params ?? {}))
        url.searchParams.set(k, v);
      const response = await fetcher(url, {
        method,
        redirect: "error",
        headers: {
          Authorization: "Bearer " + env.VERCEL_PREVIEW_TOKEN,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(7000),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (method === "DELETE" && response.status === 404) return null;
      if (!response.ok) throw new Error("Preview provider request failed");
      if (method === "DELETE") return null;
      return response.json();
    };
    const metadata = (p: Preview) =>
      "ci-preview:" + p.repo + ":" + p.pull + ":" + p.head;
    const discover = async (p: Preview) => {
      const result = z
        .object({
          deployments: z.array(
            z.object({
              uid: deployment.shape.id,
              target: z.string().nullable().optional(),
              meta: z.record(z.string(), z.unknown()).optional(),
            }),
          ),
        })
        .parse(
          await provider("/v7/deployments", "GET", p.teamId, undefined, {
            projectId: p.projectId,
            sha: p.head,
            limit: "20",
          }),
        );
      return result.deployments
        .filter((d) => !d.target && d.meta?.ciPreviewKey === metadata(p))
        .map((d) => d.uid);
    };
    const remove = async (p: Preview, state: "closed" | "expired") => {
      const ids = p.providerId ? [p.providerId] : await discover(p);
      for (const deploymentId of ids)
        await provider("/v13/deployments/" + deploymentId, "DELETE", p.teamId);
      await write({ ...p, state, providerId: undefined, url: undefined });
    };
    try {
      const destination = opts?.repositories[repo];
      const repository = (
        await c.query<{ name: string; branch: string }>(
          `SELECT r.name,coalesce(r.metadata->>'default_branch','main') AS branch FROM repositories r WHERE r.id=$1 AND ${privateAdmission}`,
          [repo],
        )
      ).rows[0];
      if (
        old &&
        ["requested", "building", "ready", "failed"].includes(old.state)
      ) {
        if (Date.parse(old.expiresAt) <= Date.now()) {
          await remove(old, "expired");
          await finish();
          return;
        }
        if (
          !repository ||
          !destination ||
          destination.projectId !== old.projectId ||
          old.teamId !== opts?.teamId
        ) {
          await remove(old, "closed");
          await finish();
          return;
        }
      }
      if (!repository || !destination) {
        await finish();
        return;
      }
      if (!sync || Date.now() < sync.github.blockedUntil) return;
      const pr = await sync.github.api.rest.pulls
        .get({
          owner: sync.github.c.github.owner,
          repo: repository.name,
          pull_number: pull,
        })
        .then((r) => r.data)
        .catch((error: unknown) => {
          if ((error as { status?: number })?.status === 404) return null;
          throw error;
        });
      const eligible =
        pr &&
        pr.state === "open" &&
        !pr.draft &&
        pr.base.repo.private &&
        String(pr.base.repo.id) === repo &&
        pr.base.ref === repository.branch &&
        String(pr.head.repo?.id) === repo &&
        ["OWNER", "MEMBER", "COLLABORATOR"].includes(pr.author_association) &&
        pr.labels.some((label) => label.name === "ci-preview") &&
        sha.safeParse(pr.head.sha).success;
      if (
        old &&
        !["expired", "closed"].includes(old.state) &&
        (!eligible || pr.head.sha !== old.head)
      )
        await remove(old, "closed");
      if (
        !eligible ||
        (old?.head === pr.head.sha &&
          ["closed", "expired", "failed"].includes(old.state))
      ) {
        if (old?.state === "failed" && eligible) await write(old);
        await finish();
        return;
      }
      const preview: Preview =
        old?.head === pr.head.sha
          ? old
          : {
              repo,
              pull,
              head: pr.head.sha,
              projectId: destination.projectId,
              teamId: opts?.teamId,
              expiresAt: new Date(
                Date.now() + (opts?.ttlHours ?? 12) * 3600000,
              ).toISOString(),
              state: "requested",
            };
      if (!preview.providerId) {
        const protection = z
          .object({
            deploymentType: z.enum([
              "all",
              "all_except_custom_domains",
              "preview",
              "prod_deployment_urls_and_all_previews",
            ]),
          })
          .nullish();
        const details = z
          .object({
            id: project.shape.projectId,
            link: z.object({
              type: z.literal("github"),
              repoId: z.union([z.number(), z.string()]),
            }),
            ssoProtection: protection,
            passwordProtection: protection,
          })
          .parse(
            await provider(
              "/v9/projects/" + preview.projectId,
              "GET",
              preview.teamId,
            ),
          );
        if (
          details.id !== preview.projectId ||
          String(details.link.repoId) !== repo ||
          (!details.ssoProtection && !details.passwordProtection)
        )
          throw new Error(
            "Preview project must be linked to the repository and protected",
          );
      }
      let remote;
      if (preview.providerId)
        remote = await provider(
          "/v13/deployments/" + preview.providerId,
          "GET",
          preview.teamId,
        );
      else {
        if (preview !== old) await write(preview);
        const existing = (await discover(preview))[0];
        remote = existing
          ? await provider(
              "/v13/deployments/" + existing,
              "GET",
              preview.teamId,
            )
          : await provider(
              "/v13/deployments",
              "POST",
              preview.teamId,
              {
                name: destination.name,
                project: destination.projectId,
                gitSource: {
                  type: "github",
                  repoId: repo,
                  ref: pr.head.ref,
                  sha: preview.head,
                },
                meta: { ciPreviewKey: metadata(preview) },
              },
              { forceNew: "1" },
            );
      }
      const d = deployment.parse(remote);
      const status = d.readyState ?? d.state;
      await write({
        ...preview,
        providerId: d.id,
        state:
          status === "READY" && d.url
            ? "ready"
            : status === "ERROR" || status === "CANCELED"
              ? "failed"
              : "building",
        url: status === "READY" && d.url ? "https://" + d.url : undefined,
      });
      await finish();
    } catch {
      if (item.key !== key)
        await c.query(
          "UPDATE scheduler_state SET updated_at=now()+interval '2 minutes' WHERE key=$1 AND value->>'state'='requested'",
          [key],
        );
      await c.query(
        "UPDATE scheduler_state SET updated_at=now()+interval '2 minutes' WHERE key=$1 AND updated_at=$2::timestamptz",
        [item.key, item.version],
      );
      throw new Error("Preview reconciliation deferred");
    }
  } finally {
    try {
      if (locked) await c.query("SELECT pg_advisory_unlock(3458101)");
      c.release();
    } catch {
      c.release(true);
    }
  }
}

export function previewRoutes(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/repositories/:id/previews", async (req, res) => {
    const repo = id.parse(req.params.id);
    const configured = !!(
      env.VERCEL_PREVIEW_TOKEN && config(env)?.repositories[repo]
    );
    const rows = configured
      ? (
          await db.pool.query<{ value: Preview }>(
            `SELECT s.value FROM scheduler_state s JOIN repositories r ON r.id=$1 WHERE s.key LIKE $2 AND ${privateAdmission}
       ORDER BY s.updated_at DESC LIMIT 20`,
            [repo, prefix + "record:" + repo + ":%"],
          )
        ).rows
      : [];
    res.json({
      configured,
      previews: rows.map(({ value: p }) => ({
        pull: p.pull,
        head: p.head,
        state: p.state,
        expiresAt: p.expiresAt,
        url:
          p.state === "ready" && Date.parse(p.expiresAt) > Date.now()
            ? p.url
            : undefined,
      })),
    });
  });
  return router;
}
