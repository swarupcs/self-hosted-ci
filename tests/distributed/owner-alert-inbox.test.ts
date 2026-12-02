import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { envSchema } from "../../apps/api/src/config.js";
import { hash } from "../../apps/api/src/crypto.js";
import {
  collectOwnerAlerts,
  deliverOwnerAlerts,
} from "../../apps/api/src/owner-alerts.js";
import { maintain } from "../../apps/api/src/maintenance.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "triages owner alerts without altering delivery and keeps acknowledgement scoped to an occurrence",
  async () => {
    const space = "ci_inbox_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const origin = "http://localhost:3000";
    const hook = {
      team: "CI owners",
      url: "https://alerts.example.test/private",
      secret: "fixture-signing-key-for-owner-alerts",
    };
    const env = envSchema.parse({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
      WEB_ORIGINS: origin,
      CI_OWNER_ALERTS: JSON.stringify({ "10": hook, "11": hook, "12": hook }),
    });
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'alerts@example.test','fixture')",
        [randomUUID()],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) SELECT id,$1,$2,now()+interval '1 hour' FROM users",
        [hash("tester"), hash("csrf")],
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const app = request(createApp(db, env));
      const inbox = "owner-alerts/inbox";
      const get = (path = inbox) =>
        app.get("/api/v1/" + path).set("Cookie", "ci_session=tester");
      const ackPath = "/api/v1/" + inbox + "/10%3A20%3A1/acknowledgement";
      const edit = (method: "put" | "delete", path = ackPath) =>
        app[method](path)
          .set("Cookie", "ci_session=tester")
          .set("Origin", origin)
          .set("X-CSRF-Token", "csrf");
      const insertRun = (run: number, conclusion: string) =>
        db.pool.query(
          `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
      VALUES($1,10,7,1,'completed',$2,'main','push',10,'{}')`,
          [run, conclusion],
        );

      const details = inbox + "/10%3A20%3A1";
      await app.get("/api/v1/" + inbox).expect(401);
      await app.get("/api/v1/" + details + "/handoff.md").expect(401);
      await get(inbox + "?status=bad").expect(400);
      await db.pool
        .query(`INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES
      (10,'runner-ci',true,'{"private":true}','{}'),
      (11,'hidden',true,'{"private":false}','{}'),
      (12,'other-private',true,'{"private":true}','{}')`);
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(7,10,'Build','.github/workflows/ci.yml','active')",
      );
      await insertRun(20, "failure");
      await collectOwnerAlerts(db, env);
      await db.pool.query(
        `INSERT INTO scheduler_state(key,value)
       SELECT 'ci-owner-alert:group:11:7:main',jsonb_set(value,'{first,repo}','"11"')
       FROM scheduler_state WHERE key='ci-owner-alert:group:10:7:main'`,
      );
      const initial = await get().expect(200);
      expect(initial.body.repositories).toEqual([
        { id: "12", name: "other-private" },
        { id: "10", name: "runner-ci" },
      ]);
      expect(initial.body.items).toMatchObject([
        {
          id: "10:20:1",
          open: true,
          count: 1,
          acknowledgement: null,
          deliveries: [
            {
              event: "ci.failure.opened",
              state: "queued",
              failures: 0,
              retryAt: null,
              deliveredAt: null,
            },
          ],
        },
      ]);
      expect(initial.body.total).toBe(1);
      expect((await get(inbox + "?minimumAge=1h").expect(200)).body.total).toBe(
        0,
      );
      await get(inbox + "?minimumAge=2h").expect(400);
      await db.pool.query(`UPDATE scheduler_state
        SET value=jsonb_set(value,'{first,finished}',to_jsonb(now()-interval '2 hours'))
        WHERE key='ci-owner-alert:group:10:7:main'`);
      expect(
        (await get(inbox + "?repository=10&minimumAge=1h").expect(200)).body
          .total,
      ).toBe(1);
      expect(
        (await get(inbox + "?minimumAge=24h").expect(200)).body.total,
      ).toBe(0);
      await get(inbox + "/11%3A20%3A1/activity").expect(404);

      expect(initial.text).not.toContain(hook.url);
      expect(initial.text).not.toContain(hook.secret);
      expect((await get(inbox + "?repository=12").expect(200)).body.total).toBe(
        0,
      );
      expect((await get(inbox + "?page=1").expect(200)).body.items).toEqual([]);
      await app
        .put(ackPath)
        .set("Cookie", "ci_session=tester")
        .send({ note: "No token" })
        .expect(403);

      await edit("put")
        .send({ note: "x".repeat(501) })
        .expect(400);
      await edit("put")
        .send({ note: "I’ll check the build logs." })
        .expect(204);
      await edit("put").send({ note: "Should be idempotent." }).expect(204);
      expect(
        (await get(inbox + "?status=acknowledged").expect(200)).body.items[0]
          .acknowledgement.note,
      ).toBe("I’ll check the build logs.");
      expect(
        (await get(inbox + "?status=unacknowledged").expect(200)).body.total,
      ).toBe(0);
      await edit("delete").expect(204);
      await edit("delete").expect(204);
      expect(
        (await get(inbox + "?status=unacknowledged").expect(200)).body.total,
      ).toBe(1);
      await edit("put").send({ note: "Investigating <svg>" }).expect(204);
      const changes = await db.pool.query(
        "SELECT action FROM audit_logs WHERE target='10:20:1' ORDER BY id",
      );
      expect(changes.rows.map((row) => row.action)).toEqual([
        "owner_alert.acknowledged",
        "owner_alert.acknowledgement_removed",
        "owner_alert.acknowledged",
      ]);

      await insertRun(21, "failure");
      await collectOwnerAlerts(db, env);
      await expect(
        deliverOwnerAlerts(
          db,
          env,
          async () => new Response(null, { status: 503 }),
        ),
      ).rejects.toThrow("deferred");
      expect((await get().expect(200)).body.items).toMatchObject([
        {
          count: 2,
          acknowledgement: { note: "Investigating <svg>" },
          deliveries: [
            { state: "retrying", failures: 1, retryAt: expect.any(String) },
          ],
        },
      ]);
      await db.pool.query(
        "UPDATE scheduler_state SET updated_at=now()-interval '1 minute' WHERE key LIKE 'ci-owner-alert:delivery:%'",
      );
      let sends = 0;
      await deliverOwnerAlerts(db, env, async () => {
        sends++;
        return new Response(null, { status: 204 });
      });
      expect(sends).toBe(1);
      await insertRun(22, "success");
      await collectOwnerAlerts(db, env);
      await edit("delete").expect(409);
      await db.pool
        .query(`UPDATE scheduler_state SET value=value||'{"attempts":5}'
      WHERE key LIKE '%:ci.failure.recovered'`);
      expect(
        (await get(inbox + "?status=recovered").expect(200)).body.items,
      ).toMatchObject([
        {
          id: "10:20:1",
          open: false,
          acknowledgement: { note: "Investigating <svg>" },
          deliveries: [
            {
              state: "delivered",
              failures: 1,
              deliveredAt: expect.any(String),
            },
            { state: "exhausted", failures: 5, retryAt: null },
          ],
        },
      ]);

      const active = await get(details + "/activity").expect(200);
      expect(active.body.activity).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            title: "First failure recorded",
            runId: "20",
            at: expect.any(String),
          }),
          expect.objectContaining({
            title: "Alert acknowledged",
            at: expect.any(String),
          }),
          expect.objectContaining({
            title: "Acknowledgement removed",
            at: expect.any(String),
          }),
          expect.objectContaining({
            title: "Failure notification had 1 failed attempt",
            at: expect.any(String),
          }),
          expect.objectContaining({
            title: "Failure notification delivered",
            at: expect.any(String),
          }),
          expect.objectContaining({
            title: "Recovery notification had 5 failed attempts",
            at: null,
          }),
          expect.objectContaining({
            title: "Incident recovered",
            at: expect.any(String),
            runId: "22",
          }),
        ]),
      );
      expect(
        (await get(inbox + "?status=all&minimumAge=1h").expect(200)).body.total,
      ).toBe(0);
      const handoff = await get(details + "/handoff.md").expect(200);
      expect(handoff.headers["content-disposition"]).toContain(
        "ci-owner-alert-10-20-1.md",
      );
      expect(handoff.headers["cache-control"]).toBe("private, no-store");
      expect(handoff.text).toContain("Investigating &#60;svg&#62;");
      expect(handoff.text).toContain("Incident recovered · Run #22");
      expect(handoff.text).not.toContain(hook.secret);

      // Recovery remains known after a later success and delivery retention.
      await insertRun(23, "success");
      await collectOwnerAlerts(db, env);
      await db.pool.query(
        "DELETE FROM scheduler_state WHERE key LIKE '%:ci.failure.recovered'",
      );
      const later = await get(details + "/activity").expect(200);
      expect(later.body.latestRun).toBe("23");
      expect(later.body.activity).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: "Incident recovered", runId: "22" }),
        ]),
      );

      await db.pool.query(
        "UPDATE scheduler_state SET updated_at=now()-interval '91 days' WHERE key='ci-owner-alert:ack:10:20:1'",
      );
      await maintain(db);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM scheduler_state WHERE key='ci-owner-alert:ack:10:20:1'",
          )
        ).rowCount,
      ).toBe(1);
      await insertRun(24, "failure");
      await collectOwnerAlerts(db, env);
      const reopened = (await get().expect(200)).body.items;
      expect(reopened).toMatchObject([
        { id: "10:24:1", acknowledgement: null, open: true, count: 1 },
      ]);
      await edit("put").send({}).expect(404);
      await get(details + "/handoff.md").expect(404);
      await maintain(db);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM scheduler_state WHERE key='ci-owner-alert:ack:10:20:1'",
          )
        ).rowCount,
      ).toBe(0);
      await db.pool.query(
        "UPDATE repositories SET metadata='{\"private\":false}' WHERE id=10",
      );
      expect((await get(inbox + "?status=all").expect(200)).body.total).toBe(0);
      await edit("put", ackPath.replace("20", "24")).send({}).expect(404);
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
  30000,
);
