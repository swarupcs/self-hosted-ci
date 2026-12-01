import express from "express";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { privateAdmission } from "./repository-policy.js";
import { sanitizeLog } from "./failure-evidence.js";
import { conflict, notFound } from "./errors.js";
import {
  ownerAlertActivity,
  ownerAlertHandoff,
  type AlertEvidence,
} from "./owner-alert-activity.js";
import { audit } from "./queue.js";

const numericId = z.string().regex(/^[1-9]\d{0,17}$/);
const incidentId = z
  .string()
  .regex(/^[1-9]\d{0,17}:[1-9]\d{0,17}:[1-9]\d{0,9}$/);
const acknowledgement = z.strictObject({
  note: z.string().trim().max(500).optional(),
});
const filters = z.strictObject({
  repository: numericId.optional(),
  status: z
    .enum(["all", "active", "unacknowledged", "acknowledged", "recovered"])
    .default("active"),
  minimumAge: z.enum(["1h", "24h"]).optional(),
  page: z.coerce.number().int().min(0).max(10000).default(0),
});
const pageSize = 20;
const ackPrefix = "ci-owner-alert:ack:";
const occurrence =
  "concat_ws(':',r.id::text,s.value#>>'{first,id}',s.value#>>'{first,attempt}')";
const visibleGroup = `FROM scheduler_state s JOIN repositories r ON r.id::text=s.value#>>'{first,repo}'
  WHERE s.key LIKE 'ci-owner-alert:group:%' AND ${privateAdmission} AND (s.value->>'count')::int>0`;

export function ownerAlertInbox(
  db: DB,
  configured: () => Record<string, { team: string }>,
  deliveryLimit: number,
): express.Router {
  const router = express.Router();
  router.get("/owner-alerts/inbox", async (req, res) => {
    const query = filters.parse(req.query);
    const destinations = configured();
    const ids = Object.keys(destinations);
    const [repositories, result] = await Promise.all([
      db.pool.query<{ id: string; name: string }>(
        `SELECT r.id::text,r.name FROM repositories r
        WHERE r.id::text=ANY($1::text[]) AND ${privateAdmission} ORDER BY r.name,r.id`,
        [ids],
      ),
      db.pool.query<{
        total: number;
        items: { repositoryId: string; [key: string]: unknown }[];
      }>(
        `
        WITH groups AS (
          SELECT s.key,s.updated_at,r.id::text AS "repositoryId",r.name AS repository,${occurrence} AS id,
            s.value->'first' AS first,s.value->'last' AS last,
            (s.value->>'count')::int AS count,(s.value->>'open')::boolean AS open
          ${visibleGroup}
            AND r.id::text=ANY($1::text[]) AND ($2::text IS NULL OR r.id::text=$2)
            AND ($8::int IS NULL OR (
              (s.value->>'open')::boolean AND
              CASE WHEN pg_input_is_valid(s.value#>>'{first,finished}','timestamptz')
                THEN isfinite((s.value#>>'{first,finished}')::timestamptz)
                 AND (s.value#>>'{first,finished}')::timestamptz<=now()-$8::int*interval '1 hour'
                ELSE false END
            ))
        ), visible AS (
          SELECT g.*,CASE WHEN a.key IS NOT NULL THEN jsonb_build_object('at',a.updated_at,'note',a.value->>'note') END AS acknowledgement
          FROM groups g LEFT JOIN scheduler_state a ON a.key=$6||g.id
          WHERE CASE $3
            WHEN 'active' THEN g.open
            WHEN 'recovered' THEN NOT g.open
            WHEN 'unacknowledged' THEN g.open AND a.key IS NULL
            WHEN 'acknowledged' THEN g.open AND a.key IS NOT NULL
            ELSE true END
        ), batch AS MATERIALIZED (
          SELECT * FROM visible ORDER BY updated_at DESC,key DESC LIMIT $4 OFFSET $5
        ), deliveries AS (
          SELECT d.value#>>'{alert,incident}' AS id,jsonb_agg(jsonb_build_object(
            'event',d.value#>>'{alert,event}',
            'state',CASE
               WHEN d.value ? 'deliveredAt' THEN 'delivered'
               WHEN (d.value->>'attempts')::int>=$7 THEN 'exhausted'
               WHEN (d.value->>'attempts')::int>0 THEN 'retrying'
               ELSE 'queued' END,
            'failures',(d.value->>'attempts')::int,
            'deliveredAt',d.value->>'deliveredAt',
            'retryAt',CASE WHEN NOT (d.value ? 'deliveredAt') AND (d.value->>'attempts')::int BETWEEN 1 AND $7-1
                      THEN d.updated_at END
          ) ORDER BY d.value#>>'{alert,event}',d.key) AS events
          FROM scheduler_state d JOIN batch b ON b.id=d.value#>>'{alert,incident}'
          WHERE d.key LIKE 'ci-owner-alert:delivery:%'
            AND d.value#>>'{alert,run,repo}'=b."repositoryId"
          GROUP BY d.value#>>'{alert,incident}'
        )
        SELECT (SELECT count(*)::int FROM visible) AS total,
          coalesce((SELECT jsonb_agg((to_jsonb(b)-'key'-'updated_at')
              || jsonb_build_object('deliveries',coalesce(d.events,'[]'))
              ORDER BY b.updated_at DESC,b.key DESC)
            FROM batch b LEFT JOIN deliveries d ON d.id=b.id),'[]') AS items`,
        [
          ids,
          query.repository ?? null,
          query.status,
          pageSize,
          query.page * pageSize,
          ackPrefix,
          deliveryLimit,
          query.minimumAge === "1h"
            ? 1
            : query.minimumAge === "24h"
              ? 24
              : null,
        ],
      ),
    ]);
    const { total, items } = result.rows[0]!;
    res.json({
      total,
      page: query.page,
      pageSize,
      repositories: repositories.rows,
      items: items.map((item) => ({
        ...item,
        team: destinations[item.repositoryId]?.team ?? "",
      })),
    });
  });

  async function activity(raw: unknown) {
    const incident = incidentId.parse(raw);
    const repository = incident.split(":")[0]!;
    const route = configured()[repository];
    if (!route) throw notFound("Owner alert unavailable");
    const {
      rows: [record],
    } = await db.pool.query<AlertEvidence>(
      `
      WITH matched AS (
        SELECT r.id AS repo_id,r.name AS repository,s.value,${occurrence} AS id
        ${visibleGroup} AND r.id=$1 AND ${occurrence}=$2
      )
      SELECT m.id,m.repository,m.value#>>'{first,name}' AS workflow,m.value#>>'{first,branch}' AS branch,
        m.value->'first' AS first,m.value->'last' AS last,m.value->'recovery' AS recovery,
        (m.value->>'count')::int AS count,(m.value->>'open')::boolean AS open,
        a.value->>'note' AS note,
        coalesce((SELECT jsonb_agg(to_jsonb(log)-'id' ORDER BY at DESC,id DESC)
          FROM (SELECT id,created_at AS at,action FROM audit_logs WHERE target=m.id
            AND action IN ('owner_alert.acknowledged','owner_alert.acknowledgement_removed')
            ORDER BY created_at DESC,id DESC LIMIT 101) log),'[]') AS audit,
        coalesce((SELECT jsonb_agg(jsonb_build_object(
            'event',d.value#>>'{alert,event}', 'run',jsonb_build_object(
              'id',d.value#>>'{alert,run,id}','finished',d.value#>>'{alert,run,finished}'),
            'failures',(d.value->>'attempts')::int,'deliveredAt',d.value->>'deliveredAt',
            'lastFailedAt',d.value->>'lastFailedAt'
          ) ORDER BY d.key)
          FROM scheduler_state d WHERE d.key LIKE 'ci-owner-alert:delivery:%'
            AND d.value#>>'{alert,incident}'=m.id AND d.value#>>'{alert,run,repo}'=m.repo_id::text),'[]') AS deliveries
      FROM matched m LEFT JOIN scheduler_state a ON a.key=$3||m.id LIMIT 1`,
      [repository, incident, ackPrefix],
    );
    if (!record) throw notFound("Owner alert unavailable");
    return ownerAlertActivity(record, route.team);
  }
  router.get("/owner-alerts/inbox/:incident/activity", async (req, res) => {
    res.json(await activity(req.params.incident));
  });
  router.get("/owner-alerts/inbox/:incident/handoff.md", async (req, res) => {
    const record = await activity(req.params.incident);
    res.attachment(`ci-owner-alert-${record.id.replaceAll(":", "-")}.md`);
    res.set("Cache-Control", "private, no-store");
    res.type("text/markdown").send(ownerAlertHandoff(record));
  });

  router
    .route("/owner-alerts/inbox/:incident/acknowledgement")
    .put(changeAcknowledgement)
    .delete(changeAcknowledgement);

  async function changeAcknowledgement(
    req: express.Request,
    res: express.Response,
  ) {
    const incident = incidentId.parse(req.params.incident);
    const repo = incident.split(":")[0]!;
    if (!configured()[repo]) throw notFound("Owner alert unavailable");
    const adding = req.method === "PUT";
    const input = adding ? acknowledgement.parse(req.body ?? {}) : {};
    const note = input.note
      ? sanitizeLog(input.note).trim().slice(0, 500)
      : null;
    await transaction(db, async (c) => {
      const group = (
        await c.query<{ key: string; open: boolean }>(
          `
        SELECT s.key,(s.value->>'open')::boolean AS open ${visibleGroup}
          AND r.id=$1 AND ${occurrence}=$2 FOR SHARE OF s,r`,
          [repo, incident],
        )
      ).rows[0];
      if (!group) throw notFound("Owner alert unavailable");
      if (!group.open) throw conflict("This incident has already recovered");
      const ack = ackPrefix + incident;
      const changed = adding
        ? await c.query(
            "INSERT INTO scheduler_state(key,value) VALUES($1,$2) ON CONFLICT DO NOTHING",
            [ack, { note, group: group.key, incident }],
          )
        : await c.query("DELETE FROM scheduler_state WHERE key=$1", [ack]);
      if (changed.rowCount)
        await audit(
          c,
          res.locals.session.userId,
          adding
            ? "owner_alert.acknowledged"
            : "owner_alert.acknowledgement_removed",
          incident,
        );
    });
    res.sendStatus(204);
  }
  return router;
}
