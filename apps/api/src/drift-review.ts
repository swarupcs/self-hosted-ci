import express from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { policySchema } from "@self-hosted-ci/shared";
import type { GitHubSync } from "./github.js";
import type { Environment } from "./config.js";
import { audit } from "./queue.js";
import { conflict, notFound } from "./errors.js";
import { recentAuth } from "./routes/auth.js";
import { observedVisibility } from "./repository-policy.js";
import { inspectWorkflowFile } from "./inventory.js";
import {
  publishMigrationDraft,
  readWorkflowHead,
} from "./workflow-migration.js";
import type { PoolClient } from "pg";

const id = z.string().regex(/^\d{1,18}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const change = z.object({
  workflowId: z.number().int().positive(),
  before: sha,
  after: sha,
});
const changes = z.object({ revisions: z.array(change).default([]) });

export function exactWorkflowDiff(path: string, before: string, after: string) {
  const lines = (source: string) => source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const old = lines(before),
    next = lines(after);
  let head = 0,
    tail = 0;
  while (head < Math.min(old.length, next.length) && old[head] === next[head])
    head++;
  if (head === old.length && head === next.length) return "";
  while (
    tail < Math.min(old.length, next.length) - head &&
    old.at(-1 - tail) === next.at(-1 - tail)
  )
    tail++;
  const oldCount = old.length - head - tail,
    newCount = next.length - head - tail;
  const render = (prefix: string, rows: string[]) =>
    rows
      .map(
        (row) =>
          prefix +
          row +
          (row.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"),
      )
      .join("");
  return (
    `--- a/${path}\n+++ b/${path}\n@@ -${oldCount ? head + 1 : head},${oldCount} +${newCount ? head + 1 : head},${newCount} @@\n` +
    render("-", old.slice(head, head + oldCount)) +
    render("+", next.slice(head, head + newCount))
  );
}

export function driftReview(
  db: DB,
  env: Environment,
  sync?: GitHubSync,
): express.Router {
  const routes = express.Router();
  routes.get("/workflow-drift", async (_req, res) => {
    const [events, reviewers] = await Promise.all([
      db.pool
        .query(`SELECT a.id::text, a.created_at AS "observedAt",r.name AS repository,a.detail,c.value AS review
        FROM audit_logs a LEFT JOIN repositories r ON r.id::text=a.target
        LEFT JOIN system_settings c ON c.key='workflow-drift-review:' || a.id::text
        WHERE a.action='repository.workflow-drift'
        ORDER BY (coalesce(c.value->>'state','open') IN ('open','in-review')) DESC,a.created_at DESC,a.id DESC LIMIT 100`),
      db.pool.query("SELECT id,email FROM users ORDER BY email LIMIT 100"),
    ]);
    res.json({ items: events.rows, reviewers: reviewers.rows });
  });
  routes.patch("/workflow-drift/:id", async (req, res) => {
    const event = id.parse(req.params.id);
    const input = z
      .strictObject({
        state: z.enum(["open", "in-review", "resolved", "dismissed"]),
        assignee: z.uuid().nullable(),
      })
      .parse(req.body);
    await transaction(db, async (c) => {
      if (
        !(
          await c.query(
            "SELECT 1 FROM audit_logs WHERE id=$1 AND action='repository.workflow-drift' FOR SHARE",
            [event],
          )
        ).rowCount
      )
        throw notFound();
      if (
        input.assignee &&
        !(await c.query("SELECT 1 FROM users WHERE id=$1", [input.assignee]))
          .rowCount
      )
        throw notFound("Reviewer not found");
      const review = { ...input, updatedAt: new Date().toISOString() };
      await c.query(
        "INSERT INTO system_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ["workflow-drift-review:" + event, JSON.stringify(review)],
      );
      await audit(
        c,
        res.locals.session.userId,
        "repository.workflow-drift.review",
        event,
        review,
      );
    });
    res.sendStatus(204);
  });

  async function preview(
    event: string,
    workflowId: string,
    client?: PoolClient,
  ) {
    if (!sync) throw conflict("GitHub App is unavailable");
    const {
      rows: [row],
    } = await (client ?? db.pool).query(
      `SELECT a.detail,r.id,r.name,r.eligible,r.metadata,r.policy,w.path,w.state
      FROM audit_logs a JOIN repositories r ON r.id::text=a.target
      JOIN workflows w ON w.repo_id=r.id AND w.id=$2
      WHERE a.id=$1 AND a.action='repository.workflow-drift' ${client ? "FOR SHARE OF r,w" : ""}`,
      [event, workflowId],
    );
    if (
      !row ||
      !row.eligible ||
      row.metadata?.installed !== true ||
      row.metadata?.visibilityPending ||
      observedVisibility(row) !== "private"
    )
      throw notFound("Private repository workflow review unavailable");
    const revision = changes
      .safeParse(row.detail)
      .data?.revisions.find((item) => String(item.workflowId) === workflowId);
    if (!revision)
      throw conflict("This event has no recorded pair of source revisions");
    const branch = z
      .string()
      .min(1)
      .max(255)
      .parse(row.metadata?.default_branch);
    const target = {
      repoId: Number(row.id),
      repo: row.name,
      path: row.path,
      branch,
      workflowId: Number(workflowId),
      job: row.path.split("/").at(-1) as string,
      profile: "node",
      instance: sync.github.c.instance?.name ?? "personal-ci",
      driftRepair: true,
    };
    const head = await readWorkflowHead(sync.github, target);
    const blob = async (fileSha: string) => {
      const { data } = await sync.github.api.rest.git.getBlob({
        ...head.base,
        file_sha: fileSha,
      });
      if (
        data.encoding !== "base64" ||
        data.size === null ||
        data.size > 256 * 1024 ||
        data.content.length > 360_000
      )
        throw conflict(
          "Recorded workflow source unavailable or exceeds the preview limit",
        );
      const bytes = Buffer.from(data.content, "base64");
      const digest = createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex");
      const text = bytes.toString("utf8");
      if (digest !== fileSha || !Buffer.from(text).equals(bytes))
        throw conflict("Recorded source could not be verified");
      return text;
    };
    const [before, after] = await Promise.all([
      blob(revision.before),
      blob(revision.after),
    ]);
    const policy = policySchema.safeParse(row.policy).data;
    const canRestore =
      head.blob === revision.after &&
      !!policy?.trusted &&
      row.state === "active" &&
      !inspectWorkflowFile(before, target.instance).warnings.some((message) =>
        message.includes("never route"),
      );
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          event,
          workflowId,
          head.baseSha,
          revision.before,
          revision.after,
        ]),
      )
      .digest("hex");
    return { target, head, before, after, canRestore, fingerprint };
  }
  routes.get("/workflow-drift/:id/:workflowId/diff", async (req, res) => {
    const p = await preview(
      id.parse(req.params.id),
      id.parse(req.params.workflowId),
    );
    res.json({
      observed: exactWorkflowDiff(p.target.path, p.before, p.after),
      repair: p.canRestore
        ? exactWorkflowDiff(p.target.path, p.after, p.before)
        : null,
      fingerprint: p.canRestore ? p.fingerprint : null,
    });
  });
  routes.post(
    "/workflow-drift/:id/:workflowId/fix",
    recentAuth(env),
    async (req, res) => {
      const event = id.parse(req.params.id),
        workflow = id.parse(req.params.workflowId);
      const { fingerprint } = z
        .strictObject({
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          confirmed: z.literal(true),
        })
        .parse(req.body);
      const result = await transaction(db, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "workflow-drift-fix:" + event + ":" + workflow,
        ]);
        const p = await preview(event, workflow, c);
        if (!p.canRestore || p.fingerprint !== fingerprint)
          throw conflict("The workflow changed. Refresh the repair preview.");
        const result = await publishMigrationDraft(sync!.github, p.target, {
          ...p.head,
          next: p.before,
          fingerprint,
          line: 0,
          before: "",
          after: "",
          variable: undefined,
        });
        await audit(
          c,
          res.locals.session.userId,
          "repository.workflow-drift.fix-draft",
          event,
          { workflow, number: result.number },
        );
        return result;
      });
      res.json(result);
    },
  );
  return routes;
}
