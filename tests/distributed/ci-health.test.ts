import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { envSchema } from "../../apps/api/src/config.js";
import { hash } from "../../apps/api/src/crypto.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "reports private workflow trends, retry evidence, measured hours and weekly Markdown",
  async () => {
    const space = "ci_health_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const env = envSchema.parse({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
      WEB_ORIGINS: "http://localhost:3000",
    });
    const hour = 3_600_000;
    const anchor = Date.now();
    const ago = (hours: number) =>
      new Date(anchor - hours * hour).toISOString();
    const source = "a".repeat(40);
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      const user = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'health@example.test','fixture')",
        [user],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [user, hash("tester"), hash("csrf")],
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const app = request(createApp(db, env));
      const get = (path: string) =>
        app.get("/api/v1/" + path).set("Cookie", "ci_session=tester");
      const empty = await get("analytics/ci-health").expect(200);
      expect(empty.body).toMatchObject({
        trends: { workflows: [], capped: false },
        flakes: { tests: [], capped: false },
      });
      await app.get("/api/v1/analytics/ci-health/weekly.md").expect(401);
      await get("analytics/ci-health?days=60").expect(400);

      await db.pool
        .query(`INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES
      (10,'private-demo',true,'{"private":true,"default_branch":"trunk"}','{}'),
      (11,'public-demo',true,'{"private":false}','{}')`);
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(7,10,'Build | [links](https://example.test)','.github/workflows/ci.yml','active')",
      );
      await db.pool.query(
        `
      INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
      VALUES (20,10,7,1,'completed','failure','trunk','push',10,$1),
      (21,10,7,1,'completed','failure','trunk','push',10,$2),
      (22,10,7,1,'completed','failure','topic','pull_request',11,$1),
      (23,11,7,1,'completed','failure','main','push',11,$1),
      (24,10,7,1,'completed','success','trunk','push',10,$3)`,
        [
          { head_sha: source, created_at: ago(25) },
          { head_sha: source, created_at: ago(9 * 24) },
          { head_sha: source, created_at: "infinity" },
        ],
      );
      await db.pool.query(
        "UPDATE workflow_runs SET attempt=2,conclusion='success' WHERE id IN (20,22,23)",
      );

      const current = {
        queued_at: ago(3),
        started_at: ago(2.5),
        completed_at: ago(2),
      };
      const previous = {
        queued_at: ago(216),
        started_at: ago(215),
        completed_at: ago(213),
      };
      await db.pool.query(
        `
      INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata,runner_id)
      VALUES (30,10,20,2,'completed','success','[]',$1,100),
      (31,10,21,1,'completed','failure','[]',$2,101),
      (32,10,20,2,'completed','success','[]',$3,102),
      (33,10,22,2,'completed','success','[]',$1,103),
      (34,10,20,1,'completed','failure','[]',$2,104),
      (35,10,20,2,'completed','failure','[]',$4,105)`,
        [
          current,
          previous,
          { ...current, started_at: "invalid" },
          { started_at: "-infinity", completed_at: "infinity" },
        ],
      );
      const worker = randomUUID(),
        profile = randomUUID();
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,configuration,capabilities) VALUES($1,'worker','dedicated','standby','{}','{}')",
        [worker],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','arm64',$2,1,2048,8,20,true)",
        [profile, "ghcr.io/example/node@sha256:" + "e".repeat(64)],
      );
      await db.pool.query(
        `
      INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,github_id,state,cpu,memory_mb,disk_gb,started_at,completed_at)
      VALUES ('confirmed',$1,10,30,30,$2,100,'destroyed',1,2048,8,now()-interval '3 hours',now()-interval '2 hours'),
      ('wrong-runner',$1,10,31,31,$2,111,'destroyed',1,2048,8,now()-interval '3 hours',now()-interval '2 hours'),
      ('missing-time',$1,10,32,32,$2,102,'destroyed',1,2048,8,now()-interval '3 hours',now()-interval '2 hours'),
      ('fork',$1,10,33,33,$2,103,'destroyed',1,2048,8,now()-interval '3 hours',now()-interval '2 hours')`,
        [worker, profile],
      );

      const flaky = { id: "b".repeat(64), name: "test [label] | <img src=x>" };
      const mixed = { id: "c".repeat(64), name: "mixed reports" };
      const stable = { id: "d".repeat(64), name: "passes first" };
      const report = async (
        run: number,
        attempt: number,
        key: string,
        outcome: string,
        source = "unit",
      ) =>
        db.pool.query(
          "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload,created_at) VALUES($1,$2,'junit',$3,$4,$5,now()-interval '1 hour')",
          [
            run,
            attempt,
            source,
            key,
            {
              cases: [
                { ...flaky, outcome },
                { ...mixed, outcome },
                { ...stable, outcome: attempt === 1 ? "passed" : "failed" },
              ],
            },
          ],
        );
      await report(20, 1, "old", "failed");
      await report(20, 2, "new", "passed");
      await db.pool.query(
        "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload,created_at) VALUES(20,2,'junit','unit','duplicate',$1,now()-interval '1 hour')",
        [{ cases: [{ ...mixed, outcome: "failed" }] }],
      );
      await report(20, 1, "old", "failed", "integration");
      for (const id of [22, 23]) {
        await report(id, 1, "old", "failed");
        await report(id, 2, "new", "passed");
      }

      const health = await get("analytics/ci-health?days=7").expect(200);
      expect(health.body.trends.workflows).toEqual([
        expect.objectContaining({
          repositoryId: "10",
          workflowId: "7",
          currentRuns: 1,
          previousRuns: 1,
          currentSuccesses: 1,
          previousSuccesses: 0,
          currentDuration: 1800,
          previousDuration: 7200,
          currentQueue: 1800,
          previousQueue: 3600,
        }),
      ]);
      expect(health.body.flakes.tests).toEqual([
        expect.objectContaining({
          runId: "20",
          source: "unit",
          failedAttempt: 1,
          passedAttempt: 2,
          occurrences: 1,
        }),
      ]);
      expect(
        (await get("analytics/ci-health?days=30").expect(200)).body.trends
          .workflows[0],
      ).toMatchObject({
        currentRuns: 2,
        previousRuns: 0,
        previousDuration: null,
      });
      const cost = await get("analytics/ci-cost?days=7").expect(200);
      expect(cost.body.usage).toEqual([
        { architecture: "arm64", jobs: 2, measured: 1, seconds: 1800 },
      ]);
      const reportFile = await get("analytics/ci-health/weekly.md").expect(200);
      expect(reportFile.headers["content-disposition"]).toMatch(
        /ci-weekly-\d{4}-\d{2}-\d{2}\.md/,
      );
      expect(reportFile.headers["cache-control"]).toBe("private, no-store");
      expect(reportFile.text).toContain(
        "Run #20 · failed on attempt 1, passed on 2",
      );
      expect(reportFile.text).toContain("0% → 100%");
      expect(reportFile.text).not.toMatch(/public-demo|<img|\[links\]/);
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES(12,'second-private',true,'{}','{}')",
      );
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(8,12,$1,'.github/workflows/ci.yml','active')",
        [' =SUM(1,2) "workflow"'],
      );
      await db.pool.query(
        `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
        VALUES(25,12,8,1,'completed','failure','main','push',12,$1)`,
        [{ head_sha: source, created_at: ago(2) }],
      );
      await db.pool.query(
        "UPDATE workflow_runs SET attempt=2,conclusion='success' WHERE id=25",
      );
      await report(25, 1, "old", "failed");
      await report(25, 2, "new", "passed");
      await db.pool.query(
        `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata,runner_id)
        VALUES (36,12,25,2,'completed','success','[]',$1,106)`,
        [current],
      );
      await db.pool.query(
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,github_id,state,cpu,memory_mb,disk_gb,started_at,completed_at)
        VALUES ('second-runner',$1,12,36,36,$2,106,'destroyed',1,2048,8,now()-interval '3 hours',now()-interval '2 hours')`,
        [worker, profile],
      );
      expect(
        (await get("analytics/ci-health/repositories").expect(200)).body
          .repositories,
      ).toEqual([
        { id: "10", name: "private-demo" },
        { id: "12", name: "second-private" },
      ]);
      const scopedHealth = await get(
        "analytics/ci-health?days=30&repository=12",
      ).expect(200);
      expect(
        scopedHealth.body.trends.workflows.map(
          (w: { repositoryId: string }) => w.repositoryId,
        ),
      ).toEqual(["12"]);
      expect(scopedHealth.body.flakes.tests).toEqual([
        expect.objectContaining({ runId: "25" }),
        expect.objectContaining({ runId: "25" }),
      ]);
      expect(
        (await get("analytics/ci-cost?repository=12").expect(200)).body.usage,
      ).toEqual([
        { architecture: "arm64", jobs: 1, measured: 1, seconds: 1800 },
      ]);
      const weekly = await get(
        "analytics/ci-health/weekly.md?repository=12",
      ).expect(200);
      expect(weekly.text).toContain("Repository · second-private");
      expect(weekly.text).not.toContain("private-demo");
      const csv = await get(
        "analytics/ci-health/workflows.csv?days=30&repository=12",
      ).expect(200);
      expect(csv.headers["content-disposition"]).toContain(
        "ci-workflows-30d.csv",
      );
      expect(csv.headers["cache-control"]).toBe("private, no-store");
      expect(csv.text).toContain("previous_median_queue_seconds");
      expect(csv.text).toContain(`"second-private","' =SUM(1,2) ""workflow"""`);
      expect(csv.text).not.toContain("private-demo");
      await app.get("/api/v1/analytics/ci-health/workflows.csv").expect(401);
      for (const path of [
        "analytics/ci-health",
        "analytics/ci-cost",
        "analytics/ci-health/weekly.md",
        "analytics/ci-health/workflows.csv",
      ]) {
        await get(path + "?repository=11").expect(404);
        await get(path + "?repository=999").expect(404);
        await get(path + "?repository=invalid").expect(400);
      }
      await db.pool
        .query(`INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload,created_at)
        SELECT 20,2,'junit','unit','extra-'||n,'{"cases":[]}',now()-interval '30 minutes'
        FROM generate_series(1,125)n`);
      expect(
        (await get("analytics/ci-health?repository=10").expect(200)).body
          .flakes,
      ).toEqual({ capped: true, tests: [] });
      await db.pool.query(
        "UPDATE repositories SET metadata=metadata || $1 WHERE id=10",
        [{ trustInvalidatedAt: ago(1) }],
      );
      expect(
        (await get("analytics/ci-health?repository=10").expect(200)).body
          .flakes,
      ).toEqual({ capped: false, tests: [] });
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
  30000,
);
