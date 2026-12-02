import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash, cipher } from "../../apps/api/src/crypto.js";
import { Scheduler } from "../../apps/api/src/scheduler.js";
import { confirmOperations } from "../../apps/api/src/actions.js";
import { maintain } from "../../apps/api/src/maintenance.js";
import { amd64Profiles } from "../../apps/api/src/profile-seed.js";
import { reconcileRepositoryRouting } from "../../apps/api/src/runner-routing.js";
import { guardedWorkflow } from "../fixtures/runner-routing.js";
import { GitHubSync } from "../../apps/api/src/github.js";
import type { GitHub } from "../../src/github/github.client.js";

// Opt-in: uses an isolated schema in a disposable database, never production credentials.
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)(
  "distributed control plane: scheduling modes, switching, fencing and operations",
  () => {
    const schema = "ci_platform_" + randomUUID().replaceAll("-", "");
    const admin = database(url ?? "postgresql://localhost/unused");
    const scoped = new URL(url ?? "postgresql://localhost/unused");
    scoped.searchParams.set("options", `-csearch_path=${schema}`);
    const db = database(scoped.toString()),
      key = "ef".repeat(32);
    const env = {
      NODE_ENV: "test" as const,
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: key,
      WEB_ORIGINS: "http://localhost:3000",
      RECENT_AUTH_SECONDS: "600",
    };
    const image = "ghcr.io/example/runner@sha256:" + "c".repeat(64),
      armImage = "ghcr.io/example/runner@sha256:" + "d".repeat(64);
    const calls: { jit: string[]; removed: number[]; requests: string[] } = {
      jit: [],
      removed: [],
      requests: [],
    };
    const remote: { name: string; id: number; busy: boolean }[] = [];
    const github = {
      c: {
        instance: { name: "personal-ci" },
        github: { owner: "owner", installation_id: 1 },
      },
      jit: async (_repo: string, name: string) => {
        calls.jit.push(name);
        return {
          runner: { id: 1000 + calls.jit.length },
          encoded_jit_config: "jit-config-" + "x".repeat(20),
        };
      },
      runners: async () => remote,
      remove: async (_repo: string, id: number) => void calls.removed.push(id),
      api: {
        request: async (route: string) => void calls.requests.push(route),
        rest: {
          repos: {
            get: async () => ({
              data: {
                id: 919205,
                private: false,
                visibility: "public",
                owner: { login: "owner" },
              },
            }),
            getBranch: async ({ branch }: { branch: string }) => ({
              data: { protected: branch === "main" },
            }),
          },
          actions: {
            getWorkflow: async ({ workflow_id }: { workflow_id: number }) => ({
              data: { id: workflow_id, state: "active" },
            }),
          },
        },
      },
    } as unknown as GitHub;
    const sync = { github } as unknown as GitHubSync;
    let request: typeof import("../../apps/api/node_modules/supertest/index.js").default,
      app: ReturnType<typeof createApp>,
      cookie: string,
      csrf: string,
      scheduler: Scheduler;
    const servers: Record<string, { id: string; credential: string }> = {};
    const mutate = (
      method: "post" | "patch" | "delete",
      path: string,
      body: unknown = {},
    ) =>
      request(app)
        [method](path)
        .set("Origin", env.WEB_ORIGINS)
        .set("Cookie", cookie)
        .set("X-CSRF-Token", csrf)
        .send(body as object);
    const get = (path: string) => request(app).get(path).set("Cookie", cookie);
    const capabilities = (arch: "amd64" | "arm64") => ({
      architecture: arch,
      cpu: 6,
      memoryMb: 16384,
      availableMemoryMb: 14000,
      diskGb: 200,
      cpuPercent: 5,
      memoryPercent: 20,
      pressure: false,
      linux: true,
      cgroupV2: true,
      verified: true,
      images: [{ image: arch === "amd64" ? image : armImage, verified: true }],
    });
    const heartbeat = (name: string, events: unknown[] = [], agent?: unknown) =>
      request(app)
        .post("/api/v1/agent/heartbeat")
        .set("Authorization", "Bearer " + servers[name]!.credential)
        .send({
          version: 1,
          capabilities: capabilities(name === "arm" ? "arm64" : "amd64"),
          events,
          runners: [],
          ...(agent ? { agent } : {}),
        });
    const commands = async (name: string) =>
      (
        await request(app)
          .get("/api/v1/agent/commands")
          .set("Authorization", "Bearer " + servers[name]!.credential)
      ).body as { id: string; payload: { type: string; name?: string } }[];
    const switchState = async (id: string) =>
      (
        await db.pool.query(
          "SELECT state,reason FROM server_switch_operations WHERE id=$1",
          [id],
        )
      ).rows[0];
    const queueJob = async (
      id: number,
      labels = ["self-hosted", "linux", "personal-ci", "node"],
      repo = 1,
    ) => {
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,branch,event,head_repo_id,metadata) VALUES($1,$2,500,1,'queued','main','push',$2,$3) ON CONFLICT DO NOTHING",
        [id, repo, JSON.stringify({ created_at: new Date().toISOString() })],
      );
      await db.pool.query(
        "INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES($1,$2,$1,1,'queued',$3,'{}')",
        [id, repo, JSON.stringify(labels)],
      );
    };
    beforeAll(async () => {
      request = (await import("../../apps/api/node_modules/supertest/index.js"))
        .default;
      await admin.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
        [
          randomUUID(),
          "platform@example.com",
          await passwordHash("platform-test-password"),
        ],
      );
      scheduler = new Scheduler(db, github, cipher(key), {
        offlineSeconds: 45,
      });
      app = createApp(db, env, scheduler, sync);
      const login = await request(app)
        .post("/api/v1/auth/login")
        .set("Origin", env.WEB_ORIGINS)
        .send({
          email: "platform@example.com",
          password: "platform-test-password",
        });
      cookie = login.headers["set-cookie"][0].split(";")[0];
      csrf = login.body.csrf;
      for (const name of ["amd", "arm"]) {
        const created = await mutate("post", "/api/v1/servers", {
          name,
          mode: "dedicated",
          priority: name === "arm" ? 10 : 100,
        });
        const enrolled = await request(app)
          .post("/api/v1/agent/enroll")
          .send({ token: created.body.enrollmentToken });
        servers[name] = {
          id: created.body.id,
          credential: enrolled.body.credential,
        };
        expect((await heartbeat(name)).status).toBe(200);
      }
      for (const [arch, img] of [
        ["amd64", image],
        ["arm64", armImage],
      ])
        expect(
          (
            await mutate("post", "/api/v1/profiles", {
              name: "node",
              architecture: arch,
              image: img,
              cpu: 1.5,
              memoryMb: 4096,
              diskGb: 8,
              timeoutMinutes: 60,
              approved: true,
            })
          ).status,
        ).toBe(200);
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata) VALUES(1,'app',true,'{}'),(2,'tools',true,'{}'),(3,'public-site',false,'{\"eligibility\":[\"Public repositories are rejected\"]}')",
      );
    }, 60000);
    afterAll(async () => {
      await db.pool.end();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.pool.end();
    });

    it("shows worker readiness and suggests reviewed profiles without seeding them", async () => {
      const server = servers.amd!;
      const detail = () => get("/api/v1/servers/" + server.id);
      const seed = amd64Profiles.find(
        (profile) => profile.name === "monorepo",
      )!;
      const unverifiedImage = "ghcr.io/example/runner@sha256:" + "e".repeat(64);
      const report = {
        ...capabilities("amd64"),
        verified: false,
        images: [
          ...capabilities("amd64").images,
          { image: seed.image, verified: true },
          { image: unverifiedImage, verified: false },
        ],
      };
      const [missing, unverified] = [randomUUID(), randomUUID()];
      try {
        expect((await detail()).body.readiness).toMatchObject({
          workerIssues: [],
          scheduling: { paused: true, mode: "single", activeServerId: null },
          architecture: "amd64",
          approvedProfiles: [{ name: "node", status: "verified" }],
          seedCandidates: [],
        });
        await db.pool.query(
          "INSERT INTO runner_profiles (id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'missing','amd64',$3,1,2048,8,30,true),($2,'unverified','amd64',$4,1,2048,8,30,true)",
          [missing, unverified, armImage, unverifiedImage],
        );
        const sent = await request(app)
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", "Bearer " + server.credential)
          .send({ version: 1, capabilities: report, events: [], runners: [] });
        expect(sent.status).toBe(200);
        expect((await detail()).body.readiness).toMatchObject({
          workerIssues: ["Runtime or security isolation verification failed"],
          approvedProfiles: [
            { name: "missing", status: "missing" },
            { name: "node", status: "verified" },
            { name: "unverified", status: "unverified" },
          ],
          seedCandidates: ["monorepo"],
        });
        expect(
          (
            await db.pool.query(
              "SELECT 1 FROM runner_profiles WHERE name='monorepo' AND architecture='amd64'",
            )
          ).rowCount,
        ).toBe(0);
      } finally {
        await db.pool.query("DELETE FROM runner_profiles WHERE id IN ($1,$2)", [
          missing,
          unverified,
        ]);
        expect((await heartbeat("amd")).status).toBe(200);
      }
    });
    it("exposes connection state, provider metadata, OpenAPI and sign-in providers", async () => {
      const list = await get("/api/v1/servers");
      expect(
        list.body.items.map((s: { connection: string }) => s.connection),
      ).toEqual(["online", "online"]);
      expect((await request(app).get("/api/v1/auth/providers")).body).toEqual({
        password: true,
        github: false,
      });
      expect((await request(app).get("/api/v1/auth/github/start")).status).toBe(
        404,
      );
      expect(
        (await request(app).get("/api/v1/openapi.json")).body.openapi,
      ).toBe("3.1.0");
      expect(
        (
          await request(app)
            .options("/api/v1/servers")
            .set("Origin", env.WEB_ORIGINS)
        ).headers["access-control-allow-origin"],
      ).toBe(env.WEB_ORIGINS);
      expect(
        (
          await request(app)
            .options("/api/v1/servers")
            .set("Origin", "https://preview.vercel.app")
        ).status,
      ).toBe(403);
    });
    it("accepts bounded runtime verification diagnostics from an enrolled worker", async () => {
      const server = servers.arm!;
      const runtimeVerificationFailure = {
        invalidatedAt: "2026-06-10T15:37:41Z",
        changedInputs: ["firewall", "dns"],
        unreadableInputs: ["routes"],
      };
      const runtimeStatus = {
        brokerResponsive: true,
        issue: "VERIFICATION_RECORD_MISSING",
        recovery: {
          phase: "backoff",
          code: "SECURITY_POLICY_FAILED",
          attempt: 1,
          lastAttemptAt: 1000,
          nextAttemptAt: 1030,
          lastVerifiedAt: 900,
          lastCheckedAt: 970,
        },
      };
      const report = (failure: unknown) =>
        request(app)
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", "Bearer " + server.credential)
          .send({
            version: 1,
            capabilities: {
              ...capabilities("arm64"),
              verified: false,
              runtimeVerificationFailure: failure,
              runtimeStatus,
            },
            events: [],
            runners: [],
          });
      try {
        const response = await report(runtimeVerificationFailure);
        expect(response.status).toBe(200);
        expect(response.body.runtimeRecoverySupported).toBe(true);
        const detail = await get("/api/v1/servers/" + server.id);
        expect(detail.body.capabilities).toMatchObject({
          verified: false,
          runtimeVerificationFailure,
          runtimeStatus,
        });
        expect(
          (
            await report({
              ...runtimeVerificationFailure,
              changedInputs: ["nameserver 192.0.2.10"],
            })
          ).status,
        ).toBe(400);
      } finally {
        expect((await heartbeat("arm")).status).toBe(200);
      }
    });
    it("records why jobs wait and never provisions untrusted, paused or unmatched work", async () => {
      await queueJob(10);
      await scheduler.tick();
      expect((await get("/api/v1/scheduling")).body.waiting[0].reason).toBe(
        "Global scheduling is paused",
      );
      expect(
        (
          await mutate("patch", "/api/v1/scheduling", {
            paused: false,
            mode: "single",
            maximum: 4,
          })
        ).status,
      ).toBe(200);
      await scheduler.tick();
      const reason = async (id: number) =>
        (
          await db.pool.query(
            "SELECT reason,unschedulable FROM job_scheduling_decisions WHERE job_id=$1",
            [id],
          )
        ).rows[0];
      expect((await reason(10)).reason).toBe("Repository is not trusted");
      expect(
        (
          await mutate("patch", "/api/v1/repositories/3/policy", {
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await mutate("patch", "/api/v1/repositories/1/policy", {
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
            maximum: 4,
          })
        ).status,
      ).toBe(200);
      await scheduler.tick();
      expect((await reason(10)).reason).toBe(
        "No active execution server is selected",
      );
      await queueJob(11, ["self-hosted", "linux", "personal-ci", "gpu"]);
      await scheduler.tick();
      expect(await reason(11)).toMatchObject({ unschedulable: true });
      expect(calls.jit).toHaveLength(0);
    });
    it("activates the first server through the switch state machine and provisions on it", async () => {
      const activate = await mutate(
        "post",
        `/api/v1/servers/${servers.amd!.id}/action`,
        { action: "activate", acceptIncompatibleJobs: true },
      );
      expect(activate.status).toBe(202);
      await scheduler.tick();
      expect((await switchState(activate.body.id)).state).toBe("completed");
      expect(
        (
          await db.pool.query(
            "SELECT value FROM system_settings WHERE key='scheduler'",
          )
        ).rows[0].value.activeServerId,
      ).toBe(servers.amd!.id);
      await scheduler.tick();
      expect(calls.jit).toHaveLength(1);
      const delivered = await commands("amd");
      expect(delivered.map((c) => c.payload.type)).toContain(
        "PROVISION_RUNNER",
      );
      expect(delivered.map((c) => c.payload.type)).toContain("RESUME");
      expect(await commands("arm")).toEqual([]);
      const provision = delivered.find(
        (c) => c.payload.type === "PROVISION_RUNNER",
      )!;
      await heartbeat("amd", [
        {
          id: randomUUID(),
          name: provision.payload.name,
          type: "runner.started",
          detail: "",
        },
        {
          id: randomUUID(),
          commandId: provision.id,
          type: "command.completed",
          detail: "",
        },
      ]);
      const timeline = await get(
        `/api/v1/runners/${provision.payload.name}/timeline`,
      );
      expect(
        timeline.body.events.map((e: { state: string }) => e.state),
      ).toEqual([
        "reserved",
        "registration_pending",
        "registered",
        "command_pending",
        "online",
      ]);
      expect(JSON.stringify(timeline.body)).not.toContain("jit-config");
      expect(
        (await get("/api/v1/runners/..%2F..%2Fetc%2Fpasswd/timeline")).status,
      ).toBe(404);
    });
    it("drains, waits for cleanup and activates the ARM64 target without migrating running jobs", async () => {
      const runner = (
        await db.pool.query(
          "SELECT * FROM runner_instances WHERE state='online'",
        )
      ).rows[0];
      await db.pool.query(
        "INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,runner_id,metadata) VALUES(12,1,10,1,'in_progress','[]',$1,'{}')",
        [runner.github_id],
      );
      const preview = await get(
        `/api/v1/servers/${servers.arm!.id}/switch-preview`,
      );
      expect(preview.body.canActivate).toBe(true);
      expect(
        preview.body.incompatibleJobs.map((j: { reason: string }) => j.reason),
      ).toContain("No approved native profile matches workflow labels");
      expect(
        (await mutate("post", `/api/v1/servers/${servers.arm!.id}/switch`, {}))
          .status,
      ).toBe(409);
      const requested = await mutate(
        "post",
        `/api/v1/servers/${servers.arm!.id}/switch`,
        { acceptIncompatibleJobs: true, drainTimeoutMinutes: 10 },
      );
      expect(requested.status).toBe(202);
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.amd!.id}/switch`, {
            acceptIncompatibleJobs: true,
          })
        ).status,
      ).toBe(409);
      await scheduler.tick();
      expect(await switchState(requested.body.id)).toMatchObject({
        state: "draining",
        reason: expect.stringMatching(/running job/),
      });
      expect((await commands("amd")).map((c) => c.payload.type)).toContain(
        "DRAIN",
      );
      await queueJob(13);
      await scheduler.tick();
      expect(calls.jit).toHaveLength(1);
      // The job finishes on the source; cleanup is required before activation.
      await db.pool.query(
        "UPDATE jobs SET status='completed',conclusion='success' WHERE id=12",
      );
      await scheduler.tick();
      expect((await switchState(requested.body.id)).state).toBe(
        "waiting_for_cleanup",
      );
      const terminate = (await commands("amd")).find(
        (c) => c.payload.type === "TERMINATE_MANAGED_RUNNER",
      )!;
      await heartbeat("amd", [
        {
          id: randomUUID(),
          name: terminate.payload.name,
          type: "runner.destroyed",
          detail: "",
        },
        {
          id: randomUUID(),
          commandId: terminate.id,
          type: "command.completed",
          detail: "",
        },
      ]);
      await scheduler.tick();
      expect((await switchState(requested.body.id)).state).toBe("completed");
      const states = (await db.pool.query("SELECT id,state FROM servers")).rows;
      expect(states.find((s) => s.id === servers.arm!.id).state).toBe("active");
      expect(states.find((s) => s.id === servers.amd!.id).state).toBe(
        "standby",
      );
      await scheduler.tick();
      expect(calls.jit).toHaveLength(2);
      // New work now lands on the ARM64 target (its dedicated preset allows one runner).
      expect(
        (
          await db.pool.query(
            "SELECT server_id FROM runner_instances ORDER BY created_at DESC LIMIT 1",
          )
        ).rows[0].server_id,
      ).toBe(servers.arm!.id);
    });
    it("rolls back a completed switch through a new drained switch and supports cancellation", async () => {
      const completed = (
        await db.pool.query(
          "SELECT id FROM server_switch_operations WHERE state='completed' ORDER BY created_at DESC LIMIT 1",
        )
      ).rows[0];
      const rollback = await mutate(
        "post",
        `/api/v1/switches/${completed.id}/rollback`,
      );
      expect(rollback.status).toBe(200);
      await scheduler.tick();
      expect((await switchState(rollback.body.id)).state).toMatch(
        /^(draining|waiting_for_cleanup)$/,
      );
      expect(
        (await mutate("post", `/api/v1/switches/${rollback.body.id}/cancel`))
          .status,
      ).toBe(200);
      expect((await switchState(rollback.body.id)).state).toBe("cancelled");
      expect(
        (
          await db.pool.query("SELECT state FROM servers WHERE id=$1", [
            servers.arm!.id,
          ])
        ).rows[0].state,
      ).toBe("active");
      expect(
        (await mutate("post", `/api/v1/switches/${rollback.body.id}/cancel`))
          .status,
      ).toBe(409);
    });
    it("fences an unreachable source with a forced cutover that requires recent authentication", async () => {
      const op = await mutate(
        "post",
        `/api/v1/servers/${servers.amd!.id}/switch`,
        { acceptIncompatibleJobs: true },
      );
      expect(op.status, JSON.stringify(op.body)).toBe(202);
      await scheduler.tick();
      expect((await switchState(op.body.id)).state).toMatch(
        /^(draining|waiting_for_cleanup)$/,
      );
      // Keep one runner reserved on the source so cleanup cannot be confirmed.
      await queueJob(14);
      const held = (
        await db.pool.query(
          "SELECT name FROM runner_instances WHERE server_id=$1 AND state NOT IN ('destroyed','failed')",
          [servers.arm!.id],
        )
      ).rows;
      if (!held.length) {
        const profile = (
          await db.pool.query(
            "SELECT id FROM runner_profiles WHERE architecture='arm64'",
          )
        ).rows[0].id;
        await db.pool.query(
          "INSERT INTO runner_instances(name,server_id,repo_id,job_id,profile_id,state,cpu,memory_mb,disk_gb) VALUES('personal-ci-1-personal-ci-arm64-bbbbbbbbbbbb',$1,1,14,$2,'busy',1.5,4096,8)",
          [servers.arm!.id, profile],
        );
        await db.pool.query(
          "INSERT INTO job_reservations VALUES(14,'personal-ci-1-personal-ci-arm64-bbbbbbbbbbbb',$1)",
          [servers.arm!.id],
        );
      }
      // The ARM source loses connectivity while its runner still holds a reservation.
      await db.pool.query(
        "UPDATE servers SET heartbeat_at=now()-interval '10 minutes' WHERE id=$1",
        [servers.arm!.id],
      );
      await db.pool.query(
        "UPDATE runner_instances SET state='terminating' WHERE server_id=$1 AND state NOT IN ('destroyed','failed')",
        [servers.arm!.id],
      );
      await scheduler.tick();
      expect(await switchState(op.body.id)).toMatchObject({
        state: "blocked",
        reason: expect.stringMatching(/Source unreachable/),
      });
      expect(
        (
          await mutate("post", `/api/v1/switches/${op.body.id}/force`, {
            confirm: "wrong",
            evidence: "Provider console shows the VM stopped",
          })
        ).status,
      ).toBe(409);
      await db.pool.query(
        "UPDATE sessions SET authenticated_at=now()-interval '1 hour'",
      );
      const stale = await mutate(
        "post",
        `/api/v1/switches/${op.body.id}/force`,
        { confirm: "arm", evidence: "Provider console shows the VM stopped" },
      );
      expect(stale.status).toBe(403);
      expect(stale.body.reauthenticate).toBe(true);
      expect(
        (
          await mutate("post", "/api/v1/auth/reauthenticate", {
            password: "wrong",
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await mutate("post", "/api/v1/auth/reauthenticate", {
            password: "platform-test-password",
          })
        ).status,
      ).toBe(200);
      const before = (
        await db.pool.query("SELECT generation FROM servers WHERE id=$1", [
          servers.arm!.id,
        ])
      ).rows[0].generation;
      const forced = await mutate(
        "post",
        `/api/v1/switches/${op.body.id}/force`,
        { confirm: "arm", evidence: "Provider console shows the VM stopped" },
      );
      expect(forced.status).toBe(200);
      expect(forced.body.fencing.orphanedRunners).toHaveLength(1);
      await scheduler.tick();
      expect((await switchState(op.body.id)).state).toBe("completed");
      const arm = (
        await db.pool.query(
          "SELECT generation,state FROM servers WHERE id=$1",
          [servers.arm!.id],
        )
      ).rows[0];
      expect(arm).toEqual({ generation: before + 1, state: "maintenance" });
      // Commands issued before fencing are never delivered to the fenced generation.
      await db.pool.query("UPDATE servers SET heartbeat_at=now() WHERE id=$1", [
        servers.arm!.id,
      ]);
      expect(
        (await commands("arm")).every(
          (c) => c.payload.type === "TERMINATE_MANAGED_RUNNER",
        ),
      ).toBe(true);
      await scheduler.tick();
      const orphan = (
        await db.pool.query(
          "SELECT state FROM runner_instances WHERE server_id=$1 AND state NOT IN ('destroyed','failed')",
          [servers.arm!.id],
        )
      ).rows[0];
      expect(orphan.state).toBe("terminating");
    });
    it("issues local scheduling commands for lifecycle actions and rejects invalid transitions", async () => {
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.arm!.id}/action`, {
            action: "pause",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.arm!.id}/action`, {
            action: "leave-maintenance",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.arm!.id}/action`, {
            action: "pause",
          })
        ).status,
      ).toBe(200);
      const types = (await commands("arm")).map((c) => c.payload.type);
      expect(types).toContain("PAUSE_SCHEDULING");
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.amd!.id}/action`, {
            action: "decommission",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.arm!.id}/action`, {
            action: "rotate-credentials",
          })
        ).status,
      ).toBe(200);
      const beat = await heartbeat("arm", [], {
        scheduling: "paused",
        upgrade: null,
      });
      expect(beat.body.rotate).toBe(true);
      expect(
        (
          await db.pool.query("SELECT agent_state FROM servers WHERE id=$1", [
            servers.arm!.id,
          ])
        ).rows[0].agent_state.scheduling,
      ).toBe("paused");
      const rotated = await request(app)
        .post("/api/v1/agent/rotate")
        .set("Authorization", "Bearer " + servers.arm!.credential)
        .send({});
      servers.arm!.credential = rotated.body.credential;
      expect((await heartbeat("arm")).body.rotate).toBe(false);
    });
    it("tracks GitHub operations as pending until synchronized state confirms them", async () => {
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(500,1,'CI','.github/workflows/ci.yml','active')",
      );
      await db.pool.query(
        'INSERT INTO github_sync_state(key,value) VALUES(\'permissions\',\'{"actions":"read","administration":"write"}\')',
      );
      const denied = await mutate("post", "/api/v1/runs/10/action", {
        action: "cancel",
      });
      expect(denied.status).toBe(409);
      expect(denied.body.error).toMatch(/actions:write/);
      await db.pool.query(
        'UPDATE github_sync_state SET value=\'{"actions":"write","administration":"write","contents":"read"}\' WHERE key=\'permissions\'',
      );
      const cancel = await mutate("post", "/api/v1/runs/10/action", {
        action: "cancel",
      });
      expect(cancel.status).toBe(202);
      expect(cancel.body.state).toBe("pending");
      const disable = await mutate("post", "/api/v1/workflows/500/state", {
        enabled: false,
      });
      expect(disable.status).toBe(202);
      expect(calls.requests).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/cancel$/),
          expect.stringMatching(/disable$/),
        ]),
      );
      await confirmOperations(db);
      expect(
        (await get("/api/v1/github/operations?target=10")).body.items[0].state,
      ).toBe("pending");
      await db.pool.query(
        "UPDATE workflow_runs SET status='completed',conclusion='cancelled' WHERE id=10",
      );
      await db.pool.query(
        "UPDATE workflows SET state='disabled_manually' WHERE id=500",
      );
      await confirmOperations(db);
      expect(
        (await get("/api/v1/github/operations")).body.items.every(
          (o: { state: string }) => o.state === "confirmed",
        ),
      ).toBe(true);
    });
    it("applies bulk policy updates with per-repository results and audits them", async () => {
      const untrusted = await mutate("post", "/api/v1/repositories/bulk", {
        ids: [2, 3],
        changes: { trusted: true },
        confirm: true,
      });
      expect(untrusted.status).toBe(200);
      expect(untrusted.body.results).toEqual([
        { id: 2, ok: true },
        { id: 3, ok: false, error: expect.stringMatching(/not eligible/) },
      ]);
      expect(
        (
          await mutate("post", "/api/v1/repositories/bulk", {
            ids: [2],
            changes: { assignment: "dedicated" },
            confirm: true,
          })
        ).body.results[0].ok,
      ).toBe(false);
      expect(
        (
          await mutate("post", "/api/v1/repositories/bulk", {
            ids: [2],
            changes: { enabled: true },
          })
        ).status,
      ).toBe(400);
      // Both accepted bulk requests are audited; the unconfirmed request is rejected before any change.
      expect(
        (await get("/api/v1/audit?q=repository.bulk")).body.items,
      ).toHaveLength(2);
    });
    it("serves overview, analytics, security and filtered lists without leaking secrets", async () => {
      for (const path of [
        "overview",
        "analytics?hours=24",
        "security",
        "scheduling",
        "repositories/1",
        `servers/${servers.amd!.id}`,
        "runners?filter=destroyed",
        "jobs?filter=queued",
      ]) {
        const r = await get("/api/v1/" + path);
        expect(r.status, path).toBe(200);
        expect(JSON.stringify(r.body)).not.toContain(servers.amd!.credential);
        expect(JSON.stringify(r.body)).not.toContain("jit-config");
      }
      expect(
        (
          await get(
            "/api/v1/analytics?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z",
          )
        ).status,
      ).toBe(400);
      expect(
        (await get("/api/v1/servers?filter=%27%20OR%201%3D1--")).body.items,
      ).toHaveLength(0);
      expect(
        (await get("/api/v1/jobs?filter=queued")).body.items.every(
          (j: { status: string }) => j.status === "queued",
        ),
      ).toBe(true);
    });
    it("aggregates telemetry and applies retention", async () => {
      await db.pool.query(
        'INSERT INTO server_metrics(server_id,data,created_at) VALUES($1,\'{"cpuPercent":40,"memoryPercent":50,"diskGb":100}\',now()-interval \'3 hours\'),($1,\'{"cpuPercent":60,"memoryPercent":50,"diskGb":100}\',now()-interval \'3 hours\')',
        [servers.amd!.id],
      );
      await db.pool.query(
        "INSERT INTO server_metrics(server_id,data,created_at) VALUES($1,'{\"cpuPercent\":1}',now()-interval '30 days')",
        [servers.amd!.id],
      );
      await maintain(db);
      expect(
        (
          await db.pool.query(
            "SELECT cpu FROM server_metrics_hourly WHERE server_id=$1 AND samples=2",
            [servers.amd!.id],
          )
        ).rows[0].cpu,
      ).toBe(50);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM server_metrics WHERE created_at<now()-interval '8 days'",
          )
        ).rowCount,
      ).toBe(0);
    });
    it("requires recent authentication for revocation and revokes immediately", async () => {
      await db.pool.query(
        "UPDATE sessions SET authenticated_at=now()-interval '1 hour'",
      );
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.amd!.id}/action`, {
            action: "revoke",
          })
        ).status,
      ).toBe(403);
      await mutate("post", "/api/v1/auth/reauthenticate", {
        password: "platform-test-password",
      });
      // Active servers can be revoked; the active selection is cleared so nothing schedules there.
      expect(
        (
          await mutate("post", `/api/v1/servers/${servers.amd!.id}/action`, {
            action: "revoke",
          })
        ).status,
      ).toBe(200);
      expect((await heartbeat("amd")).status).toBe(401);
      expect(
        (
          await db.pool.query(
            "SELECT value FROM system_settings WHERE key='scheduler'",
          )
        ).rows[0].value.activeServerId,
      ).toBeNull();
    });
    it("reconciles a supported private flag idempotently and respects overrides, trust and visibility", async () => {
      const id = 919191,
        workflow = {
          id: 919192,
          path: ".github/workflows/ci.yml",
          name: "CI",
          state: "active",
        };
      const metadata = {
        default_branch: "main",
        private: true,
        installed: true,
        eligibility: [],
      };
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata) VALUES($1,'routing-fixture',true,$2)",
        [id, metadata],
      );
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES($1,$2,$3,$4,$5)",
        [workflow.id, id, workflow.name, workflow.path, workflow.state],
      );
      // The mock models GitHub's read/create/update contract and permission failures.
      let flag: string | undefined;
      let denied = false;
      let shared = false;
      let workflowMode = "standard";
      let actionRuntime = "docker";
      let moveBranch = false;
      let branchReads = 0;
      const pinned = "a".repeat(40);
      const contentRefs: string[] = [];
      const writes: string[] = [];
      const routingGitHub = {
        c: github.c,
        api: {
          rest: {
            repos: {
              getBranch: async () => ({
                data: {
                  name: "main",
                  commit: {
                    sha:
                      moveBranch && branchReads++ > 0 ? "b".repeat(40) : pinned,
                  },
                },
              }),
              getContent: async ({
                path,
                ref,
              }: {
                path: string;
                ref: string;
              }) => {
                contentRefs.push(ref);
                let content: string;
                switch (path) {
                  case workflow.path:
                    content = guardedWorkflow("PROJECT_CI");
                    if (workflowMode === "local")
                      content +=
                        "    steps: [{uses: ./.github/actions/outer}]\n";
                    if (workflowMode === "service")
                      content += "    services: {db: {image: 'postgres:18'}}\n";
                    if (workflowMode === "hosted-docker")
                      content = content.replace(
                        "runs-on: ubuntu-latest",
                        "runs-on: ubuntu-latest\n    steps: [{uses: 'docker://alpine:3'}]",
                      );
                    break;
                  case ".github/actions/outer/action.yml":
                    content =
                      "runs: {using: composite, steps: [{uses: ./.github/actions/inner}, {uses: actions/checkout@v4}]}";
                    break;
                  case ".github/actions/inner/action.yml":
                    if (actionRuntime === "missing")
                      throw Object.assign(new Error("missing"), {
                        status: 404,
                      });
                    content =
                      actionRuntime === "docker"
                        ? "runs: {using: docker, image: Dockerfile}"
                        : "runs: {using: node24, main: index.js}";
                    break;
                  case ".github/actions/inner/action.yaml":
                    throw Object.assign(new Error("missing"), { status: 404 });
                  default:
                    content =
                      "on: push\nenv: { FLAG: '${{ vars.PROJECT_CI }}' }\njobs: {}";
                }
                return {
                  data: {
                    type: "file",
                    size: Buffer.byteLength(content),
                    encoding: "base64",
                    content: Buffer.from(content).toString("base64"),
                  },
                };
              },
            },
          },
          request: async (route: string, parameters: { value?: string }) => {
            if (denied)
              throw Object.assign(new Error("denied"), { status: 403 });
            if (route.startsWith("GET")) {
              if (flag === undefined)
                throw Object.assign(new Error("missing"), { status: 404 });
              return { data: { value: flag } };
            }
            writes.push(route.split(" ")[0]!);
            flag = parameters.value;
            return { data: {} };
          },
        },
      } as unknown as GitHub;
      const reconcile = async () => {
        const row = (
          await db.pool.query(
            "SELECT id,name,eligible,metadata,policy FROM repositories WHERE id=$1",
            [id],
          )
        ).rows[0];
        return reconcileRepositoryRouting(
          db,
          routingGitHub,
          row,
          shared
            ? [
                workflow,
                {
                  ...workflow,
                  id: workflow.id + 1,
                  path: ".github/workflows/other.yml",
                },
              ]
            : [workflow],
        );
      };
      expect((await reconcile()).desired).toBe("self-hosted");
      expect(writes).toEqual([]);
      await db.pool.query(
        "UPDATE repositories SET policy=policy || $2::jsonb WHERE id=$1",
        [
          id,
          JSON.stringify({ trusted: true, enabled: true, profile: "monorepo" }),
        ],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($2,'monorepo','amd64',$1,2,2048,10,30,true) ON CONFLICT DO NOTHING",
        [image, randomUUID()],
      );
      shared = true;
      expect((await reconcile()).workflows[0]?.status).toBe("review-required");
      expect(writes).toEqual([]);
      shared = false;
      workflowMode = "local";
      expect((await reconcile()).workflows[0]).toMatchObject({
        status: "review-required",
        synchronization: expect.stringContaining("Docker action"),
      });
      actionRuntime = "missing";
      expect((await reconcile()).workflows[0]).toMatchObject({
        status: "review-required",
        synchronization: expect.stringContaining(
          "could not be fully inspected",
        ),
      });
      workflowMode = "service";
      expect((await reconcile()).workflows[0]).toMatchObject({
        status: "review-required",
        synchronization: expect.stringContaining(
          "Service containers are unsupported",
        ),
      });
      workflowMode = "local";
      actionRuntime = "node";
      moveBranch = true;
      expect((await reconcile()).workflows[0]).toMatchObject({
        status: "review-required",
        synchronization: expect.stringContaining(
          "branch changed during inspection",
        ),
      });
      expect(writes).toEqual([]);
      moveBranch = false;
      expect((await reconcile()).workflows[0]?.actual).toBe("self-hosted");
      expect(new Set(contentRefs)).toEqual(new Set([pinned]));
      workflowMode = "hosted-docker";
      await reconcile();
      expect(writes).toEqual(["POST"]);
      workflowMode = "local";
      actionRuntime = "docker";
      expect((await reconcile()).workflows[0]).toMatchObject({
        actual: "self-hosted",
        status: "review-required",
        synchronization: expect.stringContaining("Docker action"),
      });
      expect(writes).toEqual(["POST"]);
      expect(
        (
          await mutate("patch", `/api/v1/repositories/${id}/routing`, {
            routing: "github-hosted",
            workflowId: workflow.id,
          })
        ).status,
      ).toBe(202);
      expect((await reconcile()).workflows[0]?.actual).toBe("github-hosted");
      expect(writes).toEqual(["POST", "PATCH"]);
      expect(
        (await get(`/api/v1/repositories/${id}/routing`)).body
          .workflowOverrides[String(workflow.id)],
      ).toBe("github-hosted");
      expect(
        (await mutate("post", `/api/v1/repositories/${id}/routing/reconcile`))
          .status,
      ).toBe(202);
      denied = true;
      expect((await reconcile()).workflows[0]?.status).toBe("sync-failed");
      denied = false;
      flag = "TRUE";
      await db.pool.query(
        "UPDATE repositories SET eligible=false,metadata=$2 WHERE id=$1",
        [
          id,
          {
            ...metadata,
            private: false,
            eligibility: ["Public repositories are rejected"],
          },
        ],
      );
      expect((await reconcile()).desired).toBe("github-hosted");
      expect(flag).toBe("false");
      expect(
        (
          await mutate("patch", `/api/v1/repositories/${id}/routing`, {
            routing: "self-hosted",
            workflowId: workflow.id,
          })
        ).status,
      ).toBe(202);
      flag = "true";
      expect((await reconcile()).workflows[0]).toMatchObject({
        desired: "self-hosted",
        status: "blocked",
      });
      expect(flag).toBe("true");
    });
    it("enrolls an eligible private repository and routes its default-branch workflow until trust is invalidated", async () => {
      const id = 919195,
        workflow = {
          id: 919196,
          path: ".github/workflows/ci.yml",
          name: "CI",
          state: "active",
        };
      const branch = "trunk";
      let visibility = "private";
      let flag: string | undefined;
      const api = {
        c: { ...github.c, github: { owner: "owner", installation_id: 1 } },
        checkInstallation: async () => {},
        api: {
          paginate: async (route: string) => {
            if (route.includes("installation/repositories"))
              return [
                {
                  id,
                  name: "discovery-fixture",
                  private: visibility === "private",
                  visibility,
                  owner: { login: "owner" },
                  default_branch: branch,
                  fork: false,
                },
              ];
            return route.endsWith("/workflows") ? [workflow] : [];
          },
          request: async (route: string, parameters: { value?: string }) => {
            if (route.includes("/installations/"))
              return { data: { permissions: {}, account: { login: "owner" } } };
            if (route.endsWith("/runs")) return { data: { workflow_runs: [] } };
            if (route.startsWith("GET ") && flag !== undefined)
              return { data: { value: flag } };
            if (route.startsWith("POST ") || route.startsWith("PATCH ")) {
              flag = parameters.value;
              return { data: {} };
            }
            throw Object.assign(new Error("flag missing"), { status: 404 });
          },
          rest: {
            repos: {
              getBranch: async () => ({
                data: { name: branch, commit: { sha: "a".repeat(40) } },
              }),
              getContent: async () => ({
                data: {
                  encoding: "base64",
                  content: Buffer.from(
                    guardedWorkflow("ROUTE_CI")
                      .replaceAll("main", branch)
                      .replace("monorepo", "node"),
                  ).toString("base64"),
                },
              }),
            },
          },
        },
      } as unknown as GitHub;
      const inventory = new GitHubSync(db, api);
      await inventory.sync(true);
      const repo = async () =>
        (
          await db.pool.query(
            "SELECT eligible,policy,metadata FROM repositories WHERE id=$1",
            [id],
          )
        ).rows[0];
      expect(await repo()).toMatchObject({
        eligible: true,
        policy: {
          trusted: true,
          enabled: true,
          branches: [branch],
          events: ["push", "workflow_dispatch"],
        },
        metadata: { visibility: "private" },
      });
      expect(flag).toBe("true");
      expect(
        (
          await db.pool.query("SELECT path FROM workflows WHERE id=$1", [
            workflow.id,
          ])
        ).rows[0].path,
      ).toBe(workflow.path);
      await db.pool.query(
        "UPDATE repositories SET policy=policy || $2::jsonb WHERE id=$1",
        [
          id,
          JSON.stringify({
            trusted: true,
            enabled: true,
            runnerRouting: "github-hosted",
          }),
        ],
      );
      visibility = "public";
      await inventory.sync(true);
      expect(await repo()).toMatchObject({
        eligible: false,
        metadata: { visibility: "public" },
      });
      visibility = "private";
      await inventory.sync(true);
      expect(await repo()).toMatchObject({
        eligible: true,
        policy: {
          trusted: false,
          enabled: false,
          runnerRouting: "github-hosted",
        },
      });
    });

    it("enrolls existing untouched repositories and preserves opt-outs during discovery", async () => {
      const id = 929195;
      const fixtures = [
        { id, name: "untouched" },
        { id: id + 1, name: "manually-reviewed" },
        { id: id + 2, name: "hosted-override" },
        { id: id + 3, name: "denied-override" },
        { id: id + 4, name: "private-fork", fork: true },
        { id: id + 5, name: "public-repository", private: false },
      ];
      await db.pool.query(
        `INSERT INTO repositories(id, name, eligible, metadata)
         VALUES($1,'untouched',true,$5),($2,'manually-reviewed',true,$5),
               ($3,'hosted-override',true,$5),($4,'denied-override',true,$5)`,
        [id, id + 1, id + 2, id + 3, { private: true, installed: true }],
      );
      await db.pool.query(
        "INSERT INTO repository_trust_history(repo_id,policy) SELECT id,policy FROM repositories WHERE id=$1",
        [id + 1],
      );
      await db.pool.query(
        "UPDATE repositories SET policy=policy || $2 WHERE id=$1",
        [id + 2, { runnerRouting: "github-hosted" }],
      );
      await db.pool.query(
        "UPDATE repositories SET policy=policy || $2 WHERE id=$1",
        [id + 3, { eligibilityOverride: "deny" }],
      );
      const api = {
        c: github.c,
        checkInstallation: async () => {},
        api: {
          paginate: async (route: string) =>
            route.includes("installation/repositories")
              ? fixtures.map((fixture) => ({
                  private: true,
                  owner: { login: "owner" },
                  default_branch: "main",
                  fork: false,
                  ...fixture,
                }))
              : [],
          request: async (route: string) =>
            route.includes("/installations/")
              ? { data: { account: { login: "owner" } } }
              : { data: { workflow_runs: [] } },
        },
      } as unknown as GitHub;
      const inventory = new GitHubSync(db, api);
      const setting = "/api/v1/settings/repository-policy";
      const setEnrollment = async (enabled: boolean) =>
        expect(
          (
            await mutate("patch", setting, {
              automaticPrivateRepositoryEnrollment: enabled,
            })
          ).body.settings.automaticPrivateRepositoryEnrollment,
        ).toBe(enabled);
      const enrolled = async () =>
        (
          await db.pool.query(
            `SELECT name FROM repositories WHERE id BETWEEN $1 AND $2
              AND policy->>'trusted'='true' AND policy->>'enabled'='true'`,
            [id, id + fixtures.length - 1],
          )
        ).rows.map(({ name }) => name);

      await setEnrollment(false);
      await inventory.sync();
      expect(await enrolled()).toEqual([]);
      await setEnrollment(true);
      await inventory.sync();
      expect(await enrolled()).toEqual(["untouched"]);
      await inventory.sync(true);
      expect(
        (
          await db.pool.query(
            "SELECT policy FROM repository_trust_history WHERE repo_id=$1",
            [id],
          )
        ).rows,
      ).toMatchObject([{ policy: { trusted: true, enabled: true } }]);
    });

    it("previews and applies repository settings and fails closed on a signed visibility change", async () => {
      const id = 919200;
      const pathname = "/api/v1/settings/repository-policy";
      const repo = `/api/v1/repositories/${id}`;
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,metadata,policy)
          VALUES($1,'policy-fixture',true,'{"installed":true,"visibility":"private","identityReasons":[]}',
            '{"trusted":true,"enabled":true,"branches":["main"],"events":["push"]}')`,
        [id],
      );
      await db.pool.query(
        "INSERT INTO build_cache_namespaces(repo_id,enabled,writable,quota_bytes,retention_days) VALUES($1,true,true,1048576,7)",
        [id],
      );
      expect((await request(app).get(pathname)).status).toBe(401);
      expect((await get(pathname)).body.settings.visibilityPolicy).toBe(
        "private-only",
      );
      expect((await get(repo + "/effective-policy")).body.effectiveRunner).toBe(
        "self-hosted",
      );
      const proposed = {
        visibilityPolicy: "selected-repositories",
        privateDefaultRunner: "github-hosted",
      };
      const preview = await mutate("post", pathname + "/preview", proposed);
      expect(preview.status).toBe(200);
      expect(preview.body.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "policy-fixture",
            after: expect.objectContaining({ eligible: false }),
          }),
        ]),
      );
      expect((await get(pathname)).body.settings.visibilityPolicy).toBe(
        "private-only",
      );
      expect((await mutate("patch", pathname, proposed)).status).toBe(200);
      expect(
        (await mutate("patch", pathname, { allowRepositoryOverrides: false }))
          .body.settings,
      ).toMatchObject({
        visibilityPolicy: "selected-repositories",
        privateDefaultRunner: "github-hosted",
        allowRepositoryOverrides: false,
      });
      expect(
        (await mutate("patch", repo + "/eligibility", { override: "allow" }))
          .body.eligible,
      ).toBe(false);
      expect(
        (await mutate("patch", pathname, { allowRepositoryOverrides: true }))
          .status,
      ).toBe(200);
      expect((await get(repo + "/effective-policy")).body).toMatchObject({
        eligible: true,
        desiredRunner: "github-hosted",
      });
      expect(
        (await mutate("patch", repo + "/routing", { routing: "self-hosted" }))
          .status,
      ).toBe(202);
      expect((await get(repo + "/effective-policy")).body.effectiveRunner).toBe(
        "self-hosted",
      );
      const bulkPreview = await mutate(
        "post",
        "/api/v1/repositories/bulk/preview",
        { ids: [id, id + 1], changes: { eligibilityOverride: "deny" } },
      );
      expect(bulkPreview.body.items).toMatchObject([
        { id, after: { effectiveRunner: "blocked" } },
        { id: id + 1, error: "Unknown repository" },
      ]);
      const analytics = await get(
        `/api/v1/analytics/repository-policy?repositoryId=${id}&visibility=private`,
      );
      expect(analytics.status).toBe(200);
      expect(analytics.body.repositories).toMatchObject([
        { visibility: "private", repositories: 1, eligible: 1, trusted: 1 },
      ]);
      const secret = "disposable-visibility-test";
      const prior = process.env.GITHUB_WEBHOOK_SECRET;
      process.env.GITHUB_WEBHOOK_SECRET = secret;
      const body = JSON.stringify({
        action: "publicized",
        installation: { id: 1 },
        repository: { id },
      });
      const delivery = randomUUID();
      try {
        const send = (signature: string) =>
          request(app)
            .post("/api/v1/github/webhook")
            .set("Content-Type", "application/json")
            .set("X-GitHub-Event", "repository")
            .set("X-GitHub-Delivery", delivery)
            .set("X-Hub-Signature-256", signature)
            .send(body);
        expect((await send("invalid")).status).toBe(401);
        const signature =
          "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
        expect((await send(signature)).status).toBe(202);
        expect((await send(signature)).status).toBe(202);
      } finally {
        if (prior === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
        else process.env.GITHUB_WEBHOOK_SECRET = prior;
      }
      expect((await get(repo + "/effective-policy")).body).toMatchObject({
        desiredRunner: "self-hosted",
        effectiveRunner: "blocked",
        eligible: false,
        trusted: false,
        reasons: expect.arrayContaining([
          expect.stringContaining("awaiting verification"),
        ]),
      });
      expect(
        (
          await db.pool.query(
            "SELECT enabled,writable FROM build_cache_namespaces WHERE repo_id=$1",
            [id],
          )
        ).rows[0],
      ).toEqual({ enabled: false, writable: false });
      expect(
        (
          await db.pool.query(
            "SELECT count(*)::int AS total FROM audit_logs WHERE target=$1 AND action='repository.identity.invalidated'",
            [String(id)],
          )
        ).rows[0].total,
      ).toBe(1);
    });

    it("records explicit public trust without permitting public runs", async () => {
      const id = 919205;
      const repo = `/api/v1/repositories/${id}`;
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,metadata,policy)
         VALUES($1,'approved-public',false,'{"installed":true,"visibility":"public","identityReasons":[]}',
           '{"trusted":false,"enabled":false,"branches":["main"],"events":["push"],"eligibilityOverride":"allow","runnerRouting":"self-hosted"}')`,
        [id],
      );
      const settings = await mutate(
        "patch",
        "/api/v1/settings/repository-policy",
        { allowPublicSelfHostedExecution: true },
      );
      expect(settings.status).toBe(200);
      expect(
        (
          await mutate("post", repo + "/public-trust/approve", {
            workflows: [84],
            branches: ["unprotected"],
          })
        ).status,
      ).toBe(409);
      const approval = await mutate("post", repo + "/public-trust/approve", {
        workflows: [84],
        branches: ["main"],
      });
      expect(approval.status).toBe(200);
      expect(approval.body).toMatchObject({
        visibility: "public",
        eligible: true,
        trusted: true,
        admissionEligible: false,
        desiredRunner: "self-hosted",
        effectiveRunner: "blocked",
      });
      expect(
        (await get(repo + "/effective-policy?workflowId=85")).body,
      ).toMatchObject({ trusted: false, effectiveRunner: "blocked" });
      expect(
        (await mutate("post", repo + "/public-trust/revoke")).body,
      ).toMatchObject({ trusted: false, publicTrust: null });
    });
  },
);
