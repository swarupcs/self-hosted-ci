import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { envSchema } from "../../apps/api/src/config.js";
import { autoCollectProvenance } from "../../apps/api/src/provenance.js";
import { hash } from "../../apps/api/src/crypto.js";
import { GitHubSync } from "../../apps/api/src/github.js";
import { evaluateTargets } from "../../apps/api/src/service-targets.js";
import type { GitHub } from "../../src/github/github.client.js";

const url = process.env.TEST_DATABASE_URL;

it.skipIf(!url)(
  "validates planning, reviewed changes, alerts and provenance against PostgreSQL",
  async () => {
    const namespace = "ci_planning_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const origin = "http://localhost:3000";
    const commit = "a".repeat(40),
      blob = "b".repeat(40);
    const digest = "sha256:" + "d".repeat(64);
    const image = "ghcr.io/example/node@" + digest;
    const path = ".github/workflows/ci.yml";
    const getContent = vi.fn(async () => ({
      data: { type: "file", sha: blob },
    }));
    const listArtifacts = vi.fn(async () => ({
      data: {
        total_count: 1,
        artifacts: [{ id: 102, name: "packages", digest, expired: false }],
      },
    }));
    const github = {
      blockedUntil: 0,
      c: { github: { owner: "example" }, instance: { name: "personal-ci" } },
      api: {
        rest: {
          actions: {
            getWorkflowRunAttempt: async () => ({
              data: {
                id: 20,
                repository: { id: 10, private: true },
                run_attempt: 1,
                status: "completed",
                head_sha: commit,
                head_repository: { id: 10 },
                event: "push",
                path,
              },
            }),
            listWorkflowRunArtifacts: listArtifacts,
          },
          repos: { getContent },
        },
      },
    } as unknown as GitHub;
    try {
      await root.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const app = request(
        createApp(
          db,
          {
            NODE_ENV: "test",
            DATABASE_URL: scoped.toString(),
            COMMAND_ENCRYPTION_KEY: "ad".repeat(32),
            WEB_ORIGINS: origin,
            SCHEDULER_APPROVALS_REQUIRED: true,
          },
          undefined,
          new GitHubSync(db, github),
        ),
      );
      for (const name of ["author", "reviewer"]) {
        const id = randomUUID();
        await db.pool.query(
          "INSERT INTO users(id,email,password_hash) VALUES($1,$2,'fixture')",
          [id, `${name}@example.com`],
        );
        await db.pool.query(
          "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
          [id, hash(name), hash("csrf-" + name)],
        );
      }
      const get = (path: string) =>
        app.get("/api/v1/" + path).set("Cookie", "ci_session=author");
      const send = (
        path: string,
        body: unknown,
        actor = "author",
        patch = false,
      ) =>
        (patch ? app.patch("/api/v1/" + path) : app.post("/api/v1/" + path))
          .set("Origin", origin)
          .set("Cookie", "ci_session=" + actor)
          .set("X-CSRF-Token", "csrf-" + actor)
          .send(body);
      const worker = randomUUID(),
        profile = randomUUID();
      const window = 15 * 60_000;
      const boundary = new Date(Math.floor(Date.now() / window) * window);
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES(10,'demo',true,'{}',$1)",
        [
          {
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          },
        ],
      );
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(20,10,1,'completed','main','push',10,$1)",
        [{ head_sha: commit }],
      );
      await db.pool.query(
        `INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,runner_id,metadata,updated_at)
       SELECT n,10,20,1,'completed','["self-hosted","linux","personal-ci","node"]',100+n,
         jsonb_build_object('queued_at', measured-interval '3 minutes',
           'started_at', measured, 'completed_at', measured+interval '1 minute'),measured
       FROM generate_series(1,10) n
       CROSS JOIN LATERAL (SELECT $1::timestamptz - (CASE WHEN n<=5 THEN 5 ELSE 20 END) * interval '1 minute' AS measured) t`,
        [boundary],
      );
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,credential_expires_at,heartbeat_at,configuration,capabilities) VALUES($1,'worker','dedicated','active',now()+interval '1 hour',now(),$2,$3)",
        [
          worker,
          {
            maximum: 1,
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
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,github_id,
      state,cpu,memory_mb,disk_gb,created_at,started_at,completed_at,image_reference)
      SELECT 'worker-'||id,$1,10,id,id,$2,runner_id,'destroyed',1,2048,8,
        updated_at-interval '2 minutes',updated_at,updated_at+interval '1 minute',$3
      FROM jobs WHERE repo_id=10`,
        [worker, profile, image],
      );
      await db.pool.query(
        "UPDATE system_settings SET value=value||$1::jsonb WHERE key='scheduler'",
        [{ activeServerId: worker, paused: false }],
      );
      const replay = await send("planning/replay", {
        mode: "automatic",
        maximum: 5,
        hourlyRates: { [worker]: 4 },
      });
      expect(replay.status, JSON.stringify(replay.body)).toBe(200);
      expect(replay.body).toMatchObject({
        matched: 10,
        excluded: 0,
        baseline: { unschedulable: 0 },
      });

      const configured = [
        {
          id: "demo",
          repositoryId: "10",
          profile: "node",
          queueSeconds: 120,
          provisionSeconds: 100,
          minSamples: 5,
          windowMinutes: 15,
        },
      ];
      await send("planning/targets", configured, "author", true).expect(204);
      await db.pool.query(
        "UPDATE notification_preferences SET enabled=true, events='[\"service-target.breached\"]'",
      );
      await Promise.all([
        evaluateTargets(db, boundary),
        evaluateTargets(db, boundary),
      ]);
      await evaluateTargets(db, boundary);
      const targets = await get("planning/targets").expect(200);
      expect(targets.body.status.targets.demo).toEqual([
        expect.objectContaining({
          metric: "queue",
          active: true,
          current: expect.objectContaining({ p95: 180 }),
        }),
        expect.objectContaining({
          metric: "provision",
          active: true,
          current: expect.objectContaining({ p95: 120 }),
        }),
      ]);
      expect(
        (
          await db.pool.query(
            "SELECT * FROM notifications WHERE event='service-target.breached'",
          )
        ).rowCount,
      ).toBe(2);

      await send("scheduling", { maximum: 5 }, "author", true).expect(409);
      const preview = await send("planning/policies/preview", {
        maximum: 5,
      }).expect(200);
      expect(preview.body.impact).toMatchObject({
        beforeRepositories: 1,
        afterRepositories: 1,
      });
      const change = {
        change: { maximum: 5 },
        expectedBefore: preview.body.before,
        reason: "Increase available capacity",
      };
      const proposed = await send("planning/policies", change).expect(201);
      const competing = await send("planning/policies", {
        ...change,
        change: { maximum: 4 },
      }).expect(201);
      const policy = `planning/policies/${proposed.body.id}`;
      await send(policy + "/review", { approve: true }).expect(409);
      await send(policy + "/review", { approve: true }, "reviewer").expect(204);
      await send(
        `planning/policies/${competing.body.id}/review`,
        { approve: true },
        "reviewer",
      ).expect(409);
      await send("planning/policies", change).expect(409);
      const rollback = await send(policy + "/rollback", {
        reason: "Restore the previous limit",
      }).expect(201);
      await send(
        `planning/policies/${rollback.body.id}/review`,
        { approve: true },
        "reviewer",
      ).expect(204);
      expect(
        (await get("planning/policies").expect(200)).body.current.maximum,
      ).toBe(3);

      const provenance = "jobs/1/provenance";
      const before = await get(provenance).expect(200);
      expect(before.body).toMatchObject({
        sourceCommit: commit,
        runnerImageDigest: digest,
        workflow: null,
      });
      const collectorEnv = envSchema.parse({
        NODE_ENV: "test",
        DATABASE_URL: scoped.toString(),
        WEB_ORIGINS: origin,
        COMMAND_ENCRYPTION_KEY: "ad".repeat(32),
        BUILD_PROVENANCE_REPOS: "11",
      });
      const sync = new GitHubSync(db, github);
      await autoCollectProvenance(db, collectorEnv, sync);
      expect(getContent).not.toHaveBeenCalled();
      await autoCollectProvenance(
        db,
        { ...collectorEnv, BUILD_PROVENANCE_REPOS: "10" },
        sync,
      );
      expect(getContent).toHaveBeenCalledTimes(1);
      listArtifacts.mockResolvedValueOnce({
        data: { total_count: 0, artifacts: [] },
      });
      await send(provenance, { attempt: 1 }).expect(204);
      const result = await get(provenance).expect(200);
      expect(result.body).toMatchObject({
        workflow: { path, blob, commit },
        artifacts: [{ id: "102", digest }],
      });
      expect(getContent).toHaveBeenCalledWith({
        owner: "example",
        repo: "demo",
        path,
        ref: commit,
      });
      await db.pool.query(
        'UPDATE repositories SET metadata=\'{"visibility":"public"}\' WHERE id=10',
      );
      await get(provenance).expect(404);
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await root.pool.end();
    }
  },
  30_000,
);
