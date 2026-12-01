import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import { capabilitiesSchema, compatible } from "@self-hosted-ci/shared";
import type { Environment } from "./config.js";
import type { GitHubSync } from "./github.js";
import { privateAdmission } from "./repository-policy.js";
import { inspectRunnerRouting } from "./inventory.js";
import {
  inspectWorkflowActions,
  readActionContent,
  type ActionUsage,
} from "./workflow-actions.js";
import { desiredRouting } from "./runner-routing.js";
import { conflict, notFound } from "./errors.js";

const numericId = z.string().regex(/^[1-9]\d{0,17}$/);
const pullNumber = z.number().int().min(1).max(2147483647);
const commit = z.string().regex(/^[a-f0-9]{40}$/i);
const pathPattern = /^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/;
const taskPrefix = "workflow-preflight-task:";
const reportPrefix = "workflow-preflight-report:";
const eventSchema = z.object({
  action: z.enum([
    "opened",
    "reopened",
    "synchronize",
    "ready_for_review",
    "edited",
  ]),
  number: pullNumber,
  installation: z.object({ id: z.number().int() }),
  repository: z.object({
    id: z.number().int().positive(),
    private: z.literal(true),
  }),
  pull_request: z.object({ head: z.object({ sha: commit }) }),
});

export async function queueWorkflowPreflight(
  c: PoolClient,
  raw: Buffer,
  env: Environment,
  installation: number,
) {
  if (!env.WORKFLOW_PREFLIGHT_REPOS) return;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  const parsed = eventSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.installation.id !== installation) return;
  const id = String(parsed.data.repository.id);
  if (!env.WORKFLOW_PREFLIGHT_REPOS.split(",").includes(id)) return;
  await c.query(
    `INSERT INTO scheduler_state(key,value) SELECT $1,$3
      FROM repositories r WHERE r.id=$2 AND ${privateAdmission}
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
    [
      taskPrefix + id + ":" + parsed.data.number,
      id,
      {
        repo: id,
        pull: parsed.data.number,
        head: parsed.data.pull_request.head.sha,
      },
    ],
  );
}

type Finding = { job?: string; line?: number; message: string };
type FileResult = { path: string; findings: Finding[]; unavailable?: boolean };
type Report = {
  pull: number;
  head: string;
  branch: string;
  files: FileResult[];
  incomplete: boolean;
  checkedAt: string;
};

async function analyze(
  db: DB,
  sync: GitHubSync,
  repoId: string,
  pull: number,
  expectedHead?: string,
): Promise<Report> {
  const [repository, profiles, servers, workflows] = await Promise.all([
    db.pool.query(
      `SELECT r.name,r.policy,r.metadata FROM repositories r WHERE r.id=$1 AND ${privateAdmission}`,
      [repoId],
    ),
    db.pool.query<{ name: string; architecture: string; image: string }>(
      "SELECT name,architecture,image FROM runner_profiles WHERE approved",
    ),
    db.pool.query(
      "SELECT capabilities FROM servers WHERE state IN ('active','standby')",
    ),
    db.pool.query<{ id: string; path: string }>(
      "SELECT id::text,path FROM workflows WHERE repo_id=$1",
      [repoId],
    ),
  ]);
  const repo = repository.rows[0];
  if (!repo) throw notFound("Private repository is unavailable");
  const api = sync.github.api.rest;
  const params = {
    owner: sync.github.c.github.owner,
    repo: repo.name,
    pull_number: pull,
  };
  const { data: pr } = await api.pulls.get(params);
  if (String(pr.base.repo.id) !== repoId || !pr.base.repo.private)
    throw conflict("Pull request repository identity changed");
  const head = commit.parse(pr.head.sha);
  if (expectedHead && expectedHead !== head)
    throw conflict("A newer pull request revision is available");
  const branch = pr.base.ref;
  const changed = await api.pulls.listFiles({ ...params, per_page: 100 });
  const candidates = changed.data.filter(
    ({ filename, previous_filename }) =>
      pathPattern.test(filename) ||
      (!!previous_filename && pathPattern.test(previous_filename)),
  );
  const workerImages = servers.rows.flatMap((row) => {
    const cap = capabilitiesSchema.safeParse(row.capabilities).data;
    return cap?.verified
      ? cap.images
          .filter(({ verified }) => verified)
          .map(({ image }) => cap.architecture + "|" + image)
      : [];
  });
  const instance = sync.github.c.instance?.name ?? "personal-ci";
  const actionRefs = new Map<string, ActionUsage[]>();
  const files = await Promise.all(
    candidates.slice(0, 12).map(async (file): Promise<FileResult> => {
      const path = pathPattern.test(file.filename)
        ? file.filename
        : file.previous_filename!;
      if (file.status === "removed" || !pathPattern.test(file.filename))
        return {
          path,
          findings: [
            {
              message:
                "This workflow leaves the workflow directory. Review required checks before merging.",
            },
          ],
        };
      try {
        const { data } = await api.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path,
          ref: head,
        });
        if (
          Array.isArray(data) ||
          data.type !== "file" ||
          data.encoding !== "base64" ||
          data.size > 256_000
        )
          throw new Error("Unsupported workflow content");
        const inspection = inspectRunnerRouting(
          Buffer.from(data.content, "base64").toString("utf8"),
          instance,
        );
        const findings: Finding[] = inspection.warnings.map((message) => ({
          message,
        }));
        if (inspection.dynamicReference)
          findings.push({
            message: "Dynamic routing variables require manual review.",
          });
        const workflowId = workflows.rows.find((row) => row.path === path)?.id;
        const desired = desiredRouting(
          repo.policy,
          true,
          workflowId ? Number(workflowId) : undefined,
          repo.metadata,
        );
        const actionJobs = new Set<string>();
        for (const item of inspection.jobs) {
          const guarded = inspection.guardedJobs.find(
            (job) => job.name === item.name,
          );
          if (item.runner === "github-hosted" && !guarded) continue;
          actionJobs.add(item.name);
          const add = (message: string) =>
            findings.push({
              job: item.name.slice(0, 120),
              line: item.line,
              message,
            });
          for (const reason of item.reasons) {
            if (
              guarded &&
              reason === "Uses GitHub-hosted or unresolved runner selection"
            )
              continue;
            add(reason);
          }
          if (guarded && guarded.branch !== branch)
            add(
              "Automatic routing targets a different branch from this pull request.",
            );
          if (item.runner !== "platform" && !guarded) continue;
          if (desired === "github-hosted" && !guarded)
            add(
              "This job requests a self-hosted runner but repository routing prefers GitHub-hosted execution.",
            );
          const matches = profiles.rows.filter((profile) =>
            compatible(
              guarded?.labels ?? item.labels,
              profile.name,
              profile.architecture,
              instance,
            ),
          );
          if (!matches.length)
            add("No approved runner profile matches these labels.");
          else if (
            !matches.some((profile) =>
              workerImages.includes(profile.architecture + "|" + profile.image),
            )
          )
            add(
              "No active or standby worker has verified an image for these labels.",
            );
        }
        actionRefs.set(
          path,
          inspection.actionReferences
            .filter(({ job }) => actionJobs.has(job))
            .slice(0, 49)
            .map((usage) => ({ ...usage, workflow: path })),
        );
        return {
          path,
          findings: findings.slice(0, 50),
          unavailable: findings.length > 50 || undefined,
        };
      } catch {
        return {
          path,
          unavailable: true,
          findings: [
            {
              message:
                "Could not inspect the workflow at the pinned commit. Review the file and GitHub App Contents read access.",
            },
          ],
        };
      }
    }),
  );
  const actions = await inspectWorkflowActions(
    { owner: params.owner, repo: params.repo, ref: head },
    files.flatMap(({ path }) => actionRefs.get(path) ?? []).slice(0, 49),
    (path, ref) => {
      if (Date.now() < (sync.github.blockedUntil ?? 0))
        throw new Error("GitHub budget unavailable");
      return readActionContent(() =>
        api.repos.getContent({
          owner: params.owner,
          repo: params.repo,
          path,
          ref,
        }),
      );
    },
  );
  const dockerMessage = "Docker actions are unsupported";
  for (const finding of actions.findings) {
    if (finding.status !== "docker") continue;
    const file = files.find(({ path }) => path === finding.workflow);
    const job = finding.job.slice(0, 120);
    if (
      !file ||
      file.findings.some(
        (existing) =>
          existing.job === job && existing.message === dockerMessage,
      )
    )
      continue;
    if (file.findings.length < 50)
      file.findings.push({ job, message: dockerMessage });
    else file.unavailable = true;
  }
  const { data: latest } = await api.pulls.get(params);
  if (
    latest.head.sha !== head ||
    latest.base.sha !== pr.base.sha ||
    latest.base.ref !== branch ||
    String(latest.base.repo.id) !== repoId ||
    !latest.base.repo.private
  )
    throw conflict(
      "Pull request changed during preflight. Run preflight again.",
    );
  return {
    pull,
    head,
    branch,
    files,
    incomplete:
      pr.changed_files > changed.data.length ||
      candidates.length > 12 ||
      !actions.complete ||
      files.some((file) => file.unavailable),
    checkedAt: new Date().toISOString(),
  };
}

async function recordReport(c: PoolClient, repo: string, report: Report) {
  await c.query(
    `INSERT INTO scheduler_state(key,value) SELECT $1,$3 FROM repositories r WHERE r.id=$2 AND ${privateAdmission}
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
    [reportPrefix + repo + ":" + report.pull, repo, report],
  );
}

export async function reconcilePreflights(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
) {
  if (
    !sync ||
    !env.WORKFLOW_PREFLIGHT_REPOS ||
    Date.now() < sync.github.blockedUntil
  )
    return;
  const c = await db.pool.connect();
  let locked = false;
  try {
    locked = (await c.query("SELECT pg_try_advisory_lock(3458091) AS locked"))
      .rows[0].locked;
    if (!locked) return;
    const task = (
      await c.query<{
        key: string;
        value: { repo: string; pull: number; head: string };
      }>(
        `SELECT key,value FROM scheduler_state WHERE key LIKE $1 AND updated_at>now()-interval '1 day'
        AND coalesce(value->>'retryAt','0')::bigint <= extract(epoch FROM now())::bigint
        AND value->>'repo'=ANY($2::text[]) ORDER BY updated_at LIMIT 1`,
        [taskPrefix + "%", env.WORKFLOW_PREFLIGHT_REPOS.split(",")],
      )
    ).rows[0];
    if (!task) return;
    const { repo, pull, head } = task.value;
    try {
      const report = await analyze(db, sync, repo, pull, head);
      await transaction(db, async (tx) => {
        const removed = await tx.query(
          "DELETE FROM scheduler_state WHERE key=$1 AND value->>'head'=$2",
          [task.key, head],
        );
        if (!removed.rowCount) return;
        if (report.files.length || report.incomplete)
          await recordReport(tx, repo, report);
        else
          await tx.query("DELETE FROM scheduler_state WHERE key=$1", [
            reportPrefix + repo + ":" + report.pull,
          ]);
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "A newer pull request revision is available"
      ) {
        await c.query(
          "DELETE FROM scheduler_state WHERE key=$1 AND value->>'head'=$2",
          [task.key, head],
        );
        return;
      }
      await c.query(
        `UPDATE scheduler_state SET value=value||jsonb_build_object('retryAt', floor(extract(epoch FROM now()))::bigint+600) WHERE key=$1 AND value->>'head'=$2`,
        [task.key, head],
      );
      throw error;
    }
  } finally {
    try {
      if (locked) await c.query("SELECT pg_advisory_unlock(3458091)");
      c.release();
    } catch {
      c.release(true);
    }
  }
}

export function preflightRoutes(db: DB, sync?: GitHubSync): express.Router {
  const router = express.Router();
  router.get("/repositories/:id/preflight", async (req, res) => {
    const repo = numericId.parse(req.params.id);
    const reports = (
      await db.pool.query(
        `SELECT s.value AS report FROM scheduler_state s JOIN repositories r ON r.id=$1
       WHERE s.key LIKE $2 AND ${privateAdmission} ORDER BY s.updated_at DESC LIMIT 20`,
        [repo, reportPrefix + repo + ":%"],
      )
    ).rows.map((row) => row.report);
    res.json({ reports, configured: !!sync });
  });
  router.post("/repositories/:id/preflight", async (req, res) => {
    if (!sync)
      throw conflict("Configure the GitHub App to inspect pull requests");
    const repo = numericId.parse(req.params.id);
    const { pull } = z.strictObject({ pull: pullNumber }).parse(req.body);
    const result = await analyze(db, sync, repo, pull);
    await transaction(db, (c) => recordReport(c, repo, result));
    res.json(result);
  });
  return router;
}
