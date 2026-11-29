import express from "express";
import { z } from "zod";
import type { DB } from "@self-hosted-ci/database";
import type { GitHubSync } from "./github.js";
import { conflict, HttpError, notFound } from "./errors.js";

const id = z.string().regex(/^\d{1,18}$/);

const stepKind = (name: string) => {
  if (/checkout/i.test(name)) return "checkout";
  if (
    /install.*(?:dependencies|pnpm|npm|yarn)|(?:pnpm install|npm ci|yarn install)/i.test(
      name,
    )
  )
    return "dependencies";
  if (/lint|typecheck|type check/i.test(name)) return "validation";
  if (/test|playwright/i.test(name)) return "test";
  if (/build|compile/i.test(name)) return "build";
  if (/upload.*artifact/i.test(name)) return "artifacts";
  return "other";
};

export function workflowPerformance(steps: unknown) {
  if (!Array.isArray(steps)) return [];
  return steps
    .flatMap((item) => {
      if (
        !item ||
        typeof item.name !== "string" ||
        !item.started_at ||
        !item.completed_at
      )
        return [];
      const seconds =
        (Date.parse(item.completed_at) - Date.parse(item.started_at)) / 1000;
      return Number.isFinite(seconds) && seconds >= 0
        ? [{ name: item.name, kind: stepKind(item.name), seconds }]
        : [];
    })
    .slice(0, 100);
}

export function affectedSuggestions(paths: string[]) {
  const touchesFoundation = paths.some((file) =>
    /(?:^|\/)(?:[^/]*(?:lock|lockfile)\.(?:ya?ml|json|lock)|(?:bun|uv|Cargo|yarn)\.lock|turbo\.json|package\.json|tsconfig[^/]*\.json|migrations\/|\.github\/|infra\/)/i.test(
      file,
    ),
  );
  const workspaces = [
    ...new Set(
      paths
        .map((path) => path.match(/^(?:apps|packages)\/[^/]+/)?.[0])
        .filter(Boolean),
    ),
  ].sort();
  return {
    workspaces,
    touchesFoundation,
    recommendations: [
      ...(touchesFoundation
        ? [
            "Run the existing full validation for shared, dependency or infrastructure changes.",
          ]
        : []),
      ...(workspaces.length
        ? [
            "Review the workspace dependency graph and include dependents when adopting affected builds.",
          ]
        : []),
      "Keep required GitHub checks and review path filters against the actual repository structure before changing workflows.",
    ],
  };
}

export function performanceRoutes(db: DB, sync?: GitHubSync): express.Router {
  const router = express.Router();
  const github = () => {
    if (!sync) throw new HttpError(503, "GitHub App is not configured");
    return sync.github;
  };
  const repo = async (repoId: string) => {
    const row = (
      await db.pool.query(
        "SELECT name,eligible FROM repositories WHERE id=$1",
        [repoId],
      )
    ).rows[0];
    if (!row) throw notFound("Repository not found");
    if (!row.eligible) throw conflict("Repository is no longer eligible");
    return { owner: github().c.github.owner, repo: row.name as string };
  };
  router.get("/repositories/:id/cache", async (req, res) => {
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(1)
      .parse(req.query.page);
    const scope = await repo(id.parse(req.params.id));
    try {
      const { data } = await github().api.request(
        "GET /repos/{owner}/{repo}/actions/caches",
        {
          ...scope,
          page,
          per_page: 25,
          sort: "last_accessed_at",
          direction: "desc",
        },
      );
      res.json({
        backend: "GitHub Actions",
        total: data.total_count,
        entries: data.actions_caches,
        page,
      });
    } catch {
      throw new HttpError(
        502,
        "GitHub cache inventory is unavailable. Check Actions read permission and GitHub API budget.",
      );
    }
  });
  router.get("/runs/:id/affected", async (req, res) => {
    const run = (
      await db.pool.query(
        "SELECT repo_id,head_repo_id,metadata FROM workflow_runs WHERE id=$1",
        [id.parse(req.params.id)],
      )
    ).rows[0];
    if (!run) throw notFound("Workflow run not found");
    if (run.repo_id !== run.head_repo_id)
      throw conflict("Only same-repository comparisons are supported");
    const head = z
      .string()
      .regex(/^[a-f\d]{40}$/i)
      .parse(run.metadata.head_sha);
    const base = z
      .string()
      .regex(/^[a-f\d]{40}$/i)
      .parse(req.query.base);
    const scope = await repo(run.repo_id);
    const { data } = await github().api.request(
      "GET /repos/{owner}/{repo}/compare/{basehead}",
      { ...scope, basehead: `${base}...${head}`, per_page: 1 },
    );
    const files = (data.files ?? []).flatMap((file) => [
      file.filename,
      ...(file.previous_filename ? [file.previous_filename] : []),
    ]);
    res.json({
      comparison: { base, head },
      files: files.length,
      limited: (data.files?.length ?? 0) >= 300,
      ...affectedSuggestions(files),
    });
  });
  router.get("/analytics/steps", async (req, res) => {
    const input = z
      .object({
        hours: z.coerce.number().int().min(1).max(2160).default(168),
        from: z.iso.datetime().optional(),
        to: z.iso.datetime().optional(),
        repo: id.optional(),
        workflow: id.optional(),
        worker: z.uuid().optional(),
        profile: z.string().max(24).optional(),
        architecture: z.enum(["amd64", "arm64"]).optional(),
      })
      .parse(req.query);
    const to = input.to ? new Date(input.to) : new Date();
    const from = input.from
      ? new Date(input.from)
      : new Date(to.getTime() - input.hours * 3_600_000);
    if (from >= to || to.getTime() - from.getTime() > 90 * 86_400_000)
      throw new HttpError(400, "Invalid step analytics date range");
    const rows = (
      await db.pool.query(
        `SELECT j.metadata->'steps' AS steps FROM jobs j JOIN workflow_runs wr ON wr.id=j.run_id
       LEFT JOIN LATERAL (SELECT r.server_id,p.name,p.architecture FROM runner_instances r JOIN runner_profiles p ON p.id=r.profile_id
         WHERE r.actual_job_id=j.id ORDER BY r.created_at DESC LIMIT 1) runner ON true
       WHERE j.status='completed' AND j.updated_at BETWEEN $1 AND $7
       AND ($2::bigint IS NULL OR j.repo_id=$2) AND ($3::bigint IS NULL OR wr.workflow_id=$3)
       AND ($4::uuid IS NULL OR runner.server_id=$4) AND ($5::text IS NULL OR runner.name=$5)
       AND ($6::text IS NULL OR runner.architecture=$6) AND j.metadata ? 'steps'
       ORDER BY j.updated_at DESC LIMIT 1001`,
        [
          from,
          input.repo ?? null,
          input.workflow ?? null,
          input.worker ?? null,
          input.profile ?? null,
          input.architecture ?? null,
          to,
        ],
      )
    ).rows;
    const grouped = new Map<string, number[]>();
    for (const row of rows.slice(0, 1000)) {
      const totals = new Map<string, number>();
      for (const step of workflowPerformance(row.steps))
        totals.set(step.kind, (totals.get(step.kind) ?? 0) + step.seconds);
      for (const [kind, total] of totals) {
        const existing = grouped.get(kind) ?? [];
        existing.push(total);
        grouped.set(kind, existing);
      }
    }
    res.json({
      limited: rows.length > 1000,
      jobs: Math.min(rows.length, 1000),
      stages: [...grouped].map(([stage, times]) => {
        times.sort((a, b) => a - b);
        const percentile = (p: number) =>
          times[Math.ceil(times.length * p) - 1];
        return {
          stage,
          samples: times.length,
          p50: percentile(0.5),
          p95: times.length >= 20 ? percentile(0.95) : null,
          p99: times.length >= 100 ? percentile(0.99) : null,
        };
      }),
    });
  });
  return router;
}
