import { createHmac, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { cipher, hash } from "../../apps/api/src/crypto.js";
import { GitHubSync } from "../../apps/api/src/github.js";
import { jobTiming, timingPercentiles } from "../../apps/api/src/job-timing.js";
import {
  QueueSignals,
  coalescedTask,
} from "../../apps/api/src/queue-signals.js";
import { Scheduler } from "../../apps/api/src/scheduler.js";
import { database, migrate } from "../../packages/database/src/index.js";
import type { GitHub } from "../../src/github/github.client.js";

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "wakes scheduling and a connected worker from authenticated GitHub job events",
  async () => {
    const schema = "ci_queue_" + randomUUID().replaceAll("-", "");
    const admin = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + schema);
    const db = database(scoped.toString());
    const signals = new QueueSignals();
    let stop: (() => void) | undefined;
    let syncTask: ReturnType<typeof coalescedTask> | undefined;
    let scheduleTask: ReturnType<typeof coalescedTask> | undefined;
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "disposable-queue-test");
    try {
      await admin.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      const server = randomUUID();
      const credential = "isolated-worker-test-credential";
      const image = "ghcr.io/example/node@sha256:" + "d".repeat(64);
      const cap = {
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
      };
      await db.pool.query(
        `INSERT INTO servers(id,name,mode,state,credential_hash,credential_expires_at,heartbeat_at,capabilities,configuration)
       VALUES($1,'latency worker','dedicated','active',$2,now()+interval '1 hour',now(),$3,$4)`,
        [
          server,
          hash(credential),
          JSON.stringify(cap),
          JSON.stringify({
            maximum: 1,
            reserveCpu: 1,
            reserveMemoryMb: 1024,
            minimumFreeDiskGb: 8,
          }),
        ],
      );
      await db.pool.query(
        "UPDATE system_settings SET value=value||$1::jsonb WHERE key='scheduler'",
        [JSON.stringify({ paused: false, activeServerId: server })],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1,2048,8,20,true)",
        [randomUUID(), image],
      );
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(10,'app',true,$1,'{}')",
        [
          JSON.stringify({
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          }),
        ],
      );
      const repository = {
        id: 10,
        name: "app",
        private: true,
        fork: false,
        owner: { login: "owner" },
      };
      const startedAt = new Date();
      const run = {
        id: 11,
        repository,
        workflow_id: 9,
        run_attempt: 1,
        status: "queued",
        head_branch: "main",
        head_sha: "a".repeat(40),
        path: ".github/workflows/ci.yml",
        head_repository: { id: 10 },
        event: "push",
        created_at: startedAt.toISOString(),
      };
      const job = {
        id: 12,
        run_id: 11,
        name: "check",
        status: "queued",
        labels: ["self-hosted", "linux", "personal-ci", "node"],
        created_at: startedAt.toISOString(),
        started_at: null as string | null,
        completed_at: null as string | null,
        runner_id: 0,
      };
      const requestGitHub = vi.fn(async (route: string) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (route.endsWith("{job_id}")) return { data: job };
        if (route.endsWith("{run_id}")) return { data: run };
        throw new Error("Unexpected workflow scan");
      });
      const jit = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          runner: { id: 13 },
          encoded_jit_config: "isolated-fake-jit-payload",
        };
      });
      const remove = vi.fn(async () => {});
      const composite = "b".repeat(40);
      const action = "c".repeat(40);
      const workflow = `jobs:
  check:
    steps:
      - run: pnpm check
  container-build:
    steps:
      - uses: owner/app/composite@${composite}
`;
      const files = new Map([
        [run.path, workflow],
        [
          "composite/action.yml",
          `runs:
  using: composite
  steps:
    - uses: owner/app/docker@${action}
`,
        ],
        ["docker/action.yml", "runs: {using: docker, image: Dockerfile}"],
      ]);
      const getContent = vi.fn(async ({ path }: { path: string }) => {
        const source = files.get(path);
        if (source === undefined) throw { status: 404 };
        return {
          data: {
            type: "file",
            encoding: "base64",
            size: Buffer.byteLength(source),
            content: Buffer.from(source).toString("base64"),
          },
        };
      });
      const repositoryAuthorization = vi.fn(async () => ({
        headers: { authorization: "stub-workflow-token" },
        request: {},
      }));
      const github = {
        c: {
          github: { owner: "owner", installation_id: 14 },
          instance: { name: "personal-ci" },
        },
        api: { request: requestGitHub, rest: { repos: { getContent } } },
        repositoryAuthorization,
        blockedUntil: 0,
        jit,
        remove,
      } as unknown as GitHub;
      const key = "a1".repeat(32);
      const scheduler = new Scheduler(db, github, cipher(key));
      const sync = new GitHubSync(db, github);
      const errors: unknown[] = [];
      syncTask = coalescedTask(
        () => sync.syncHints(),
        () => errors.push("sync"),
      );
      scheduleTask = coalescedTask(
        () => scheduler.tick(),
        () => errors.push("schedule"),
      );
      stop = signals.listen(
        db,
        (event) =>
          event === "github" ? syncTask!.wake() : scheduleTask!.wake(),
        () => errors.push("listener"),
      );
      await vi.waitFor(() => expect(signals.connected).toBe(true));
      const app = createApp(
        db,
        {
          DATABASE_URL: scoped.toString(),
          COMMAND_ENCRYPTION_KEY: key,
          NODE_ENV: "test",
          WEB_ORIGINS: "http://localhost:3015",
        },
        scheduler,
        sync,
        signals,
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const agent = () => request(app);
      const poll = () =>
        agent()
          .get("/api/v1/agent/commands?wait=5")
          .set("Authorization", "Bearer " + credential)
          .then((result) => result);
      const deliver = (
        action: string,
        delivery = randomUUID(),
        installation = 14,
        jobId = job.id,
      ) => {
        const raw = JSON.stringify({
          action,
          installation: { id: installation },
          repository,
          workflow_job: { id: jobId, run_id: 11 },
        });
        const signature = createHmac("sha256", "disposable-queue-test")
          .update(raw)
          .digest("hex");
        return agent()
          .post("/api/v1/github/webhook")
          .set("Content-Type", "application/json")
          .set("x-github-delivery", delivery)
          .set("x-github-event", "workflow_job")
          .set("x-hub-signature-256", "sha256=" + signature)
          .send(raw);
      };
      const heartbeat = (events: unknown[]) =>
        agent()
          .post("/api/v1/agent/heartbeat")
          .set("Authorization", "Bearer " + credential)
          .send({ version: 1, capabilities: cap, events, runners: [] });
      expect((await deliver("queued", randomUUID(), 99)).status).toBe(202);
      expect(requestGitHub).not.toHaveBeenCalled();
      const pending = poll();
      const delivery = randomUUID();
      const began = performance.now();
      expect((await deliver("queued", delivery)).status).toBe(202);
      expect((await deliver("queued", delivery)).status).toBe(202);
      const response = await pending;
      const elapsed = Math.round(performance.now() - began);
      process.stdout.write(
        `Mock GitHub webhook to worker command: ${elapsed} ms\n`,
      );
      expect(elapsed).toBeLessThan(4000);
      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      const command = response.body[0];
      expect(command.payload.type).toBe("PROVISION_RUNNER");
      const name = command.payload.name;
      expect(jit).toHaveBeenCalledTimes(1);
      expect(requestGitHub).toHaveBeenCalledTimes(2);
      expect(repositoryAuthorization).toHaveBeenCalledWith(10, {
        contents: "read",
      });
      expect(getContent).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: "owner",
          repo: "app",
          ref: run.head_sha,
          path: run.path,
        }),
      );

      const ts = Date.now();
      expect(
        (
          await heartbeat([
            {
              id: randomUUID(),
              name,
              type: "runner.started",
              detail: JSON.stringify({
                receivedAt: ts,
                createStartedAt: ts,
                createdAt: ts,
                startedAt: ts,
              }),
            },
            {
              id: randomUUID(),
              commandId: command.id,
              type: "command.completed",
            },
          ])
        ).status,
      ).toBe(200);

      const cancelling = poll();
      job.runner_id = 13;
      job.status = "completed";
      job.started_at = new Date(ts + 1000).toISOString();
      job.completed_at = new Date(ts + 1000).toISOString();
      expect((await deliver("completed")).status).toBe(202);
      const terminate = await cancelling;
      expect(terminate.body[0]?.payload.type).toBe("TERMINATE_MANAGED_RUNNER");
      expect(
        (await db.pool.query("SELECT * FROM job_reservations")).rowCount,
      ).toBe(1);
      expect(
        (
          await heartbeat([
            { id: randomUUID(), name, type: "runner.destroyed" },
          ])
        ).status,
      ).toBe(200);
      await vi.waitFor(async () =>
        expect(
          (await db.pool.query("SELECT * FROM job_reservations")).rowCount,
        ).toBe(0),
      );
      expect(remove).toHaveBeenCalledWith("app", 13, 10);
      const timing = await jobTiming(db, "12");
      expect(timing).toMatchObject({
        stage: "completed",
        seconds: { containerCreation: 0 },
      });
      expect(
        await timingPercentiles(db, startedAt, new Date(Date.now() + 2000)),
      ).toContainEqual(
        expect.objectContaining({
          stage: "queueToStart",
          samples: 1,
          p95: null,
          p99: null,
        }),
      );
      await sync.persistJob(10, 11, 1, { ...job, status: "queued" } as never);
      expect((await jobTiming(db, "12"))?.stage).toBe("completed");

      job.id = 14;
      job.name = "container-build";
      job.status = "queued";
      job.runner_id = 0;
      job.started_at = job.completed_at = null;
      expect((await deliver("queued")).status).toBe(202);
      await vi.waitFor(async () =>
        expect(
          (
            await db.pool.query(
              "SELECT reason,unschedulable FROM job_scheduling_decisions WHERE job_id=$1",
              [job.id],
            )
          ).rows[0],
        ).toEqual({
          reason: expect.stringContaining("Docker action"),
          unschedulable: true,
        }),
      );
      expect(jit).toHaveBeenCalledTimes(1);
      expect(getContent.mock.calls.map(([call]) => call)).toEqual(
        [
          [run.path, run.head_sha],
          ["composite/action.yml", composite],
          ["docker/action.yml", action],
        ].map(([path, ref]) =>
          expect.objectContaining({
            path,
            ref,
            repo: "app",
            owner: "owner",
            headers: { authorization: "stub-workflow-token" },
          }),
        ),
      );
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM job_reservations WHERE job_id=$1",
            [job.id],
          )
        ).rowCount,
      ).toBe(0);
      await sync.persistJob(10, 11, 1, {
        ...job,
        status: "completed",
      } as never);
      expect(errors).toEqual([]);

      // With the listener disconnected, the same durable hint is recovered by
      // periodic reconciliation. The integration test invokes that tick directly.
      stop();
      await vi.waitFor(() => expect(signals.connected).toBe(false));
      await vi.waitFor(() => expect(scheduleTask!.busy).toBe(false));
      job.id = 15;
      job.name = "check";
      job.status = "queued";
      job.runner_id = 0;
      job.started_at = job.completed_at = null;
      requestGitHub.mockClear();
      github.blockedUntil = Date.now() + 60_000;
      expect((await deliver("queued")).status).toBe(202);
      await sync.syncHints();
      expect(requestGitHub).not.toHaveBeenCalled();
      expect(
        (await db.pool.query("SELECT * FROM github_job_hints")).rowCount,
      ).toBe(1);
      github.blockedUntil = 0;
      await sync.syncHints();
      await Promise.all([scheduler.tick(), scheduler.tick()]);
      expect(jit).toHaveBeenCalledTimes(2);
      const next = await poll();
      expect(next.body).toHaveLength(1);
      expect(next.body[0].payload.type).toBe("PROVISION_RUNNER");

      const revokedRunner = next.body[0].payload.name;
      const raw = JSON.stringify({
        action: "publicized",
        installation: { id: 14 },
        repository: { id: 10 },
      });
      const signature = createHmac("sha256", "disposable-queue-test")
        .update(raw)
        .digest("hex");
      const revoked = await request(app)
        .post("/api/v1/github/webhook")
        .set("Content-Type", "application/json")
        .set("X-GitHub-Event", "repository")
        .set("X-GitHub-Delivery", randomUUID())
        .set("X-Hub-Signature-256", "sha256=" + signature)
        .send(raw);
      expect(revoked.status).toBe(202);
      expect(
        (
          await db.pool.query(
            "SELECT payload,expires_at<=now() AS expired FROM agent_commands WHERE id=$1",
            [next.body[0].id],
          )
        ).rows[0],
      ).toEqual({ payload: "", expired: true });
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM job_reservations WHERE runner_name=$1",
            [revokedRunner],
          )
        ).rowCount,
      ).toBe(1);
      await scheduler.tick();
      const cleanup = await poll();
      expect(
        cleanup.body.map(
          (row: { payload: { type: string } }) => row.payload.type,
        ),
      ).toEqual(["TERMINATE_MANAGED_RUNNER"]);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM job_reservations WHERE runner_name=$1",
            [revokedRunner],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await heartbeat([
            { id: randomUUID(), name: revokedRunner, type: "runner.destroyed" },
          ])
        ).status,
      ).toBe(200);
      await scheduler.tick();
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM job_reservations WHERE runner_name=$1",
            [revokedRunner],
          )
        ).rowCount,
      ).toBe(0);
      expect(jit).toHaveBeenCalledTimes(2);
    } finally {
      stop?.();
      await vi.waitFor(() => {
        expect(syncTask?.busy ?? false).toBe(false);
        expect(scheduleTask?.busy ?? false).toBe(false);
      });
      await db.pool.end();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.pool.end();
      vi.unstubAllEnvs();
    }
  },
  15000,
);
