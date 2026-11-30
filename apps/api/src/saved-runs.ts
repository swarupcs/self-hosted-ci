import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { conflict, notFound } from "./errors.js";
import { privateAdmission } from "./repository-policy.js";
import type { Session } from "./types.js";

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const limit = 100;
const accessible = `wr.head_repo_id=r.id AND ${privateAdmission}`;

export function savedRunRoutes(db: DB): express.Router {
  const router = express.Router();
  router.get("/saved-runs", async (_req, res) => {
    const { userId } = res.locals.session as Session;
    const { rows } = await db.pool.query(
      `
      SELECT wr.id::text,r.name AS repository,wr.metadata->>'name' AS name,
        wr.branch,wr.status,wr.conclusion,s.created_at AS "savedAt"
      FROM saved_runs s JOIN workflow_runs wr ON wr.id=s.run_id JOIN repositories r ON r.id=wr.repo_id
      WHERE s.user_id=$1 AND ${accessible} ORDER BY s.created_at DESC,wr.id DESC LIMIT $2`,
      [userId, limit],
    );
    res.json({ runs: rows, limit });
  });
  router.put("/saved-runs/:id", async (req, res) => {
    const runId = id.parse(req.params.id);
    const { userId } = res.locals.session as Session;
    await transaction(db, async (c) => {
      const owner = await c.query(
        "SELECT 1 FROM users WHERE id=$1 FOR UPDATE",
        [userId],
      );
      if (!owner.rowCount) throw notFound("Administrator account unavailable");
      const run = await c.query(
        `SELECT 1 FROM workflow_runs wr JOIN repositories r ON r.id=wr.repo_id
        WHERE wr.id=$1 AND ${accessible} FOR SHARE OF wr,r`,
        [runId],
      );
      if (!run.rowCount) throw notFound("Private workflow run unavailable");
      await c.query(
        `DELETE FROM saved_runs s USING workflow_runs wr,repositories r
        WHERE s.user_id=$1 AND s.run_id=wr.id AND r.id=wr.repo_id AND (${accessible}) IS NOT TRUE`,
        [userId],
      );
      const {
        rows: [quota],
      } = await c.query<{ total: number; present: boolean }>(
        "SELECT count(*)::int AS total,coalesce(bool_or(run_id=$2),false) AS present FROM saved_runs WHERE user_id=$1",
        [userId, runId],
      );
      if (quota?.present) return;
      if ((quota?.total ?? 0) >= limit)
        throw conflict("Remove a saved run before saving another");
      await c.query("INSERT INTO saved_runs(user_id,run_id) VALUES($1,$2)", [
        userId,
        runId,
      ]);
    });
    res.sendStatus(204);
  });
  router.delete("/saved-runs/:id", async (req, res) => {
    const { userId } = res.locals.session as Session;
    await db.pool.query(
      "DELETE FROM saved_runs WHERE user_id=$1 AND run_id=$2",
      [userId, id.parse(req.params.id)],
    );
    res.sendStatus(204);
  });
  return router;
}
