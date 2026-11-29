import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Response } from "express";
import { database } from "../../packages/database/src/index.js";
import { migrate } from "../../packages/database/src/migrations.js";
import { createApp } from "../../apps/api/src/app.js";
import { csrfToken } from "../../apps/api/src/auth.js";
import { hash } from "../../apps/api/src/crypto.js";
import { envSchema } from "../../apps/api/src/config.js";
import type { GitHubSync } from "../../apps/api/src/github.js";
import { issueOperatorSession } from "../../apps/api/src/operator-session.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
it.skipIf(!databaseUrl)(
  "isolates operator sessions, repository scope and one authorized retry",
  async () => {
    const schema = "op_" + randomUUID().replaceAll("-", "");
    const base = database(databaseUrl);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", "-csearch_path=" + schema);
    const db = database(url.toString());
    const env = envSchema.parse({
      NODE_ENV: "test",
      PORT: 4000,
      DATABASE_URL: url.toString(),
      WEB_ORIGINS: "http://localhost:3000",
      COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
      ADMIN_GITHUB_IDS: "1",
    });
    const external = vi.fn(async () => ({ status: 201 }));
    const sync = {
      github: {
        c: { github: { owner: "example" } },
        api: { request: external },
      },
    } as unknown as GitHubSync;
    const request = (
      await import("../../apps/api/node_modules/supertest/index.js")
    ).default(createApp(db, env, undefined, sync));
    const administrator = randomUUID(),
      adminToken = "administrator-test-token";
    const adminCsrf = csrfToken(adminToken, env.COMMAND_ENCRYPTION_KEY);
    const grant = (id: number, input: object) =>
      request
        .put("/api/v1/operator-accounts/" + id)
        .set("Cookie", "ci_session=" + adminToken)
        .set("Origin", env.WEB_ORIGINS)
        .set("X-CSRF-Token", adminCsrf)
        .send(input);
    try {
      await base.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'admin@example.test','unused')",
        [administrator],
      );
      await db.pool.query(
        "INSERT INTO sessions(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [hash(adminToken), administrator, hash(adminCsrf)],
      );
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES
      (1,'allowed',true,$1,$2),(2,'other',true,$1,$2)`,
        [
          {
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          },
          { private: true, visibility: "private", installed: true },
        ],
      );
      await db.pool
        .query(`INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata)
      VALUES(10,1,1,'completed','main','push',1,'{}'),(20,2,1,'completed','main','push',2,'{}')`);
      await db.pool
        .query(`INSERT INTO jobs(id,run_id,repo_id,attempt,status,conclusion,labels,metadata) VALUES
      (11,10,1,1,'completed','failure','[]','{"name":"test"}'),(21,20,2,1,'completed','failure','[]','{}')`);
      expect(
        (await grant(1, { repositories: ["1"], enabled: true, canRetry: true }))
          .status,
      ).toBe(409);
      expect(
        (
          await grant(55, {
            repositories: ["1"],
            enabled: true,
            canRetry: false,
          })
        ).status,
      ).toBe(204);
      const cookie = vi.fn();
      const signIn = async () => {
        expect(
          await issueOperatorSession(
            db,
            { cookie } as unknown as Response,
            env,
            false,
            55,
          ),
        ).toBe(true);
        const token = String(cookie.mock.calls.at(-1)?.[1]);
        return {
          cookie: "ci_operator_session=" + token,
          csrf: csrfToken(token, env.COMMAND_ENCRYPTION_KEY),
        };
      };
      let operator = await signIn();
      const read = (path: string) =>
        request.get("/api/v1/" + path).set("Cookie", operator.cookie);
      const retry = (job: number, csrf = operator.csrf) =>
        request
          .post("/api/v1/operator/jobs/" + job + "/rerun")
          .set("Cookie", operator.cookie)
          .set("Origin", env.WEB_ORIGINS)
          .set("X-CSRF-Token", csrf)
          .send({});
      expect(
        (await read("operator/jobs")).body.items.map(
          (job: { id: string }) => job.id,
        ),
      ).toEqual(["11"]);
      expect((await read("operator/jobs/21")).status).toBe(404);
      expect((await read("worker-rollout")).status).toBe(401);
      expect((await retry(11)).status).toBe(403);
      expect(
        (
          await grant(55, {
            repositories: ["1"],
            enabled: true,
            canRetry: true,
          })
        ).status,
      ).toBe(204);
      expect((await read("operator/jobs")).status).toBe(401);
      operator = await signIn();
      expect((await retry(11, "invalid")).status).toBe(403);
      expect((await retry(21)).status).toBe(404);
      expect(
        (await Promise.all([retry(11), retry(11)])).map((r) => r.status).sort(),
      ).toEqual([202, 409]);
      expect(external).toHaveBeenCalledTimes(1);
      expect(
        (await grant(55, { repositories: [], enabled: false, canRetry: false }))
          .status,
      ).toBe(204);
      expect((await read("operator/session")).status).toBe(401);
    } finally {
      await db.pool.end();
      await base.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await base.pool.end();
    }
  },
);
