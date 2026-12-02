import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";
import { requireOperation } from "./actions.js";
import { conflict, HttpError, notFound } from "./errors.js";
import {
  archiveSearchBytes,
  archiveSearchOptions,
  searchSanitizedArchive,
} from "./job-log-search.js";
import {
  evidenceLimit,
  sanitizeLog,
  stripLogControls,
} from "./failure-evidence.js";
import { readGitHubJobLog } from "./github-job-log.js";
import type { GitHubSync } from "./github.js";
import { audit } from "./queue.js";
import { privateAdmission } from "./repository-policy.js";

const jobId = z.string().regex(/^[1-9][0-9]{0,17}$/);
const request = z.strictObject({
  attempt: z.number().int().positive().max(2_147_483_647),
});
const searchRequest = request.extend(archiveSearchOptions);
const maxLine = 2048;

type Job = {
  attempt: number;
  repo: string;
  repoId: string;
  runId: string;
  status: string;
};

async function visibleJob(
  db: DB["pool"] | PoolClient,
  id: string,
  lock = false,
) {
  return (
    await db.query<Job>(
      `SELECT j.attempt,r.name AS repo,r.id::text AS "repoId",j.run_id::text AS "runId",j.status
     FROM jobs j JOIN repositories r ON j.repo_id=r.id
     WHERE j.id=$1 AND ${privateAdmission}${lock ? " FOR SHARE OF j,r" : ""}`,
      [id],
    )
  ).rows[0];
}

/** Discard a cut-off line before masking, so a truncated secret cannot evade redaction. */
export function sanitizedJobPreview(raw: { text: string; capped: boolean }) {
  const complete = raw.capped
    ? raw.text.slice(0, Math.max(0, raw.text.lastIndexOf("\n")))
    : raw.text;
  // Remove multi-line key blocks before dropping oversized lines that could contain their delimiters.
  const bounded = stripLogControls(complete)
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,
      "[redacted private key]",
    )
    .split("\n")
    .map((line) => (line.length > maxLine ? "[Oversized line omitted]" : line))
    .join("\n");
  const text = sanitizeLog(bounded);
  const cropped = text.length > evidenceLimit;
  return {
    text: (cropped
      ? text.slice(0, evidenceLimit).replace(/[^\n]*$/, "")
      : text
    ).trimEnd(),
    capped: raw.capped || cropped,
  };
}

export function jobLogPreviewRoutes(
  db: DB,
  sync: GitHubSync | undefined,
  transport = fetch,
): express.Router {
  const router = express.Router();
  const fetching = new Set<string>();
  router.post(
    ["/jobs/:id/log-preview", "/jobs/:id/log-search"],
    async (req, res) => {
      const id = jobId.parse(req.params.id);
      const search = req.path.endsWith("/log-search")
        ? searchRequest.parse(req.body)
        : undefined;
      const { attempt } = search ?? request.parse(req.body);
      res.set("Cache-Control", "private, no-store");
      const row = await visibleJob(db.pool, id);
      if (!row) throw notFound("Private job not found");
      if (row.attempt !== attempt || row.status !== "completed")
        throw conflict(
          "Refresh the job and wait for the requested attempt to complete",
        );
      if (!sync) throw new HttpError(503, "GitHub App is not configured");
      if (Date.now() < sync.github.blockedUntil)
        throw new HttpError(503, "GitHub API budget is temporarily exhausted");
      // GitHub's API client takes safe integer IDs; refuse a value it would silently round.
      if (
        !Number.isSafeInteger(Number(row.repoId)) ||
        !Number.isSafeInteger(Number(id))
      )
        throw conflict("The GitHub job or repository ID is unsupported");
      await requireOperation(db, "logs");
      if (fetching.size >= 2 || fetching.has(id))
        throw new HttpError(
          429,
          "Job log readers are busy. Try again shortly.",
        );
      fetching.add(id);
      try {
        const api = sync.github.api.rest;
        const preview = await (async () => {
          try {
            const authorization = await sync.github.repositoryAuthorization(
              Number(row.repoId),
              { actions: "read" },
            );
            if (!authorization)
              throw new HttpError(
                503,
                "Repository-scoped GitHub App credentials are unavailable",
              );
            const params = {
              owner: sync.github.c.github.owner,
              repo: row.repo,
              ...authorization,
            };
            const { data: repo } = await api.repos.get(params);
            if (!repo.private || String(repo.id) !== row.repoId)
              throw conflict("GitHub repository identity changed");
            const jobParams = { ...params, job_id: Number(id) };
            const { data: job } =
              await api.actions.getJobForWorkflowRun(jobParams);
            if (
              String(job.id) !== id ||
              String(job.run_id) !== row.runId ||
              (job.run_attempt ?? 1) !== attempt ||
              job.status !== "completed"
            )
              throw conflict("GitHub job identity or attempt changed");
            const log = await readGitHubJobLog(
              sync,
              jobParams,
              transport,
              search ? archiveSearchBytes : evidenceLimit,
            );
            return search
              ? searchSanitizedArchive(log, search.query, search.afterLine)
              : sanitizedJobPreview(log);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            const status = (error as { status?: number })?.status;
            if (status === 404 || status === 410)
              throw conflict(
                "GitHub has not made this log available or it has expired",
              );
            throw new HttpError(502, "GitHub job logs are unavailable");
          }
        })();
        await transaction(db, async (c) => {
          const latest = await visibleJob(c, id, true);
          if (
            !latest ||
            latest.repoId !== row.repoId ||
            latest.repo !== row.repo ||
            latest.runId !== row.runId ||
            latest.attempt !== attempt ||
            latest.status !== "completed"
          )
            throw conflict(
              "Repository access or job state changed during log retrieval",
            );
          await audit(
            c,
            res.locals.session.userId,
            search ? "job.logs.searched" : "job.logs.previewed",
            id,
            {
              attempt,
              capped: preview.capped,
            },
          );
        });
        res.json({ attempt, ...preview });
      } finally {
        fetching.delete(id);
      }
    },
  );
  return router;
}
