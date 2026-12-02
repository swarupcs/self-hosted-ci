import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { envSchema } from "../../apps/api/src/config.js";
import { hash } from "../../apps/api/src/crypto.js";
import type { GitHubSync } from "../../apps/api/src/github.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "serves authenticated readiness, scoped queue and run investigations",
  async () => {
    const space = "ci_investigation_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const origin = "http://localhost:3000";
    const env = envSchema.parse({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
      WEB_ORIGINS: origin,
    });
    const commit = "a".repeat(40);
    const workflow = ".github/workflows/ci.yml";
    const files: Record<string, string> = {
      [workflow]: `on: push
jobs:
  nested:
    runs-on: [self-hosted, linux, personal-ci, node]
    steps:
      - uses: ./actions/composite
  plain:
    runs-on: [self-hosted, linux, personal-ci, node]
    steps:
      - run: pnpm test`,
      "actions/composite/action.yml":
        "runs: {using: composite, steps: [{uses: ./actions/docker}]}",
      "actions/docker/action.yml": "runs: {using: docker, image: Dockerfile}",
    };
    const refs: string[] = [];
    const sync = {
      github: {
        c: { instance: { name: "personal-ci" }, github: { owner: "example" } },
        api: {
          rest: {
            repos: {
              getBranch: async () => ({ data: { commit: { sha: commit } } }),
              getContent: async ({
                path,
                ref,
              }: {
                path: string;
                ref: string;
              }) => {
                if (path === "") return { data: [] };
                refs.push(ref);
                const file = files[path]!;
                return {
                  data: {
                    sha: "b".repeat(40),
                    type: "file",
                    size: Buffer.byteLength(file),
                    encoding: "base64",
                    content: Buffer.from(file).toString("base64"),
                  },
                };
              },
            },
          },
        },
      },
    } as unknown as GitHubSync;
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      const member = async (label: string) => {
        const id = randomUUID();
        await db.pool.query(
          "INSERT INTO users(id,email,password_hash) VALUES($1,$2,'fixture')",
          [id, label + "@example.test"],
        );
        await db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
          [id, hash(label), hash("csrf-" + label)],
        );
        return id;
      };
      await member("alice");
      await member("bob");
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const app = request(createApp(db, env, undefined, sync));
      const get = (path: string, label = "alice") =>
        app.get("/api/v1/" + path).set("Cookie", "ci_session=" + label);
      const write = (method: "put" | "delete", path: string, label = "alice") =>
        app[method]("/api/v1/" + path)
          .set("Cookie", "ci_session=" + label)
          .set("Origin", origin)
          .set("X-CSRF-Token", "csrf-" + label);
      await app.get("/api/v1/setup/readiness").expect(401);
      const setup = await get("setup/readiness").expect(200);
      expect(setup.body.complete).toBe(false);
      expect(setup.body.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "schema", ready: true }),
          expect.objectContaining({ id: "github", ready: false }),
          expect.objectContaining({ id: "first-job", ready: false }),
        ]),
      );

      const policy = {
        trusted: true,
        enabled: true,
        branches: ["main"],
        events: ["push"],
      };
      await db.pool.query(
        `
      INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES
      (10,'fixture',true,'{"private":true}',$1),(11,'private-other',true,'{"private":true}',$1),(12,'public',true,'{"private":false}',$1)`,
        [policy],
      );
      await db.pool.query(`
      INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
      VALUES (20,10,7,1,'completed','failure','main','push',10,'{"name":"CI"}'),
       (21,10,7,1,'completed','success','main','push',10,'{}'),
       (22,10,8,1,'completed','success','main','push',10,'{}'),
       (23,11,7,1,'completed','success','main','push',11,'{}'),
       (24,10,7,1,'queued',NULL,'main','pull_request',11,'{}'),
       (25,12,7,1,'queued',NULL,'main','push',12,'{}')`);
      await db.pool.query(
        "UPDATE workflow_runs SET attempt=2,conclusion='success' WHERE id=20",
      );
      const before = {
        name: "build",
        queued_at: "2026-01-01T12:00:00Z",
        started_at: "2026-01-01T12:00:10Z",
        completed_at: "2026-01-01T12:00:20Z",
      };
      const after = {
        ...before,
        started_at: "2026-01-01T12:00:15Z",
        completed_at: "2026-01-01T12:00:35Z",
      };
      await db.pool.query(
        `
      INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata) VALUES
      (30,10,21,1,'completed','failure','[]',$1),(31,10,20,2,'completed','success','[]',$2),
      (32,10,20,2,'completed','success','[]','{"name":"duplicate"}'),
      (33,10,20,2,'completed','success','[]','{"name":"duplicate"}'),
      (34,10,21,1,'completed','success','[]','{"name":"old validation"}'),
      (35,10,20,2,'completed','failure','[]',$3)`,
        [
          before,
          after,
          {
            name: "<img src=x>\n# injected",
            completed_at: new Date().toISOString(),
            secret: "never export metadata",
          },
        ],
      );
      const options = await get("runs/20/comparison/options").expect(200);
      expect(
        options.body.attempts.map((x: { id: string; attempt: number }) => [
          x.id,
          x.attempt,
        ]),
      ).toEqual([
        ["20", 2],
        ["20", 1],
        ["21", 1],
      ]);
      const comparison = await get(
        "runs/20/comparison?attempt=2&baseline=21&baselineAttempt=1",
      ).expect(200);
      expect(comparison.body.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "build",
            match: "matched",
            current: { outcome: "success", queueSeconds: 15, runSeconds: 20 },
            baseline: { outcome: "failure", queueSeconds: 10, runSeconds: 10 },
          }),
          expect.objectContaining({ name: "old validation", match: "removed" }),
          expect.objectContaining({
            name: "duplicate",
            match: "ambiguous",
            current: null,
            baseline: null,
          }),
        ]),
      );
      await get(
        "runs/20/comparison?attempt=2&baseline=20&baselineAttempt=1",
      ).expect(200);
      await get(
        "runs/20/comparison?attempt=2&baseline=20&baselineAttempt=2",
      ).expect(409);
      for (const excluded of [22, 23, 24, 25])
        await get(
          `runs/20/comparison?attempt=2&baseline=${excluded}&baselineAttempt=1`,
        ).expect(404);

      await db.pool.query(`
      INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata,updated_at)
       SELECT n,10,20,2,'queued','["self-hosted","personal-ci"]',
         jsonb_build_object('name','test '||n,'queued_at',now()-((n-39)*interval '1 minute')),
         now() FROM generate_series(40,46) n`);
      await db.pool.query(`
      INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES
       (47,10,24,1,'queued','["self-hosted","personal-ci"]','{}'),
       (48,12,25,1,'queued','["self-hosted","personal-ci"]','{}'),
       (49,10,20,2,'queued','["ubuntu-24.04"]','{}'),
       (50,10,20,2,'queued','["self-hosted","personal-ci"]','{}'),
       (51,10,20,1,'queued','["self-hosted","personal-ci"]','{}')`);
      await db.pool.query(`
      INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable)
        SELECT n, 'No approved runner profile matches unique labels '||n,true FROM generate_series(40,46) n`);
      const triage = await get("scheduling/triage").expect(200);
      expect(
        triage.body.groups.map(
          ({
            cause,
            count,
            blocked,
            jobs,
          }: {
            cause: string;
            count: number;
            blocked: number;
            jobs: { id: string }[];
          }) => ({ cause, count, blocked, jobs: jobs.map((j) => j.id) }),
        ),
      ).toEqual([
        {
          cause: "profile",
          count: 7,
          blocked: 7,
          jobs: ["46", "45", "44", "43", "42"],
        },
        { cause: "pending", count: 1, blocked: 0, jobs: ["50"] },
      ]);

      await app
        .put("/api/v1/saved-runs/20")
        .set("Cookie", "ci_session=alice")
        .expect(403);
      await write("put", "saved-runs/20").expect(204);
      await write("put", "saved-runs/20").expect(204);
      await write("put", "saved-runs/24").expect(404);
      expect((await get("saved-runs").expect(200)).body.runs).toMatchObject([
        { id: "20", repository: "fixture", name: "CI" },
      ]);
      expect((await get("saved-runs", "bob").expect(200)).body.runs).toEqual(
        [],
      );
      await write("delete", "saved-runs/20", "bob").expect(204);
      expect((await get("saved-runs").expect(200)).body.runs).toHaveLength(1);

      const report = await get("incidents/35/report.md").expect(200);
      expect(report.headers["content-disposition"]).toContain(
        "ci-incident-35.md",
      );
      expect(report.headers["cache-control"]).toBe("private, no-store");
      expect(report.text).toMatch(/^# CI incident · fixture · &#60;img/m);
      expect(report.text).toContain("Job #35, attempt 2");
      expect(report.text).not.toMatch(
        /<img|\n# injected|never export metadata/,
      );
      await app.get("/api/v1/incidents/35/report.md").expect(401);
      const worker = randomUUID();
      const profile = randomUUID();
      const image = "ghcr.io/example/runner@sha256:" + "a".repeat(64);
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,heartbeat_at,credential_expires_at,configuration,capabilities) VALUES($1,'ready-worker','dedicated','standby',now(),now()+interval '1 hour',$2,$3)",
        [
          worker,
          {
            maximum: 2,
            reserveCpu: 1,
            reserveMemoryMb: 1024,
            minimumFreeDiskGb: 8,
          },
          {
            architecture: "amd64",
            cpu: 6,
            memoryMb: 16000,
            availableMemoryMb: 12000,
            diskGb: 100,
            cpuPercent: 5,
            memoryPercent: 9,
            pressure: false,
            linux: true,
            cgroupV2: true,
            verified: true,
            images: [{ image, verified: true }],
          },
        ],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1,2048,8,20,true)",
        [profile, image],
      );
      await db.pool.query(
        "INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,state,cpu,memory_mb,disk_gb,started_at) VALUES('ready-worker-runner',$1,10,31,31,$2,'destroyed',1,2048,8,now())",
        [worker, profile],
      );
      await db.pool.query(
        `INSERT INTO github_sync_state(key,value) VALUES ('permissions','{"actions":"read","contents":"read","administration":"write"}'),('health','{"ok":true}')`,
      );
      await db.pool.query(
        `UPDATE system_settings SET value=value||'{"mode":"automatic","paused":false}' WHERE key='scheduler'`,
      );
      expect((await get("setup/readiness").expect(200)).body.complete).toBe(
        true,
      );
      await db.pool.query(
        "UPDATE repositories SET metadata='{\"private\":false}' WHERE id=10",
      );
      expect((await get("saved-runs").expect(200)).body.runs).toEqual([]);
      await get("incidents/35/report.md").expect(404);
      await get("runs/20/comparison/options").expect(404);
      await write("delete", "saved-runs/20").expect(204);
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES(13,'actions-fixture',true,$1,$2)",
        [
          { private: true, visibility: "private", default_branch: "main" },
          policy,
        ],
      );
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(701,13,'CI',$1,'active')",
        [workflow],
      );
      const external = "fixture-public/action@" + "c".repeat(40);
      files[workflow] += "\n      - uses: " + external;
      const onboarding = await get("repositories/13/onboarding").expect(200);
      expect(refs).toEqual([commit, commit, commit]);
      expect(onboarding.body.actionReport).toMatchObject({
        commit,
        complete: false,
        canInspectPublicActions: true,
        publicInspectionRequested: false,
        findings: expect.arrayContaining([
          expect.objectContaining({
            job: "nested",
            status: "docker",
            workflow,
          }),
        ]),
      });
      expect(onboarding.body.workflows[0].jobs).toMatchObject([
        {
          name: "nested",
          supportedRoute: false,
          reasons: ["Docker actions are unsupported"],
        },
        { name: "plain", supportedRoute: true },
      ]);
      const publicFetch = vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe(
          "https://api.github.com/repos/fixture-public/action/contents/action.yml?ref=" +
            "c".repeat(40),
        );
        expect(init.credentials).toBe("omit");
        expect(new Headers(init.headers).has("Authorization")).toBe(false);
        const manifest = "runs: {using: docker, image: Dockerfile}";
        return Response.json({
          type: "file",
          encoding: "base64",
          size: Buffer.byteLength(manifest),
          content: Buffer.from(manifest).toString("base64"),
        });
      });
      vi.stubGlobal("fetch", publicFetch);
      try {
        await app
          .get("/api/v1/repositories/13/onboarding?publicActions=1")
          .expect(401);
        expect(publicFetch).not.toHaveBeenCalled();
        const expanded = await get(
          "repositories/13/onboarding?publicActions=1",
        ).expect(200);
        expect(publicFetch).toHaveBeenCalledTimes(1);
        expect(expanded.headers["cache-control"]).toBe("private, no-store");
        expect(expanded.body.actionReport).toMatchObject({
          complete: true,
          publicInspectionRequested: true,
          findings: expect.arrayContaining([
            {
              workflow,
              job: "plain",
              reference: external,
              scope: "public",
              runtime: "docker",
              status: "docker",
            },
          ]),
        });
        expect(expanded.body.workflows[0].jobs[1]).toMatchObject({
          name: "plain",
          supportedRoute: false,
          reasons: ["Docker actions are unsupported"],
        });
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
  30000,
);
