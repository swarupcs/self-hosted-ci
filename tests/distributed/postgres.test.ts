import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, sign, randomUUID } from "node:crypto";
import { migrate } from "../../packages/database/src/migrations.js";
import { database } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash, hash, cipher } from "../../apps/api/src/crypto.js";
import { Scheduler } from "../../apps/api/src/scheduler.js";
import { saveRoutingReport } from "../../apps/api/src/runner-routing.js";
import {
  advanceWorkerRollout,
  approveWorkerRollout,
  requestWorkerRollback,
  setWorkerRollout,
  workerReleaseCatalog,
  workerRolloutStatus,
} from "../../apps/api/src/worker-rollout.js";
import {
  inspectStagingRollout,
  reviewedStagingReleasePair,
} from "../../apps/api/src/staging-rollout.js";
import { releaseDocument } from "../../src/security/releases.js";
import { inspectStagingEnrollment } from "../../apps/api/src/staging-enrollment.js";
import { inspectNetworkRecovery } from "../../apps/api/src/network-recovery-evidence.js";
import type { GitHub } from "../../src/github/github.client.js";
// Explicit opt-in; each run uses an isolated schema and never production credentials.
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)(
  "PostgreSQL API, enrollment and distributed scheduling",
  () => {
    const schema = "ci_test_" + randomUUID().replaceAll("-", "");
    const adminDb = url ? database(url) : undefined;
    const scoped = new URL(url ?? "postgresql://localhost/unused");
    scoped.searchParams.set("options", `-csearch_path=${schema}`);
    const db = database(scoped.toString()),
      key = "ab".repeat(32),
      env = {
        NODE_ENV: "test" as const,
        PORT: 4000,
        DATABASE_URL: scoped.toString(),
        COMMAND_ENCRYPTION_KEY: key,
        WEB_ORIGINS: "http://localhost:3000",
        COOKIE_SAME_SITE: "lax" as const,
      };
    let app: ReturnType<typeof createApp>,
      cookie: string,
      csrf: string,
      serverId: string,
      credential: string;
    // Resolve Supertest from the API workspace where it is declared.
    let request: typeof import("../../apps/api/node_modules/supertest/index.js").default;
    beforeAll(async () => {
      request = (await import("../../apps/api/node_modules/supertest/index.js"))
        .default;
      await adminDb!.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
        [
          randomUUID(),
          "admin@example.com",
          await passwordHash("this-is-a-test-password"),
        ],
      );
      app = createApp(db, env);
    }, 30000);
    afterAll(async () => {
      await db.pool.end();
      await adminDb!.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await adminDb!.pool.end();
    });
    it("protects admin routes, rejects origins, signs in and enforces CSRF", async () => {
      expect((await request(app).get("/api/v1/servers")).status).toBe(401);
      expect(
        (
          await request(app)
            .get("/api/v1/servers")
            .set("Origin", "https://attacker.invalid")
        ).status,
      ).toBe(403);
      const login = await request(app)
        .post("/api/v1/auth/login")
        .set("Origin", env.WEB_ORIGINS)
        .send({
          email: "admin@example.com",
          password: "this-is-a-test-password",
        });
      expect(login.status).toBe(200);
      cookie = login.headers["set-cookie"][0].split(";")[0];
      csrf = login.body.csrf;
      expect(
        (
          await request(app)
            .post("/api/v1/servers")
            .set("Cookie", cookie)
            .send({ name: "worker", mode: "dedicated" })
        ).status,
      ).toBe(403);
      expect(
        (await request(app).get("/api/v1/servers").set("Cookie", cookie))
          .status,
      ).toBe(200);
    });
    it("redeems exactly one concurrent enrollment and keeps credentials out of list responses", async () => {
      const created = await request(app)
        .post("/api/v1/servers")
        .set("Cookie", cookie)
        .set("Origin", env.WEB_ORIGINS)
        .set("X-CSRF-Token", csrf)
        .send({ name: "Native test worker", mode: "dedicated" });
      expect(created.status).toBe(201);
      serverId = created.body.id;
      const results = await Promise.all(
        [1, 2].map(() =>
          request(app)
            .post("/api/v1/agent/enroll")
            .send({ token: created.body.enrollmentToken }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      credential = results.find((r) => r.status === 200)!.body.credential;
      const listed = await request(app)
        .get("/api/v1/servers")
        .set("Cookie", cookie);
      expect(JSON.stringify(listed.body)).not.toContain(credential);
      expect(JSON.stringify(listed.body)).not.toContain("credential_hash");
      expect(
        (
          await db.pool.query(
            "SELECT credential_hash FROM servers WHERE id=$1",
            [serverId],
          )
        ).rows[0].credential_hash,
      ).toBe(hash(credential));
    });
    it("rejects agent impersonation and cross-server command events", async () => {
      expect(
        (
          await request(app)
            .get("/api/v1/agent/commands")
            .set("Authorization", "Bearer fake")
        ).status,
      ).toBe(401);
      expect(
        (
          await request(app)
            .get("/api/v1/servers")
            .set("Authorization", "Bearer " + credential)
        ).status,
      ).toBe(401);
      const cap = {
        architecture: "amd64",
        cpu: 6,
        memoryMb: 16384,
        availableMemoryMb: 14000,
        diskGb: 100,
        cpuPercent: 1,
        memoryPercent: 15,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified: true,
        images: [],
      };
      const r = await request(app)
        .post("/api/v1/agent/heartbeat")
        .set("Authorization", "Bearer " + credential)
        .send({
          version: 1,
          capabilities: cap,
          runners: [],
          events: [
            {
              id: randomUUID(),
              commandId: randomUUID(),
              type: "command.completed",
              detail: "",
            },
          ],
        });
      expect(r.status).toBe(403);
    });
    it("accepts bounded host telemetry while keeping old heartbeats compatible", async () => {
      const capabilities = {
        architecture: "amd64",
        cpu: 6,
        memoryMb: 16384,
        availableMemoryMb: 14000,
        diskGb: 100,
        cpuPercent: 1,
        memoryPercent: 15,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified: true,
        images: [],
      };
      const beat = (hostResources?: object, runtimeStorage?: object) =>
        request(app)
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", "Bearer " + credential)
          .send({
            version: 1,
            capabilities,
            runners: [],
            events: [],
            hostResources,
            runtimeStorage,
          });
      const sample = {
        sampledAt: Date.now(),
        bootTime: Date.now() - 86_400_000,
        logicalCpus: 6,
        load: [0.1, 0.2, 0.3],
        memory: {
          total: 16384,
          available: 14000,
          cached: 150,
          buffers: 0,
          reclaimable: 10,
        },
        swap: { total: 100, free: 0, inPagesPerSecond: 0 },
        pressure: {},
      };
      expect(
        (
          await beat({
            ...sample,
            memory: { ...sample.memory, available: 20000 },
          })
        ).status,
      ).toBe(400);
      const runtimeStorage = {
        totalBytes: 5000,
        availableBytes: 1200,
        totalInodes: 100,
        freeInodes: 30,
      };
      expect(
        (await beat(sample, { ...runtimeStorage, availableBytes: 6000 }))
          .status,
      ).toBe(400);
      const reply = await beat(sample, runtimeStorage);
      expect(reply.status).toBe(200);
      expect(reply.body.hostResourceIntervalSeconds).toBe(15);
      expect(reply.body.runtimeStorageSupported).toBe(true);
      const storagePreview = await request(app)
        .get(`/api/v1/servers/${serverId}/maintenance-preview`)
        .set("Cookie", cookie);
      expect(storagePreview.body.runtimeStorage).toEqual({
        ...runtimeStorage,
        observedAt: expect.any(Number),
      });
      expect(
        (await beat({ ...sample, sampledAt: sample.sampledAt - 100 })).status,
      ).toBe(200);
      expect(
        (await beat({ ...sample, sampledAt: sample.sampledAt + 120_000 }))
          .status,
      ).toBe(200);
      expect((await beat()).status).toBe(200);
      const read = await request(app)
        .get(`/api/v1/servers/${serverId}`)
        .set("Cookie", cookie);
      expect(read.body.hostResources).toEqual({ sample, stale: false });
      const insight = await request(app)
        .get("/api/v1/scheduling/worker-insights")
        .set("Cookie", cookie);
      expect(insight.status).toBe(200);
      expect(
        insight.body.workers.find(
          (worker: { id: string }) => worker.id === serverId,
        ),
      ).toMatchObject({
        architecture: "amd64",
        forecasts: { cpu: { state: "insufficient-data" } },
        reliability: { attempts: 0, samples: 1 },
      });
      expect(read.body.capabilities.hostResources).toBeUndefined();
      expect(
        (
          await db.pool.query(
            "SELECT data->'hostResources' AS host FROM server_metrics WHERE server_id=$1",
            [serverId],
          )
        ).rows,
      ).toEqual([{ host: sample }]);
      for (const hours of [0.25, 720]) {
        const history = await request(app)
          .get(`/api/v1/servers/${serverId}/metrics?hours=${hours}`)
          .set("Cookie", cookie);
        expect(history.status).toBe(200);
        expect(history.body.items[0]).toMatchObject({ cpu: 1, memory: 15 });
      }
      const reboot = {
        ...sample,
        sampledAt: sample.sampledAt + 1000,
        bootTime: sample.bootTime + 3600_000,
      };
      expect((await beat(reboot)).status).toBe(200);
      expect((await beat(reboot)).status).toBe(200);
      const preview = await request(app)
        .get(`/api/v1/servers/${serverId}/maintenance-preview`)
        .set("Cookie", cookie);
      expect(preview.status).toBe(200);
      expect(
        preview.body.hostEvents.map((event: { type: string }) => event.type),
      ).toEqual(["worker.host-reboot"]);
    });
    it("persists one reservation under concurrent scheduler ticks and delivers an authenticated command", async () => {
      const image = "ghcr.io/example/runner@sha256:" + "a".repeat(64),
        profile = randomUUID();
      const cap = {
        architecture: "amd64",
        cpu: 6,
        memoryMb: 16384,
        availableMemoryMb: 14000,
        diskGb: 100,
        cpuPercent: 1,
        memoryPercent: 15,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified: true,
        images: [{ image, verified: true }],
      };
      await db.pool.query(
        "UPDATE servers SET state='active',heartbeat_at=now(),capabilities=$2 WHERE id=$1",
        [serverId, JSON.stringify(cap)],
      );
      await db.pool.query(
        "UPDATE system_settings SET value=$1 WHERE key='scheduler'",
        [
          JSON.stringify({
            paused: false,
            mode: "single",
            activeServerId: serverId,
            maximum: 3,
          }),
        ],
      );
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(1,'app',true,$1,'{}')`,
        [
          JSON.stringify({
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
            serverId: null,
            architectures: ["amd64", "arm64"],
            maximum: 1,
          }),
        ],
      );
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(10,1,1,'queued','main','push',1,'{}')",
      );
      await db.pool.query(
        'INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES(20,1,10,1,\'queued\',\'["self-hosted","linux","personal-ci","node"]\',\'{}\')',
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1.5,4096,8,60,true)",
        [profile, image],
      );
      let calls = 0;
      const fake = {
        c: { instance: { name: "personal-ci" } },
        jit: async () => {
          calls++;
          return { runner: { id: 50 }, encoded_jit_config: "abcdefghijklmno" };
        },
        runners: async () => [],
        remove: async () => {},
      } as unknown as GitHub;
      const a = new Scheduler(db, fake, cipher(key)),
        b = new Scheduler(db, fake, cipher(key));
      const updatePolicy = (policy: object) =>
        request(app)
          .put(`/api/v1/servers/${serverId}/resource-policy`)
          .set("Cookie", cookie)
          .set("Origin", env.WEB_ORIGINS)
          .set("X-CSRF-Token", csrf)
          .send(policy);
      expect((await updatePolicy({ maxCiCpu: 1 })).status).toBe(200);
      await a.tick();
      expect(calls).toBe(0);
      expect(
        (
          await db.pool.query(
            "SELECT reason FROM job_scheduling_decisions WHERE job_id=20",
          )
        ).rows[0].reason,
      ).toMatch(/CI CPU limit/);
      expect((await updatePolicy({})).status).toBe(200);
      await Promise.all([a.tick(), b.tick()]);
      expect(calls).toBe(1);
      expect(
        (await db.pool.query("SELECT * FROM job_reservations")).rows,
      ).toHaveLength(1);
      const commands = await request(app)
        .get("/api/v1/agent/commands")
        .set("Authorization", "Bearer " + credential);
      expect(commands.status).toBe(200);
      expect(commands.body[0].serverId).toBe(serverId);
      expect(commands.body[0].payload.type).toBe("PROVISION_RUNNER");
      expect(
        (await db.pool.query("SELECT payload FROM agent_commands")).rows[0]
          .payload,
      ).not.toContain("abcdefghijklmno");
      // A backend restart cannot schedule a second runner for this reserved job.
      await new Scheduler(db, fake, cipher(key)).tick();
      expect(calls).toBe(1);
    });
    it("previews private policy templates and preserves approval semantics", async () => {
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(55,'template-repo',true,$1,$2)",
        [
          {
            trusted: false,
            enabled: false,
            branches: ["main"],
            events: ["push"],
          },
          { private: true, installed: true, default_branch: "main" },
        ],
      );
      const apply = (path: string, data: object) =>
        request(app)
          .post(`/api/v1/repositories/55/policy-template${path}`)
          .set("Cookie", cookie)
          .set("Origin", env.WEB_ORIGINS)
          .set("X-CSRF-Token", csrf)
          .send(data);
      const preview = await apply("/preview", { template: "light" });
      expect(preview.status).toBe(200);
      expect(preview.body.after).toMatchObject({
        trusted: false,
        enabled: false,
        profile: "light",
        runnerRouting: "self-hosted",
        priority: "low",
      });
      expect(
        (await apply("", { template: "light", fingerprint: "a".repeat(64) }))
          .status,
      ).toBe(409);
      expect(
        (
          await apply("", {
            template: "light",
            fingerprint: preview.body.fingerprint,
          })
        ).status,
      ).toBe(200);
      const {
        rows: [{ policy }],
      } = await db.pool.query("SELECT policy FROM repositories WHERE id=55");
      expect(policy).toMatchObject({
        profile: "light",
        trusted: false,
        enabled: false,
        runnerRouting: "self-hosted",
      });
      await db.pool.query(
        "DELETE FROM repository_trust_history WHERE repo_id=55",
      );
      await db.pool.query("DELETE FROM repositories WHERE id=55");
    });
    it("records workflow and default-branch drift once after a known revision changes", async () => {
      const report = (day: number, defaultBranch: string, digit: string) => ({
        checkedAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
        defaultBranch,
        workflows: [
          {
            id: 42,
            sourceSha: digit.repeat(40),
            inspection: {
              signatures: {
                triggers: digit.repeat(64),
                permissions: "stable",
                labels: "stable",
                dependencies: "stable",
              },
            },
          },
        ],
      });
      await saveRoutingReport(db, 1, report(1, "main", "a"));
      await saveRoutingReport(db, 1, report(2, "trunk", "b"));
      await saveRoutingReport(db, 1, report(1, "main", "a"));
      await saveRoutingReport(db, 1, report(3, "trunk", "b"));
      const events = await db.pool.query(
        "SELECT detail FROM operational_events WHERE type='repository.workflow-drift'",
      );
      expect(events.rows).toEqual([
        {
          detail: {
            target: "1",
            defaultBranch: true,
            branchChange: { before: "main", after: "trunk" },
            workflowIds: [42],
            revisions: [
              { workflowId: 42, before: "a".repeat(40), after: "b".repeat(40) },
            ],
            categories: [{ workflowId: 42, changed: ["triggers"] }],
          },
        },
      ]);
    });
    it("does not terminate an unrelated actual job when the intended job completes", async () => {
      const fake = {
          runners: async () => [],
          remove: async () => {},
        } as unknown as GitHub,
        scheduler = new Scheduler(db, fake, cipher(key));
      await db.pool.query("UPDATE runner_instances SET state='online'");
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=20");
      await scheduler.reconcile();
      expect(
        (
          await db.pool.query(
            "SELECT * FROM agent_commands WHERE type='TERMINATE_MANAGED_RUNNER'",
          )
        ).rowCount,
      ).toBe(0);
      await db.pool.query(
        "INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,runner_id,metadata) VALUES(21,1,10,1,'in_progress','[]',50,'{}')",
      );
      await scheduler.reconcile();
      const r = (
        await db.pool.query("SELECT actual_job_id,state FROM runner_instances")
      ).rows[0];
      expect(String(r.actual_job_id)).toBe("21");
      expect(r.state).toBe("busy");
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=21");
      await scheduler.reconcile();
      expect(
        (
          await db.pool.query(
            "SELECT * FROM agent_commands WHERE type='TERMINATE_MANAGED_RUNNER'",
          )
        ).rowCount,
      ).toBe(1);
    });
    it("blocks cutover while reservations exist and completes only after confirmed cleanup", async () => {
      const target = randomUUID(),
        source = (
          await db.pool.query("SELECT * FROM servers WHERE id=$1", [serverId])
        ).rows[0];
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,credential_expires_at,heartbeat_at,configuration,capabilities) VALUES($1,'target','dedicated','standby',now()+interval '1 day',now(),$2,$3)",
        [
          target,
          JSON.stringify(source.configuration),
          JSON.stringify(source.capabilities),
        ],
      );
      const fake = {
          runners: async () => [],
          remove: async () => {},
        } as unknown as GitHub,
        scheduler = new Scheduler(db, fake, cipher(key));
      const op = await scheduler.requestSwitch(target);
      await scheduler.switches();
      // The runner is already terminating, so the switch waits for confirmed cleanup.
      expect(
        (
          await db.pool.query(
            "SELECT state FROM server_switch_operations WHERE id=$1",
            [op.id],
          )
        ).rows[0].state,
      ).toBe("waiting_for_cleanup");
      await db.pool.query(
        "UPDATE runner_instances SET state='cleanup_pending'",
      );
      await scheduler.reconcile();
      await scheduler.switches();
      expect(
        (
          await db.pool.query(
            "SELECT state FROM server_switch_operations WHERE id=$1",
            [op.id],
          )
        ).rows[0].state,
      ).toBe("completed");
      expect(
        (await db.pool.query("SELECT * FROM job_reservations")).rowCount,
      ).toBe(0);
    });
    it("stages only an authorized, compatible, newer signed catalog release", async () => {
      const directory = await mkdtemp(join(tmpdir(), "worker-catalog-"));
      const keyPath = join(directory, "public.pem");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const trustedPem = publicKey.export({ type: "spki", format: "pem" });
      const catalogApp = createApp(db, {
        ...env,
        WORKER_RELEASE_PUBLIC_KEY_FILE: keyPath,
      });
      const worker = randomUUID();
      const makeRelease = (
        architecture: "arm64" | "amd64",
        sequence: number,
      ) => {
        const document = releaseDocument.parse({
          id: randomUUID(),
          architecture,
          version: "0.2.0",
          sequence,
          sha256: "a".repeat(64),
          artifactUrl:
            "https://github.com/example/ci/releases/download/v2/worker.tar.gz",
          artifactBytes: 100,
          build: {
            architecture,
            commit: "b".repeat(40),
            nodeAbi: 137,
            nodeMajor: 24,
            glibc: "2.39",
          },
        });
        return {
          document,
          signature: sign(
            null,
            Buffer.from(JSON.stringify(document)),
            privateKey,
          ).toString("base64"),
        };
      };
      const [compatible, older, wrongArchitecture, revoked] = [
        makeRelease("amd64", 9),
        makeRelease("amd64", 8),
        makeRelease("arm64", 10),
        makeRelease("amd64", 11),
      ] as const;
      const releaseKeys = [compatible, older, wrongArchitecture, revoked].map(
        ({ document }) => "worker-release-catalog:" + document.id,
      );
      const revokedKey = "worker-release-revoked:" + revoked.document.id;
      const path = "/api/v1/servers/" + worker;
      const stage = (releaseId: string) =>
        request(catalogApp)
          .post(path + "/upgrade")
          .set("Cookie", cookie)
          .set("Origin", env.WEB_ORIGINS)
          .set("X-CSRF-Token", csrf)
          .send({ releaseId });
      try {
        await writeFile(keyPath, trustedPem);
        await db.pool.query(
          `INSERT INTO servers(id,name,mode,state,configuration,capabilities,agent_state)
          VALUES($1,'catalog fixture','dedicated','active','{}',$2,$3)`,
          [
            worker,
            { architecture: "amd64" },
            {
              upgradeReady: true,
              scheduling: "paused",
              installedRelease: { sequence: 8 },
            },
          ],
        );
        for (const release of [compatible, older, wrongArchitecture, revoked])
          await db.pool.query(
            "INSERT INTO scheduler_state(key,value) VALUES($1,$2)",
            ["worker-release-catalog:" + release.document.id, release],
          );
        await db.pool.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'true')",
          [revokedKey],
        );
        expect(
          (await request(catalogApp).get(path + "/upgrade-releases")).status,
        ).toBe(401);
        const listed = await request(catalogApp)
          .get(path + "/upgrade-releases")
          .set("Cookie", cookie);
        expect(listed.status).toBe(200);
        expect(listed.body).toEqual({
          enabled: true,
          items: [
            {
              id: compatible.document.id,
              architecture: "amd64",
              sequence: 9,
              version: "0.2.0",
              commit: "b".repeat(40),
            },
          ],
        });
        expect((await stage(compatible.document.id)).text).toContain(
          "before upgrading",
        );
        await db.pool.query("UPDATE servers SET state='paused' WHERE id=$1", [
          worker,
        ]);
        expect((await stage(older.document.id)).text).toContain("newer");
        expect((await stage(wrongArchitecture.document.id)).text).toContain(
          "architecture",
        );
        expect((await stage(revoked.document.id)).text).toContain("revoked");
        await writeFile(
          keyPath,
          generateKeyPairSync("ed25519").publicKey.export({
            type: "spki",
            format: "pem",
          }),
        );
        expect((await stage(compatible.document.id)).text).toContain(
          "current release key",
        );
        await writeFile(keyPath, trustedPem);
        const accepted = await stage(compatible.document.id);
        expect(accepted.status).toBe(202);
        expect((await stage(compatible.document.id)).status).toBe(409);
        const { rows } = await db.pool.query(
          "SELECT id,payload FROM agent_commands WHERE server_id=$1 AND type='PREPARE_UPGRADE'",
          [worker],
        );
        expect(rows).toHaveLength(1);
        expect(rows[0].id).toBe(accepted.body.commandId);
        expect(cipher(key).open(rows[0].payload)).toEqual({
          type: "PREPARE_UPGRADE",
          release: compatible,
        });
      } finally {
        await db.pool.query("DELETE FROM agent_commands WHERE server_id=$1", [
          worker,
        ]);
        await db.pool.query("DELETE FROM servers WHERE id=$1", [worker]);
        await db.pool.query("DELETE FROM scheduler_state WHERE key=ANY($1)", [
          [...releaseKeys, revokedKey],
        ]);
        await rm(directory, { recursive: true, force: true });
      }
    });
    it("serves private artifacts only for the drained worker's live command", async () => {
      const directory = await mkdtemp(join(tmpdir(), "worker-artifact-"));
      const files = createApp(db, {
        ...env,
        WORKER_ARTIFACT_DIRECTORY: directory,
      });
      const body = Buffer.from("private worker artifact");
      const sha256 = createHash("sha256").update(body).digest("hex");
      const id = randomUUID();
      const release = {
        document: {
          id,
          architecture: "amd64",
          sequence: 1,
          version: "0.1.0",
          sha256,
          artifactUrl:
            "https://github.com/example/ci/releases/download/v1/worker.tar.gz",
          artifactSource: "control-plane",
          artifactBytes: body.length,
          build: {
            commit: "a".repeat(40),
            architecture: "amd64",
            nodeAbi: 137,
            nodeMajor: 24,
            glibc: "2.39",
          },
        },
        signature: "a".repeat(86) + "==",
      };
      const command = randomUUID();
      const path = "/api/v1/agent/upgrades/" + command + "/" + id;
      try {
        await writeFile(join(directory, sha256 + ".tar.gz"), body);
        await db.pool.query(
          "UPDATE servers SET state='paused',agent_state=$2 WHERE id=$1",
          [serverId, { scheduling: "paused" }],
        );
        await db.pool.query(
          `INSERT INTO agent_commands(id,server_id,generation,type,payload,expires_at,state)
           SELECT $2,id,generation,'PREPARE_UPGRADE',$3,now()+interval '5 minutes','delivered' FROM servers WHERE id=$1`,
          [
            serverId,
            command,
            cipher(key).seal({ type: "PREPARE_UPGRADE", release }),
          ],
        );
        expect((await request(files).get(path + "/artifact")).status).toBe(401);
        const download = () =>
          request(files)
            .get(path + "/artifact")
            .set("Authorization", "Bearer " + credential);
        const authorized = await download();
        expect(authorized.status).toBe(200);
        expect(Number(authorized.headers["content-length"])).toBe(body.length);
        await db.pool.query("UPDATE servers SET state='active' WHERE id=$1", [
          serverId,
        ]);
        expect((await download()).status).toBe(403);
        await db.pool.query("UPDATE servers SET state='paused' WHERE id=$1", [
          serverId,
        ]);
        await db.pool.query(
          "UPDATE agent_commands SET expires_at=now()-interval '1 second' WHERE id=$1",
          [command],
        );
        expect((await download()).status).toBe(403);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    it("honors the rollout window and concurrency, then authorizes an operator rollback", async () => {
      const worker = randomUUID();
      const rolloutCredential = randomUUID() + randomUUID();
      const since = new Date().toISOString();
      const others = [randomUUID(), randomUUID(), randomUUID()];
      const directory = await mkdtemp(join(tmpdir(), "worker-key-"));
      const keyPath = join(directory, "release.pub");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      await writeFile(
        keyPath,
        publicKey.export({ type: "spki", format: "pem" }),
      );
      const document = releaseDocument.parse({
        id: randomUUID(),
        architecture: "amd64",
        version: "0.1.0",
        sequence: 2,
        sha256: "b".repeat(64),
        artifactUrl:
          "https://github.com/example/ci/releases/download/v1/worker.tar.gz",
        artifactBytes: 10,
        build: {
          commit: "a".repeat(40),
          architecture: "amd64",
          nodeMajor: 24,
          nodeAbi: 137,
          glibc: "2.39",
        },
      });
      const signed = {
        document,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(document)),
          privateKey,
        ).toString("base64"),
      };
      try {
        const capabilities = {
          architecture: "amd64",
          cpu: 6,
          memoryMb: 16384,
          availableMemoryMb: 14000,
          diskGb: 100,
          cpuPercent: 1,
          memoryPercent: 15,
          pressure: false,
          linux: true,
          cgroupV2: true,
          verified: true,
          images: [],
        };
        const report = {
          upgradeReady: true,
          rollbackReady: true,
          scheduling: "enabled",
        };
        for (const id of [worker, ...others])
          await db.pool.query(
            `INSERT INTO servers(id,name,mode,state,credential_expires_at,heartbeat_at,capabilities,agent_state,configuration)
           VALUES($1,'upgrade canary','dedicated','standby',now()+interval '1 day',now(),$2,$3,'{}')`,
            [id, capabilities, report],
          );
        await db.pool.query(
          "UPDATE servers SET credential_hash=$2 WHERE id=$1",
          [worker, hash(rolloutCredential)],
        );
        const workerReport = async (
          scheduling: string,
          installedRelease?: object,
          commands: string[] = [],
        ) => {
          const events = commands.map((commandId) => ({
            id: randomUUID(),
            type: "command.completed",
            commandId,
            detail: "private fixture diagnostic",
          }));
          const response = await request(app)
            .post("/api/v1/agent/heartbeat")
            .set("Authorization", "Bearer " + rolloutCredential)
            .send({
              version: 1,
              capabilities,
              runners: [],
              events,
              agent: { ...report, scheduling, installedRelease },
            });
          expect(response.status).toBe(200);
          expect(response.body.acknowledged).toEqual(
            events.map((event) => event.id),
          );
        };
        const latestResume = async () =>
          (
            await db.pool.query(
              "SELECT id FROM agent_commands WHERE server_id=$1 AND type='RESUME' ORDER BY sequence DESC LIMIT 1",
              [worker],
            )
          ).rows[0].id as string;
        await db.pool.query(
          "UPDATE system_settings SET value=jsonb_set(value,'{paused}','false') WHERE key='scheduler'",
        );
        // Previous scheduling cases may retain switch history, so end any pending test switch before this scenario.
        await db.pool.query(
          "UPDATE server_switch_operations SET state='cancelled' WHERE state IN ('requested','validating','draining','waiting_for_cleanup','blocked','activating')",
        );
        const tick = (hour = "00:30") =>
          advanceWorkerRollout(
            db,
            cipher(key),
            60,
            new Date(`2026-01-01T${hour}:00Z`),
          );
        await approveWorkerRollout(
          db,
          keyPath,
          {
            workers: [worker, ...others],
            manifests: [signed],
            concurrency: 2,
            window: { start: "23:00", end: "01:00" },
          },
          "test",
        );
        await tick();
        expect((await workerRolloutStatus(db))?.current).toBeUndefined();
        await setWorkerRollout(db, { status: "running" }, "test");
        await tick("01:00");
        expect((await workerRolloutStatus(db))?.current).toBeUndefined();
        await tick();
        expect((await workerRolloutStatus(db))?.current?.id).toBe(worker);
        await tick();
        expect(
          (await workerRolloutStatus(db))?.current?.command,
        ).toBeUndefined();
        const heartbeat = async (installedRelease?: object) =>
          db.pool.query(
            "UPDATE servers SET heartbeat_at=now(),agent_state=$2 WHERE id=$1",
            [worker, { ...report, scheduling: "draining", installedRelease }],
          );
        await heartbeat();
        await tick();
        expect((await workerRolloutStatus(db))?.current?.command).toBeTruthy();
        const installed = {
          id: document.id,
          version: document.version,
          commit: document.build!.commit,
          sequence: 2,
        };
        const upgradeCommand = (await workerRolloutStatus(db))!.current!
          .command!;
        await workerReport("draining", { ...installed, pending: true }, [
          upgradeCommand,
        ]);
        await tick();
        expect((await workerRolloutStatus(db))?.finished).toEqual([]);
        await heartbeat(installed);
        await tick();
        expect((await workerRolloutStatus(db))?.finished).toEqual([worker]);
        await workerReport("enabled", installed, [await latestResume()]);
        const progress = await workerRolloutStatus(db);
        expect([
          progress?.current?.id,
          ...progress!.parallel.map((entry) => entry.id),
        ]).toEqual(others.slice(0, 2));
        await setWorkerRollout(db, { status: "cancelled" }, "test");
        await tick();
        expect((await workerRolloutStatus(db))?.current).toBeUndefined();
        expect((await workerRolloutStatus(db))?.parallel).toEqual([]);
        expect(
          (
            await db.pool.query("SELECT state FROM servers WHERE id=$1", [
              worker,
            ])
          ).rows[0].state,
        ).toBe("standby");
        await setWorkerRollout(db, { status: "revoked" }, "test");
        expect((await workerRolloutStatus(db))?.status).toBe("revoked");
        const older = releaseDocument.parse({
          ...document,
          id: randomUUID(),
          sequence: 1,
          build: { ...document.build!, commit: "c".repeat(40) },
        });
        const manifest = {
          document: older,
          signature: sign(
            null,
            Buffer.from(JSON.stringify(older)),
            privateKey,
          ).toString("base64"),
        };
        const pair = reviewedStagingReleasePair(document, older)!;
        const inspect = () =>
          inspectStagingRollout(
            db,
            { worker, since, offlineSeconds: 60 },
            pair,
          );
        expect(await inspect()).toMatchObject({
          status: "pending",
          reason: expect.stringContaining("rollback"),
        });
        await db.pool.query(
          "UPDATE servers SET agent_state=$2,credential_hash=$3 WHERE id=$1",
          [
            worker,
            { ...report, installedRelease: installed },
            hash(rolloutCredential),
          ],
        );
        await db.pool.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,$2)",
          ["worker-release-catalog:" + older.id, manifest],
        );
        expect(await workerReleaseCatalog(db)).toMatchObject([
          { id: older.id, sequence: 1 },
        ]);
        await requestWorkerRollback(
          db,
          keyPath,
          { worker, releaseId: older.id },
          "test",
        );
        await tick();
        await heartbeat(installed);
        await tick();
        const rollback = await workerRolloutStatus(db);
        expect(rollback?.approvalSequence).toBe(2);
        const commandId = rollback?.current?.command;
        expect(commandId).toBeTruthy();
        await db.pool.query(
          "UPDATE agent_commands SET state='delivered' WHERE id=$1",
          [commandId],
        );
        const authorize = (action: string) =>
          request(app)
            .get(`/api/v1/agent/upgrades/${commandId}/${older.id}/${action}`)
            .set("Authorization", "Bearer " + rolloutCredential);
        expect((await authorize("authorize")).status).toBe(403);
        expect((await authorize("authorize-rollback")).status).toBe(204);
        await heartbeat({ ...installed, id: randomUUID() });
        expect((await authorize("authorize-rollback")).status).toBe(403);
        await heartbeat(installed);
        await db.pool.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,'true')",
          ["worker-release-revoked:" + older.id],
        );
        expect((await authorize("authorize-rollback")).status).toBe(403);
        await db.pool.query("DELETE FROM scheduler_state WHERE key=$1", [
          "worker-release-revoked:" + older.id,
        ]);
        const restored = {
          ...installed,
          id: older.id,
          commit: older.build!.commit,
        };
        await workerReport("draining", { ...restored, pending: true }, [
          commandId!,
        ]);
        await tick();
        expect((await workerRolloutStatus(db))?.finished).toEqual([]);
        await heartbeat(restored);
        await tick();
        expect((await workerRolloutStatus(db))?.status).toBe("completed");
        expect((await workerRolloutStatus(db))?.approvalSequence).toBe(2);
        expect(await inspect()).toMatchObject({
          status: "pending",
          reason: expect.stringContaining("acknowledgements"),
        });
        const resume = await latestResume();
        await workerReport("enabled", restored, [resume]);
        const evidence = await inspect();
        expect(evidence).toMatchObject({
          status: "passed",
          worker,
          sequenceFloor: 2,
          upgrade: { release: document.id, command: upgradeCommand },
          rollback: {
            release: older.id,
            command: commandId,
            resumeCommand: resume,
            rollbackFrom: document.id,
          },
        });
        expect(JSON.stringify(evidence)).not.toMatch(
          /private fixture diagnostic|artifactUrl|signature/,
        );
        await workerReport("enabled", { ...restored, sequence: 1 });
        expect(await inspect()).toMatchObject({
          status: "failed",
          reason: expect.stringContaining("sequence floor"),
        });
        await workerReport("enabled", restored);
        await db.pool.query(
          "UPDATE agent_commands SET generation=generation+1 WHERE id=$1",
          [resume],
        );
        expect(await inspect()).toMatchObject({
          status: "failed",
          reason: expect.stringContaining("generation"),
        });
        await db.pool.query(
          "UPDATE agent_commands SET generation=generation-1 WHERE id=$1",
          [resume],
        );
        await db.pool.query(
          "UPDATE servers SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1",
          [worker],
        );
        expect(await inspect()).toMatchObject({
          status: "pending",
          reason: expect.stringContaining("fresh healthy heartbeat"),
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    it("records network recovery independently of periodic worker metrics", async () => {
      const worker = randomUUID();
      const secret = randomUUID() + randomUUID();
      const started = Math.floor(Date.now() / 1000) - 20;
      const since = new Date((started - 5) * 1000).toISOString();
      const invalidatedAt = new Date(started * 1000).toISOString();
      const capabilities = {
        architecture: "amd64",
        cpu: 6,
        memoryMb: 16384,
        availableMemoryMb: 14000,
        diskGb: 100,
        cpuPercent: 1,
        memoryPercent: 15,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified: true,
        images: [],
      };
      await db.pool.query(
        `INSERT INTO servers(id,name,mode,configuration,credential_hash,credential_expires_at)
         VALUES($1,'network evidence worker','dedicated','{}',$2,now()+interval '1 hour')`,
        [worker, hash(secret)],
      );
      const heartbeat = async (change: object, scheduling = "enabled") => {
        const response = await request(app)
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", "Bearer " + secret)
          .send({
            version: 1,
            capabilities: { ...capabilities, ...change },
            events: [],
            runners: [],
            agent: { scheduling },
          });
        expect(response.status).toBe(200);
      };
      const inspect = (input: "routes" | "dns" = "routes") =>
        inspectNetworkRecovery(db, {
          worker,
          since,
          input,
          offlineSeconds: 45,
        });
      await heartbeat({});
      expect(await inspect()).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("controlled network change"),
      });
      const runtimeVerificationFailure = {
        invalidatedAt,
        changedInputs: ["routes"],
        unreadableInputs: [],
      };
      const blocked = { verified: false, runtimeVerificationFailure };
      await heartbeat(blocked);
      await heartbeat(blocked);
      expect(await inspect()).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("fresh runtime verification"),
      });
      expect(await inspect("dns")).toMatchObject({ status: "failed" });

      const recovery = {
        phase: "recovered",
        code: "VERIFIED",
        attempt: 2,
        lastAttemptAt: started + 1,
        nextAttemptAt: null,
        lastVerifiedAt: started - 1,
        lastCheckedAt: started - 1,
      };
      const runtimeStatus = {
        brokerResponsive: true,
        verifiedAt: started + 2,
        checkedAt: started + 3,
        recovery,
      };
      await heartbeat({
        runtimeVerificationFailure,
        runtimeStatus: { ...runtimeStatus, verifiedAt: started - 1 },
      });
      expect(await inspect()).toMatchObject({ status: "pending" });
      await heartbeat({ runtimeVerificationFailure, runtimeStatus }, "paused");
      expect(await inspect()).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("local scheduling enabled"),
      });
      await heartbeat({ runtimeVerificationFailure, runtimeStatus });
      await heartbeat({
        runtimeVerificationFailure,
        runtimeStatus: { ...runtimeStatus, checkedAt: started + 4 },
      });
      expect(await inspect()).toMatchObject({
        status: "passed",
        worker,
        generation: 1,
        invalidatedAt,
        verifiedAt: started + 2,
        attempt: 2,
        changedInputs: ["routes"],
      });
      const {
        rows: [{ count }],
      } = await db.pool.query(
        "SELECT count(*)::int AS count FROM server_metrics WHERE server_id=$1",
        [worker],
      );
      expect(count).toBe(1);
      await db.pool.query("UPDATE servers SET generation=2 WHERE id=$1", [
        worker,
      ]);
      expect(await inspect()).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("generation changed"),
      });
    });
    it("serializes token renewal and accepts a single healthy staging enrollment", async () => {
      const since = new Date(Date.now() - 1000).toISOString();
      const adminPost = (path: string) =>
        request(app)
          .post("/api/v1/" + path)
          .set("Cookie", cookie)
          .set("Origin", env.WEB_ORIGINS)
          .set("X-CSRF-Token", csrf);
      const created = await adminPost("servers").send({
        name: "Disposable enrollment worker",
        mode: "dedicated",
      });
      expect(created.status).toBe(201);
      const worker = created.body.id;
      const enroll = (secret: string) =>
        request(app).post("/api/v1/agent/enroll").send({ token: secret });
      const inspect = (architecture: "amd64" | "arm64" = "amd64") =>
        inspectStagingEnrollment(db, {
          worker,
          since,
          architecture,
          offlineSeconds: 45,
        });
      expect(await inspect()).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("successful worker enrollment"),
      });

      const leftover = randomUUID() + randomUUID();
      const saveLeftover = () =>
        db.pool.query(
          "INSERT INTO server_enrollment_tokens(token_hash,server_id,expires_at) VALUES($1,$2,now()+interval '10 minutes')",
          [hash(leftover), worker],
        );
      await saveLeftover();
      const [initial, renewed] = await Promise.all([
        enroll(created.body.enrollmentToken),
        adminPost("servers/" + worker + "/enrollment").send({}),
      ]);
      let accepted = initial;
      let used = created.body.enrollmentToken;
      if (renewed.status === 200) {
        expect(initial.status).toBe(401);
        used = renewed.body.enrollmentToken;
        await saveLeftover();
        accepted = await enroll(used);
      } else {
        expect(renewed.status).toBe(409);
      }
      expect((await enroll(leftover)).status).toBe(401);
      const unused = await db.pool.query(
        "SELECT 1 FROM server_enrollment_tokens WHERE token_hash=$1 AND used_at IS NULL",
        [hash(leftover)],
      );
      expect(unused.rowCount).toBe(0);
      expect(accepted.status).toBe(200);
      expect((await enroll(used)).status).toBe(401);
      expect(await inspect()).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("fresh idle Linux heartbeat"),
      });
      const caps = {
        architecture: "amd64",
        cpu: 6,
        memoryMb: 16384,
        availableMemoryMb: 14000,
        diskGb: 100,
        cpuPercent: 1,
        memoryPercent: 15,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified: true,
        images: [
          {
            image: "ghcr.io/example/runner@sha256:" + "a".repeat(64),
            verified: true,
          },
        ],
      };
      const heartbeat = await request(app)
        .post("/api/v1/agent/heartbeat")
        .set("Authorization", "Bearer " + accepted.body.credential)
        .send({
          version: 1,
          capabilities: caps,
          runners: [],
          events: [],
          agent: { scheduling: "enabled" },
        });
      expect(heartbeat.status).toBe(200);
      const evidence = await inspect();
      expect(evidence).toMatchObject({
        status: "passed",
        worker,
        generation: accepted.body.generation,
        verifiedImages: 1,
      });
      expect(JSON.stringify(evidence)).not.toContain(accepted.body.credential);
      expect(JSON.stringify(evidence)).not.toContain(used);
      expect(await inspect("arm64")).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("different architecture"),
      });

      await db.pool.query(
        "UPDATE servers SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1",
        [worker],
      );
      expect(await inspect()).toMatchObject({ status: "pending" });
      await db.pool.query(
        "UPDATE servers SET generation=generation+1 WHERE id=$1",
        [worker],
      );
      expect(await inspect()).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("generation"),
      });
    });
    it("retains an overlap window when rotating credentials and revokes access immediately", async () => {
      const rotated = await request(app)
        .post("/api/v1/agent/rotate")
        .set("Authorization", "Bearer " + credential)
        .send({});
      expect(rotated.status).toBe(200);
      expect(
        (
          await request(app)
            .get("/api/v1/agent/commands")
            .set("Authorization", "Bearer " + credential)
        ).status,
      ).toBe(200);
      await db.pool.query("UPDATE servers SET state='revoked' WHERE id=$1", [
        serverId,
      ]);
      expect(
        (
          await request(app)
            .get("/api/v1/agent/commands")
            .set("Authorization", "Bearer " + rotated.body.credential)
        ).status,
      ).toBe(401);
    });
  },
);
