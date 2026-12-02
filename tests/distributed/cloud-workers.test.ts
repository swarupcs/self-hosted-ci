import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { csrfToken } from "../../apps/api/src/auth.js";
import { scaleRunnerPool } from "../../apps/api/src/autoscaling.js";
import { reconcileManagedEnrollment } from "../../apps/api/src/cloud-enrollment.js";
import {
  enrollmentSshArgs,
  sshApproval,
  sshReview,
  type SshApproval,
  type SshTarget,
} from "../../apps/api/src/enrollment-ssh.js";
import { reconcileCloudWorkers } from "../../apps/api/src/cloud-workers.js";
import { envSchema } from "../../apps/api/src/config.js";
import { hash } from "../../apps/api/src/crypto.js";
import { inspectStagingCloudLifecycle } from "../../apps/api/src/staging-cloud-lifecycle.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "reconciles reviewed manual and queue-driven Linode lifecycle operations",
  async () => {
    const namespace = "cloud_workers_" + randomUUID().replaceAll("-", "");
    const base = database(url!);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const origin = "http://localhost:3000";
    const key = "ab".repeat(32);
    const plan = {
      account: randomUUID(),
      region: "us-east",
      type: "g6-nanode-1",
      image: "private/123",
      firewall: 42,
      sshPublicKey: "ssh-ed25519 " + "A".repeat(68),
      maximumWorkers: 1,
      maximumHourlyMicros: 20_000,
    };
    const env = envSchema.parse({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: key,
      WEB_ORIGINS: origin,
      CI_LINODE_PROVISION: JSON.stringify(plan),
      CI_LINODE_PROVISION_TOKEN: "test-provider-token",
    });
    const server = randomUUID(),
      spare = randomUUID();
    const login = randomUUID(),
      csrf = csrfToken(login, key);
    const enrollment = "synthetic-token-enrollment-".repeat(2);
    const path = "/api/v1/servers/" + server + "/cloud-worker";
    const writes: string[] = [];
    let exists = false,
      firewallAttached = false,
      owned = true,
      expensive = true,
      undersized = false;
    let loseDeletionReply = true;
    let deletionEvent: object | undefined;
    let duringProviderChecks: (() => Promise<unknown>) | undefined;
    let remote: { label: string; tags: string[]; status: string } | undefined;
    const rule = {
      id: plan.firewall,
      status: "enabled",
      rules: { inbound_policy: "DROP" },
    };
    const transport: typeof fetch = async (url, options) => {
      const endpoint = new URL(String(url));
      expect(endpoint.origin).toBe("https://api.linode.com");
      expect(options?.redirect).toBe("error");
      const headers = new Headers(options?.headers);
      expect(headers.get("authorization")).toBe("Bearer test-provider-token");
      const method = options?.method;
      const target = endpoint.pathname.replace(/^\/v4/, "");
      if (method !== "GET") writes.push(method + " " + target);
      switch (target) {
        case "/account":
          await duringProviderChecks?.();
          return Response.json({ euuid: plan.account.toUpperCase() });
        case "/account/settings":
          return Response.json({ backups_enabled: false });
        case "/linode/types/" + plan.type:
          return Response.json({
            id: plan.type,
            vcpus: 2,
            memory: undersized ? 1024 : 8192,
            disk: 65536,
            price: { hourly: 0.005 },
            region_prices: [
              { id: plan.region, hourly: expensive ? 0.04 : 0.018 },
            ],
          });
        case "/networking/firewalls/" + plan.firewall:
          return Response.json(rule);
        case "/linode/instances": {
          if (method === "POST") {
            const input = JSON.parse(String(options?.body));
            expect(input).toMatchObject({
              image: plan.image,
              region: plan.region,
              type: plan.type,
              authorized_keys: [plan.sshPublicKey],
              booted: false,
              backups_enabled: false,
              firewall_id: plan.firewall,
              interface_generation: "legacy_config",
              disk_encryption: "enabled",
            });
            expect(input).not.toHaveProperty("metadata");
            expect(JSON.stringify(input)).not.toContain(enrollment);
            remote = {
              label: input.label,
              tags: input.tags,
              status: "offline",
            };
            exists = true;
            throw new Error(
              "The simulated provider lost the response after creation",
            );
          }
          expect(JSON.parse(headers.get("x-filter")!)).toEqual({
            label: remote?.label,
          });
          return Response.json({
            results: exists ? 1 : 0,
            data: exists ? [providerInstance()] : [],
          });
        }
        case "/account/events": {
          expect(JSON.parse(headers.get("x-filter")!)).toEqual({
            action: "linode_delete",
            "+order_by": "created",
            "+order": "desc",
          });
          if (!deletionEvent) return new Response(null, { status: 403 });
          const page = Number(endpoint.searchParams.get("page"));
          expect(endpoint.searchParams.get("page_size")).toBe("100");
          const event = {
            id: 901,
            action: "linode_delete",
            status: "finished",
            created: new Date().toISOString().slice(0, 19),
            entity: { id: 123, type: "linode", label: remote!.label },
            ...deletionEvent,
          };
          return Response.json({
            page,
            pages: 2,
            data: page === 1 ? [] : [event],
          });
        }
        case "/linode/instances/123":
          if (method === "DELETE") {
            expect(remote?.status).toBe("offline");
            const persisted = await db.pool.query(
              "SELECT value->>'deletionIntentAt' AS intent FROM scheduler_state WHERE value->>'instanceId'='123' AND value->>'state'='retiring'",
            );
            expect(persisted.rows[0].intent).toMatch(/Z$/);
            exists = false;
            if (loseDeletionReply) {
              loseDeletionReply = false;
              throw new Error(
                "Linode completed the DELETE and lost the response",
              );
            }
            return Response.json({});
          }
          return exists
            ? Response.json(providerInstance())
            : new Response(null, { status: 404 });
        case "/linode/instances/123/firewalls":
          return Response.json(
            firewallAttached
              ? { results: 1, data: [rule] }
              : { results: 0, data: [] },
          );
        case "/linode/instances/123/boot":
          remote!.status = "running";
          return Response.json({});
        case "/linode/instances/123/shutdown":
          remote!.status = "offline";
          return Response.json({});
        default:
          throw new Error("Unexpected provider call: " + target);
      }
    };
    let ipv4 = ["9.9.9.70"];
    const providerInstance = () => ({
      ...remote,
      id: 123,
      tags: owned ? remote?.tags : ["unrelated"],
      image: plan.image,
      region: plan.region,
      type: plan.type,
      disk_encryption: "enabled",
      interface_generation: "legacy_config",
      ipv4,
    });
    try {
      await base.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,configuration) VALUES($1,'cloud fixture','dedicated','{}'),($2,'spare fixture','dedicated','{}')",
        [server, spare],
      );
      const user = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'cloud@example.test','fixture')",
        [user],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [user, hash(login), hash(csrf)],
      );
      await db.pool.query(
        "INSERT INTO server_enrollment_tokens(token_hash,server_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [hash(enrollment), server],
      );
      const { default: supertest } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const runner = supertest(createApp(db, env));
      const cookie = "ci_session=" + login;
      const view = () => runner.get(path).set("Cookie", cookie);
      const post = (target: string, body: object) =>
        runner
          .post(target)
          .set("Cookie", cookie)
          .set("Origin", origin)
          .set("X-CSRF-Token", csrf)
          .send(body);
      const enroll = () =>
        runner.post("/api/v1/agent/enroll").send({ token: enrollment });
      const tick = () => reconcileCloudWorkers(db, env, transport);
      await runner.get(path).expect(401);
      const { planHash } = (await view().expect(200)).body;
      const create = {
        action: "create",
        confirmation: "cloud fixture",
        planHash,
      };
      await runner
        .post(path)
        .set("Cookie", cookie)
        .set("Origin", origin)
        .send(create)
        .expect(403);
      await post(path, { ...create, planHash: "a".repeat(64) }).expect(409);
      await post(path, { ...create, confirmation: "wrong server" }).expect(409);
      await post(path, create).expect(202);
      await post(path, create).expect(409);
      await post("/api/v1/servers/" + spare + "/cloud-worker", {
        ...create,
        confirmation: "spare fixture",
      }).expect(409);
      await enroll().expect(401);
      await tick();
      expect((await view()).body.operation).toMatchObject({
        state: "requested",
        issue: expect.stringContaining("price"),
      });
      expensive = false;
      owned = false;
      await Promise.all([tick(), tick()]);
      expect(writes).toEqual(["POST /linode/instances"]);
      expect((await view()).body.operation.state).toBe("submitted");
      await post(path, {
        action: "cancel",
        confirmation: "cloud fixture",
      }).expect(409);
      await tick();
      expect((await view()).body.operation.state).toBe("submitted");
      owned = true;
      await tick();
      await tick();
      expect((await view()).body.operation).toMatchObject({
        state: "booting",
        issue: expect.stringContaining("firewall"),
      });
      expect(writes).toEqual(["POST /linode/instances"]);
      firewallAttached = true;
      await tick();
      await tick();
      expect((await view()).body.operation).toMatchObject({
        state: "ready",
        instanceId: 123,
      });
      await enroll().expect(200);
      const retire = { action: "retire", confirmation: "cloud fixture" };
      await post(path, retire).expect(409);
      await post("/api/v1/servers/" + server + "/action", {
        action: "decommission",
      }).expect(200);
      const fallback = (id: string | null) =>
        db.pool.query(
          "UPDATE system_settings SET value=value || jsonb_build_object('failover',jsonb_build_object('enabled',true,'fallbackServerId',$1::uuid)) WHERE key='scheduler'",
          [id],
        );
      await fallback(server);
      await post(path, retire).expect(409);
      await fallback(null);
      await post(path, retire).expect(202);
      owned = false;
      await tick();
      expect(writes).toEqual([
        "POST /linode/instances",
        "POST /linode/instances/123/boot",
      ]);
      owned = true;
      await tick();
      expect(writes.at(-1)).toBe("POST /linode/instances/123/shutdown");
      await tick();
      expect(writes.at(-1)).toBe("POST /linode/instances/123/shutdown");
      await tick();
      expect(writes.at(-1)).toBe("DELETE /linode/instances/123");
      expect((await view()).body.operation.state).toBe("retiring");
      const writesAfterDelete = writes.length;
      await tick();
      expect((await view()).body.operation).toMatchObject({
        state: "retiring",
        issue: expect.stringContaining("Events read access"),
      });
      for (const event of [
        { status: "started" },
        { created: "2020-01-01T00:00:00" },
        { entity: { id: 124, type: "linode", label: remote!.label } },
        { entity: { id: 123, type: "linode", label: "other-worker" } },
      ]) {
        deletionEvent = event;
        await tick();
        expect((await view()).body.operation.state).toBe("retiring");
      }
      deletionEvent = {};
      await tick();
      expect((await view()).body.operation.state).toBe("retired");
      expect(writes).toHaveLength(writesAfterDelete);
      const retirementAudit = await db.pool.query(
        "SELECT detail FROM audit_logs WHERE action='cloud.worker.retired' AND target=$1",
        [server],
      );
      expect(retirementAudit.rows).toEqual([
        {
          detail: {
            request: (await view()).body.operation.label.slice(
              "ci-worker-".length,
            ),
            instanceId: 123,
            automatic: false,
            providerEventId: 901,
          },
        },
      ]);
      expect(exists).toBe(false);
      await post("/api/v1/servers/" + spare + "/cloud-worker", {
        ...create,
        confirmation: "spare fixture",
      }).expect(202);
      await post("/api/v1/servers/" + spare + "/cloud-worker", {
        action: "cancel",
        confirmation: "spare fixture",
      }).expect(202);
      await tick();
      expect(writes).toHaveLength(4);

      const automatic = randomUUID();
      const reviewedProfile = randomUUID();
      const image = "ghcr.io/example/node@sha256:" + "b".repeat(64);
      await db.pool.query(
        `INSERT INTO servers(id,name,mode,configuration)
         VALUES($1,'queue fixture','dedicated',$2)`,
        [
          automatic,
          {
            maximum: 1,
            reserveCpu: 0.5,
            reserveMemoryMb: 1536,
            minimumFreeDiskGb: 15,
          },
        ],
      );
      await db.pool.query(
        `INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved)
         VALUES($1,'node','amd64',$2,1,2048,4,15,true)`,
        [reviewedProfile, image],
      );
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,metadata,policy)
         VALUES(4100,'staging',true,$1,$2)`,
        [
          { visibility: "private", private: true, installed: true },
          {
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          },
        ],
      );
      await db.pool.query(
        `INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata)
         VALUES(4101,4100,1,'in_progress','main','push',4100,'{}');
         INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata,updated_at)
         VALUES(4102,4100,4101,1,'queued','["self-hosted","linux","personal-ci","node"]',jsonb_build_object('queued_at',now()-interval '5 minutes'),now());`,
      );
      const setPause = (paused: boolean) =>
        db.pool.query(
          "UPDATE system_settings SET value=value || jsonb_build_object('paused',$1::boolean,'mode','automatic') WHERE key='scheduler'",
          [paused],
        );
      await setPause(false);
      const reviewed = {
        workerId: automatic,
        repositoryIds: ["4100"],
        profile: "node",
        architecture: "amd64",
        image,
      };
      const scaled = (apply: boolean, hourlyBudgetCents = 2) => ({
        ...env,
        CI_AUTOSCALE: JSON.stringify({
          apply,
          hourlyBudgetCents,
          workerHourlyCents: { [automatic]: 2 },
        }),
        CI_LINODE_DEMAND: JSON.stringify(reviewed),
      });
      const operation = () =>
        runner
          .get("/api/v1/servers/" + automatic + "/cloud-worker")
          .set("Cookie", cookie);
      await scaleRunnerPool(db, scaled(false));
      const advice = (
        await db.pool.query(
          "SELECT value FROM scheduler_state WHERE key='ci-autoscale'",
        )
      ).rows[0]?.value;
      expect(advice).toMatchObject({
        action: "cloud-create",
        apply: false,
        worker: "queue fixture",
      });
      expect((await operation()).body.operation).toBeNull();
      await scaleRunnerPool(db, scaled(true, 1));
      expect((await operation()).body.operation).toBeNull();
      await db.pool.query(
        "UPDATE jobs SET updated_at=now()-interval '10 minutes' WHERE id=4102",
      );
      await scaleRunnerPool(db, scaled(true));
      expect((await operation()).body.operation).toBeNull();
      await db.pool.query("UPDATE jobs SET updated_at=now() WHERE id=4102");
      const since = (
        await db.pool.query<{ now: Date }>("SELECT now()")
      ).rows[0]!.now.toISOString();
      await scaleRunnerPool(db, scaled(true));
      const requested = (await operation()).body.operation;
      expect(requested).toMatchObject({
        state: "requested",
        triggeredByQueue: true,
      });
      const expected = {
        worker: automatic,
        request: requested.label.slice("ci-worker-".length),
        instanceId: 123,
        since,
      };
      expect(await inspectStagingCloudLifecycle(db, expected)).toMatchObject({
        status: "pending",
        reason: "Waiting for cloud.worker.submitted",
      });
      await scaleRunnerPool(db, scaled(true));
      const runDemand = () =>
        reconcileCloudWorkers(db, scaled(true), transport, "personal-ci");
      await setPause(true);
      await runDemand();
      await setPause(false);
      await reconcileCloudWorkers(db, scaled(true), transport);
      expect(writes).toHaveLength(4);
      undersized = true;
      await runDemand();
      expect((await operation()).body.operation.issue).toContain(
        "lacks capacity",
      );
      undersized = false;
      duringProviderChecks = () =>
        db.pool.query("UPDATE jobs SET status='completed' WHERE id=4102");
      await runDemand();
      expect((await operation()).body.operation.issue).toContain(
        "triggering job changed",
      );
      expect(writes).toHaveLength(4);
      duringProviderChecks = undefined;
      await db.pool.query("UPDATE jobs SET status='queued' WHERE id=4102");
      await runDemand();
      expect(writes).toHaveLength(5);
      expect(writes.at(-1)).toBe("POST /linode/instances");
      await runDemand();
      expect((await operation()).body.operation).toMatchObject({
        state: "booting",
        triggeredByQueue: true,
      });
      expect(writes).toHaveLength(5);

      const expireIdle = () =>
        db.pool.query(
          "UPDATE scheduler_state SET updated_at=now()-interval '35 minutes' WHERE key=$1",
          ["ci-managed-worker:" + automatic],
        );
      const autoSettings = {
        ...scaled(true),
        CI_LINODE_RETIRE_IDLE_MINUTES: 30,
      };
      const retireIdle = () =>
        reconcileCloudWorkers(db, autoSettings, transport, "personal-ci");
      await retireIdle();
      await retireIdle();
      expect((await operation()).body.operation.state).toBe("ready");
      const token = "automatic-worker-test-token-".repeat(2);
      await db.pool.query(
        "INSERT INTO server_enrollment_tokens(token_hash,server_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [hash(token), automatic],
      );
      const review = sshReview.parse({
        workerId: automatic,
        instanceId: 123,
        address: "9.9.9.70",
        hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43),
        publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "B".repeat(43),
        identityFile: "/run/secrets/ci-enrollment",
      });
      expect(
        sshReview.safeParse({ ...review, address: "169.254.169.254" }).success,
      ).toBe(false);
      const args = enrollmentSshArgs(review, "/tmp/scratch/known_hosts");
      expect(args).toEqual(
        expect.arrayContaining([
          "StrictHostKeyChecking=yes",
          "IdentitiesOnly=yes",
          "IdentityAgent=none",
          "HostKeyAlgorithms=ssh-ed25519",
          "root@9.9.9.70",
          "self-hosted-ci-enroll",
        ]),
      );
      const certificate = sshApproval.parse({
        workerId: review.workerId,
        hostCaKey: review.hostKey,
        publicKey: review.publicKey,
        identityFile: review.identityFile,
      });
      const target = { ...certificate, instanceId: 123, address: "9.9.9.70" };
      const certificateArgs = enrollmentSshArgs(target, "/tmp/scratch/ignored");
      expect(certificateArgs).toEqual(
        expect.arrayContaining([
          "StrictHostKeyChecking=yes",
          "UserKnownHostsFile=/dev/null",
          "GlobalKnownHostsFile=/dev/null",
          "HostKeyAlgorithms=ssh-ed25519-cert-v01@openssh.com",
          "CASignatureAlgorithms=ssh-ed25519",
          "HostKeyAlias=ci-linode-" + review.workerId + "-123",
        ]),
      );
      let sends = 0;
      let credential = "";
      const submit = async (actual: SshTarget, secret: string) => {
        sends++;
        expect(actual).toEqual(target);
        expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(JSON.stringify((await operation()).body)).not.toContain(secret);
        await post("/api/v1/servers/" + automatic + "/enrollment", {}).expect(
          409,
        );
        await runner.post("/api/v1/agent/enroll").send({ token }).expect(401);
        const enrolled = await runner
          .post("/api/v1/agent/enroll")
          .send({ token: secret })
          .expect(200);
        expect(enrolled.body.serverId).toBe(automatic);
        await runner
          .post("/api/v1/agent/enroll")
          .send({ token: secret })
          .expect(401);
        credential = "Bearer " + enrolled.body.credential;
        return false; // Simulate a dropped SSH response after token redemption.
      };
      let probes = 0;
      let sshReady = false;
      const enrollSsh = (approved: SshApproval = certificate) =>
        reconcileManagedEnrollment(
          db,
          {
            ...autoSettings,
            CI_LINODE_ENROLLMENT_SSH: JSON.stringify(approved),
          },
          transport,
          submit,
          async () => true,
          undefined,
          async (actual) => {
            expect(actual).toEqual(target);
            probes++;
            return sshReady;
          },
        );
      await enrollSsh({ ...review, address: "9.9.9.71" });
      await enrollSsh({ ...review, instanceId: 321 });
      expect(sends).toBe(0);
      expect((await operation()).body.enrollment).toBeNull();
      ipv4 = ["9.9.9.70", "9.9.9.72"];
      await enrollSsh();
      expect(probes).toBe(0);
      ipv4 = ["9.9.9.70", "192.168.128.1"];
      await enrollSsh();
      expect(probes).toBe(1);
      expect(sends).toBe(0);
      expect((await operation()).body.enrollment).toBeNull();
      const existingToken = (
        await db.pool.query(
          "SELECT used_at FROM server_enrollment_tokens WHERE token_hash=$1",
          [hash(token)],
        )
      ).rows[0];
      expect(existingToken?.used_at).toBeNull();
      sshReady = true;
      await Promise.all([enrollSsh(), enrollSsh()]);
      expect(probes).toBe(2);
      expect(sends).toBe(1);
      expect((await operation()).body.enrollment).toBe("failed");
      const runnerName = "personal-ci-4102-node-amd64-000000000000";
      const heartbeat = (
        scheduling: string,
        commandId?: string,
        reportRunner = false,
      ) =>
        runner
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", credential)
          .send({
            version: 1,
            agent: { scheduling },
            capabilities: {
              architecture: "amd64",
              cpu: 2,
              memoryMb: 8192,
              availableMemoryMb: 7500,
              diskGb: 60,
              cpuPercent: 2,
              memoryPercent: 5,
              pressure: false,
              linux: true,
              cgroupV2: true,
              verified: true,
              images: [{ image, verified: true }],
            },
            runners: reportRunner ? [{ name: runnerName, running: true }] : [],
            events: commandId
              ? [{ id: randomUUID(), commandId, type: "command.completed" }]
              : [],
          });
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=4102");
      await expireIdle();
      await heartbeat("enabled").expect(200);
      await enrollSsh();
      expect((await operation()).body.enrollment).toBe("completed");
      expect(sends).toBe(1);
      await retireIdle();
      expect((await operation()).body.operation.state).toBe("ready");
      await db.pool.query(
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,state,cpu,memory_mb,disk_gb,updated_at)
         VALUES($1,$2,4100,4102,4102,$3,'destroyed',1,2048,4,now()-interval '35 minutes')`,
        [runnerName, automatic, reviewedProfile],
      );
      const newDrain = async () => {
        await retireIdle();
        expect((await operation()).body.operation).toMatchObject({
          state: "retirement-draining",
          automaticRetirement: true,
        });
        const response = await runner
          .get("/api/v1/agent/commands")
          .set("Authorization", credential)
          .expect(200);
        const drain = response.body.find(
          (item: { payload: { type: string } }) =>
            item.payload.type === "DRAIN",
        );
        expect(drain?.id).toBeTruthy();
        return drain.id as string;
      };
      await retireIdle();
      expect((await operation()).body.operation.state).toBe("ready");
      await db.pool.query(
        `INSERT INTO github_sync_state(key,value) VALUES('health','{"ok":true}')`,
      );
      const firstDrain = await newDrain();
      await heartbeat("draining", firstDrain, true).expect(200);
      await retireIdle();
      expect((await operation()).body.operation.state).toBe(
        "retirement-draining",
      );
      await db.pool.query("UPDATE jobs SET status='queued' WHERE id=4102");
      await retireIdle();
      expect((await operation()).body.operation.state).toBe("ready");
      const resuming = await runner
        .get("/api/v1/agent/commands")
        .set("Authorization", credential)
        .expect(200);
      expect(resuming.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ payload: { type: "RESUME" } }),
        ]),
      );
      await heartbeat("enabled").expect(200);
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=4102");
      await expireIdle();
      const drain = await newDrain();
      await heartbeat("draining", drain).expect(200);
      const beforeRetirement = writes.length;
      await retireIdle();
      expect(writes).toHaveLength(beforeRetirement);
      expect((await operation()).body.operation.state).toBe("retiring");
      const row = (
        await db.pool.query(
          "SELECT state,generation,credential_hash FROM servers WHERE id=$1",
          [automatic],
        )
      ).rows[0];
      expect(row).toEqual({
        state: "decommissioned",
        generation: 2,
        credential_hash: null,
      });
      await heartbeat("draining").expect(401);
      await setPause(true);
      await retireIdle();
      expect(writes).toHaveLength(beforeRetirement);
      await setPause(false);
      await retireIdle();
      expect(writes.at(-1)).toBe("POST /linode/instances/123/shutdown");
      await retireIdle();
      expect(writes.at(-1)).toBe("POST /linode/instances/123/shutdown");
      await retireIdle();
      expect(writes.at(-1)).toBe("DELETE /linode/instances/123");
      expect((await operation()).body.operation.state).toBe("retired");
      const report = await inspectStagingCloudLifecycle(db, expected);
      expect(report).toMatchObject({
        status: "passed",
        triggeringJob: "4102",
        triggeringRepository: "4100",
        generation: 2,
        drainedAt: expect.any(Date),
        retiredAt: expect.any(Date),
      });
      expect(report).not.toHaveProperty("providerEventId");
      expect(JSON.stringify(report)).not.toContain("test-provider-token");
      expect(
        await inspectStagingCloudLifecycle(db, {
          ...expected,
          instanceId: 456,
        }),
      ).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("different Linode instance"),
      });
      expect(
        await inspectStagingCloudLifecycle(db, {
          ...expected,
          request: randomUUID(),
        }),
      ).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("reviewed cloud request"),
      });
      await db.pool.query(
        "UPDATE agent_commands SET generation=2 WHERE id=$1",
        [drain],
      );
      expect(await inspectStagingCloudLifecycle(db, expected)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("completed drain"),
      });
      await db.pool.query(
        "UPDATE agent_commands SET generation=1 WHERE id=$1",
        [drain],
      );
      await db.pool.query(
        "UPDATE audit_logs SET detail=detail||'{\"automatic\":false}'::jsonb WHERE action='cloud.worker.retired' AND target=$1",
        [automatic],
      );
      expect(await inspectStagingCloudLifecycle(db, expected)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("automatic retirement"),
      });
    } finally {
      await db.pool.end();
      await base.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await base.pool.end();
    }
  },
  30000,
);
