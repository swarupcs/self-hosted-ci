import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { Environment } from "./config.js";
import { notificationTarget, signNotification } from "./maintenance.js";
import {
  privateAdmission,
  runAfterRepositoryReview,
} from "./repository-policy.js";

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const settings = z.record(
  id,
  z.strictObject({
    team: z.string().min(1).max(100),
    url: z.url({ protocol: /^https$/ }).max(1000),
    secret: z.string().min(32).max(256),
  }),
);
const routes = (env: Environment) =>
  env.CI_OWNER_ALERTS ? settings.parse(JSON.parse(env.CI_OWNER_ALERTS)) : {};
const prefix = "ci-owner-alert:";
type Run = {
  repo: string;
  workflow: string;
  name: string;
  branch: string;
  id: string;
  attempt: number;
  conclusion: string;
  finished: string;
};
function older(run: Run, previous: Run) {
  return (
    BigInt(run.id) < BigInt(previous.id) ||
    (run.id === previous.id && run.attempt < previous.attempt)
  );
}
type Incident = { first: Run; last: Run; count: number; open: boolean };
type Alert = {
  event: "ci.failure.opened" | "ci.failure.recovered";
  run: Run;
  failures: number;
  incident: string;
};

export async function collectOwnerAlerts(db: DB, env: Environment) {
  const ids = Object.keys(routes(env));
  if (!ids.length) return;
  await transaction(db, async (c) => {
    if (
      !(await c.query("SELECT pg_try_advisory_xact_lock(3458102) AS locked"))
        .rows[0].locked
    )
      return;
    for (const repo of ids) {
      const cursor = prefix + "cursor:" + repo;
      const change = (
        await c.query<{
          value: { finished: string; id: string; attempt: number };
        }>("SELECT value FROM scheduler_state WHERE key=$1", [cursor])
      ).rows[0]?.value;
      const runs = (
        await c.query<Run>(
          `
        SELECT r.id::text AS repo,wr.workflow_id::text AS workflow,coalesce(w.name,'Workflow '||wr.workflow_id::text) AS name,
          wr.branch,wr.id::text,wa.attempt,wa.conclusion,wa.updated_at::text AS finished
        FROM workflow_run_attempts wa JOIN workflow_runs wr ON wr.id=wa.run_id JOIN repositories r ON r.id=wr.repo_id
        LEFT JOIN workflows w ON w.id=wr.workflow_id AND w.repo_id=r.id
        WHERE r.id=$1 AND ${privateAdmission} AND ${runAfterRepositoryReview} AND wr.head_repo_id=r.id
        AND wr.event='push' AND wr.branch=coalesce(r.metadata->>'default_branch','main') AND wr.workflow_id IS NOT NULL
        AND wa.status='completed' AND wa.conclusion IN ('success','failure','timed_out','startup_failure')
        AND (wa.updated_at,wr.id,wa.attempt)>(coalesce($2::timestamptz,now()-interval '1 hour'),$3::bigint,$4::int)
        ORDER BY wa.updated_at,wr.id,wa.attempt LIMIT 100`,
          [
            repo,
            change?.finished ?? null,
            change?.id ?? "0",
            change?.attempt ?? 0,
          ],
        )
      ).rows;
      for (const run of runs) {
        const inserted = await c.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING",
          [
            prefix +
              "seen:" +
              repo +
              ":" +
              run.id +
              ":" +
              run.attempt +
              ":" +
              run.conclusion,
          ],
        );
        if (!inserted.rowCount) continue;
        const key =
          prefix + "group:" + repo + ":" + run.workflow + ":" + run.branch;
        const previous = (
          await c.query<{ value: Incident }>(
            "SELECT value FROM scheduler_state WHERE key=$1",
            [key],
          )
        ).rows[0]?.value;
        const failed = run.conclusion !== "success";

        // Reject a late completion from an older run once a newer run has recovered.
        if (
          previous &&
          older(run, previous.last) &&
          (!previous.open || !failed)
        )
          continue;
        const count =
          failed && previous?.open
            ? previous.count + 1
            : failed
              ? 1
              : (previous?.count ?? 0);
        const first =
          previous && (!failed || previous.open) ? previous.first : run;
        const last =
          previous?.open && older(run, previous.last) ? previous.last : run;
        const incident: Incident = { first, last, count, open: failed };
        await c.query(
          `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
          [key, incident],
        );
        if (Boolean(previous?.open) === failed) continue;
        const alert: Alert = {
          event: failed ? "ci.failure.opened" : "ci.failure.recovered",
          run,
          failures: count,
          incident: repo + ":" + first.id + ":" + first.attempt,
        };
        await c.query(
          `INSERT INTO scheduler_state(key,value) VALUES($1,$2) ON CONFLICT DO NOTHING`,
          [
            prefix +
              "delivery:" +
              repo +
              ":" +
              run.id +
              ":" +
              run.attempt +
              ":" +
              alert.event,
            { alert, attempts: 0 },
          ],
        );
      }
      const last = runs.at(-1);
      if (last)
        await c.query(
          `INSERT INTO scheduler_state(key,value) VALUES($1,$2)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
          [
            cursor,
            { finished: last.finished, id: last.id, attempt: last.attempt },
          ],
        );
    }
  });
}

export async function deliverOwnerAlerts(
  db: DB,
  env: Environment,
  fetcher: typeof fetch = fetch,
) {
  const destinations = routes(env);
  const ids = Object.keys(destinations);
  if (!ids.length) return;
  const c = await db.pool.connect();
  let locked = false;
  try {
    locked = (await c.query("SELECT pg_try_advisory_lock(3458103) AS locked"))
      .rows[0].locked;
    if (!locked) return;
    const pending = (
      await c.query<{ key: string; value: { alert: Alert; attempts: number } }>(
        `
      SELECT s.key,s.value FROM scheduler_state s JOIN repositories r ON r.id=(s.value->'alert'->'run'->>'repo')::bigint
      WHERE s.key LIKE 'ci-owner-alert:delivery:%' AND ${privateAdmission}
      AND s.value->'alert'->'run'->>'repo'=ANY($1::text[]) AND s.updated_at <= now()
      AND (s.value->>'attempts')::int<5 AND NOT (s.value ? 'deliveredAt')
      AND NOT EXISTS (
        SELECT 1 FROM scheduler_state earlier WHERE earlier.key LIKE 'ci-owner-alert:delivery:%'
        AND earlier.value->'alert'->>'incident'=s.value->'alert'->>'incident'
        AND earlier.value->'alert'->>'event'='ci.failure.opened'
        AND s.value->'alert'->>'event'='ci.failure.recovered'
        AND NOT(earlier.value ? 'deliveredAt') AND (earlier.value->>'attempts')::int<5
      ) ORDER BY s.updated_at,s.key LIMIT 2`,
        [ids],
      )
    ).rows;
    let failed = false;
    for (const {
      key,
      value: { alert, attempts },
    } of pending) {
      const destination = destinations[alert.run.repo]!;
      const body = JSON.stringify({
        id: key,
        ...alert,
        team: destination.team,
      });
      const timestamp = Math.floor(Date.now() / 1000);
      try {
        const target = notificationTarget(destination.url)!;
        const response = await fetcher(target.href, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(7000),
          body,
          headers: {
            "Content-Type": "application/json",
            "X-CI-Timestamp": String(timestamp),
            "X-CI-Signature": signNotification(
              body,
              destination.secret,
              timestamp,
            ),
          },
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("Notification rejected");
        await c.query(
          `UPDATE scheduler_state SET value=value||jsonb_build_object('deliveredAt',now()),updated_at=now() WHERE key=$1`,
          [key],
        );
      } catch {
        failed = true;
        await c.query(
          `UPDATE scheduler_state SET value=value||jsonb_build_object('attempts',$2::int),updated_at=now()+$2::int*interval '2 minutes' WHERE key=$1`,
          [key, attempts + 1],
        );
      }
    }
    if (failed) throw new Error("Owner alert delivery deferred");
  } finally {
    try {
      if (locked) await c.query("SELECT pg_advisory_unlock(3458103)");
      c.release();
    } catch {
      c.release(true);
    }
  }
}

export function ownerAlertRoutes(db: DB, env: Environment): express.Router {
  const router = express.Router();
  router.get("/owner-alerts/inbox", async (req, res) => {
    const query = z
      .strictObject({
        repository: id.optional(),
        status: z.enum(["all", "active", "recovered"]).default("active"),
        page: z.coerce.number().int().min(0).max(10000).default(0),
      })
      .parse(req.query);
    const destinations = routes(env);
    const ids = Object.keys(destinations);
    const [repositories, result] = await Promise.all([
      db.pool.query<{ id: string; name: string }>(
        `SELECT r.id::text,r.name FROM repositories r WHERE r.id::text=ANY($1::text[])
          AND ${privateAdmission} ORDER BY r.name,r.id`,
        [ids],
      ),
      db.pool.query<{
        total: number;
        items: (Incident & {
          id: string;
          repositoryId: string;
          repository: string;
        })[];
      }>(
        `
        WITH visible AS (
          SELECT s.key,s.updated_at,r.id::text AS "repositoryId",r.name AS repository,
            concat_ws(':',r.id::text,s.value#>>'{first,id}',s.value#>>'{first,attempt}') AS id,
            s.value->'first' AS first,s.value->'last' AS last,
            (s.value->>'count')::int AS count,(s.value->>'open')::boolean AS open
          FROM scheduler_state s JOIN repositories r ON r.id::text=s.value#>>'{first,repo}'
          WHERE s.key LIKE 'ci-owner-alert:group:%' AND ${privateAdmission}
            AND r.id::text=ANY($1::text[]) AND ($2::text IS NULL OR r.id::text=$2)
            AND (s.value->>'count')::int>0
            AND ($3='all' OR ($3='active')=(s.value->>'open')::boolean)
        )
        SELECT (SELECT count(*)::int FROM visible) AS total,
          coalesce((SELECT jsonb_agg(to_jsonb(batch)-'key'-'updated_at' ORDER BY updated_at DESC,key DESC)
            FROM (SELECT * FROM visible ORDER BY updated_at DESC,key DESC LIMIT 20 OFFSET $4) batch),'[]') AS items`,
        [ids, query.repository ?? null, query.status, query.page * 20],
      ),
    ]);
    const { total, items } = result.rows[0]!;
    res.json({
      total,
      page: query.page,
      pageSize: 20,
      repositories: repositories.rows,
      items: items.map((item) => ({
        ...item,
        team: destinations[item.repositoryId]?.team ?? "",
      })),
    });
  });
  router.get("/repositories/:id/owner-alerts", async (req, res) => {
    const repo = id.parse(req.params.id);
    const route = routes(env)[repo];
    const rows = route
      ? (
          await db.pool.query<{ value: Incident }>(
            `SELECT s.value FROM scheduler_state s JOIN repositories r ON r.id=$1 WHERE s.key LIKE $2 AND ${privateAdmission} ORDER BY s.updated_at DESC LIMIT 20`,
            [repo, prefix + "group:" + repo + ":%"],
          )
        ).rows
      : [];
    res.json({
      team: route?.team ?? null,
      incidents: rows
        .map((row) => row.value)
        .filter((incident) => incident.count > 0),
    });
  });
  return router;
}
