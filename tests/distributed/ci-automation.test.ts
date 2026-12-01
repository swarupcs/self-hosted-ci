import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { envSchema } from "../../apps/api/src/config.js";
import { scaleRunnerPool } from "../../apps/api/src/autoscaling.js";
import {
  autoscaleWorkerKey,
  reconcileCloudPower,
} from "../../apps/api/src/cloud-power.js";
import { balanceTestShards } from "../../apps/api/src/test-shards.js";
import {
  queuePreview,
  reconcilePreviews,
} from "../../apps/api/src/previews.js";
import {
  collectOwnerAlerts,
  deliverOwnerAlerts,
} from "../../apps/api/src/owner-alerts.js";
import { signNotification } from "../../apps/api/src/maintenance.js";
import type { GitHubSync } from "../../apps/api/src/github.js";

it("balances tests deterministically without dropping cases", () => {
  const tests = [8, 7, 3, 2].map((seconds, i) => ({
    id: String(i),
    name: "test " + i,
    seconds,
  }));
  const plan = balanceTestShards(tests, 2);
  expect(plan.parallelSeconds).toBe(10);
  expect(plan.estimatedSavingsSeconds).toBe(10);
  expect(
    plan.shards
      .flatMap((s) => s.tests)
      .map((t) => t.id)
      .sort(),
  ).toEqual(["0", "1", "2", "3"]);
  expect(balanceTestShards([], 4).shards).toEqual([]);
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "reconciles capacity, preview cleanup and durable failure alerts",
  async () => {
    const space = "ci_auto_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const spare = randomUUID();
    const secret = "fixture-secret-for-signatures-only";
    const settings = {
      hourlyBudgetCents: 25,
      workerHourlyCents: { [spare]: 30 },
      apply: true,
      waitSeconds: 30,
      idleMinutes: 5,
    };
    const env = envSchema.parse({
      DATABASE_URL: scoped.toString(),
      WEB_ORIGINS: "http://localhost:3000",
      COMMAND_ENCRYPTION_KEY: "ac".repeat(32),
      CI_AUTOSCALE: JSON.stringify(settings),
      CI_PREVIEW: JSON.stringify({
        repositories: { "10": { name: "demo", projectId: "prj_demo" } },
      }),
      VERCEL_PREVIEW_TOKEN: "fixture-preview",
      CI_OWNER_ALERTS: JSON.stringify({
        "10": {
          team: "CI owners",
          url: "https://alerts.example.com/ci",
          secret,
        },
      }),
    });
    const runStatus = async (id: number, conclusion: string) =>
      db.pool.query(
        `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
      VALUES($1,10,7,1,'completed',$2,'main','push',10,'{}')`,
        [id, conclusion],
      );
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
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
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(7,10,'CI','.github/workflows/ci.yml','active')",
      );
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(20,10,7,1,'queued','main','push',10,'{}')",
      );
      await db.pool
        .query(`INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata,updated_at)
      VALUES(30,10,20,1,'queued','["self-hosted","linux","personal-ci","node"]','{}',now()-interval '5 minutes')`);
      const image = "ghcr.io/example/node@sha256:" + "a".repeat(64);
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1,2048,8,20,true)",
        [randomUUID(), image],
      );
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,credential_expires_at,heartbeat_at,configuration,capabilities) VALUES($1,'spare','dedicated','paused',now()+interval '1 hour',now(),$2,$3)",
        [
          spare,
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
        'UPDATE system_settings SET value=value||\'{"mode":"automatic","paused":false}\' WHERE key=\'scheduler\'',
      );
      const state = async () =>
        (await db.pool.query("SELECT state FROM servers WHERE id=$1", [spare]))
          .rows[0].state;
      await scaleRunnerPool(db, env);
      expect(await state()).toBe("paused");
      const auto = {
        ...env,
        CI_AUTOSCALE: JSON.stringify({ ...settings, hourlyBudgetCents: 50 }),
      };
      await scaleRunnerPool(db, auto);
      expect(await state()).toBe("standby");
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=30");
      await db.pool.query(
        "UPDATE scheduler_state SET value=value||jsonb_build_object('changedAt',now()-interval '10 minutes') WHERE key=$1",
        ["ci-autoscale-worker:" + spare],
      );
      await scaleRunnerPool(db, auto);
      expect(await state()).toBe("paused");

      const head = "b".repeat(40);
      const pr = {
        state: "open",
        draft: false,
        author_association: "MEMBER",
        labels: [{ name: "ci-preview" }],
        base: { ref: "main", repo: { id: 10, private: true } },
        head: { sha: head, ref: "feature", repo: { id: 99 } },
      };
      const sync = {
        github: {
          blockedUntil: 0,
          c: { github: { owner: "example" } },
          api: { rest: { pulls: { get: async () => ({ data: pr }) } } },
        },
      } as unknown as GitHubSync;
      const enqueue = async () => {
        const c = await db.pool.connect();
        try {
          await queuePreview(
            c,
            Buffer.from(
              JSON.stringify({
                action: "labeled",
                number: 5,
                installation: { id: 99 },
                repository: { id: 10, private: true },
                pull_request: { head: { sha: head } },
              }),
            ),
            env,
            99,
          );
        } finally {
          c.release();
        }
      };
      let protectedProject = false;
      const provider = vi.fn(
        async (input: URL | string | Request, init?: RequestInit) => {
          const request = new URL(String(input));
          if (init?.method === "DELETE")
            return new Response(null, { status: 204 });
          if (request.pathname === "/v9/projects/prj_demo")
            return Response.json({
              id: "prj_demo",
              link: { type: "github", repoId: 10 },
              ssoProtection: protectedProject
                ? { deploymentType: "preview" }
                : null,
            });
          if (request.pathname === "/v7/deployments")
            return Response.json({ deployments: [] });
          expect(JSON.parse(String(init?.body)).gitSource.sha).toBe(head);
          return Response.json({
            id: "dpl_demo",
            readyState: "READY",
            url: "demo.vercel.app",
          });
        },
      );
      await enqueue();
      await reconcilePreviews(db, env, sync, provider);
      expect(provider).not.toHaveBeenCalled();
      pr.head.repo.id = 10;
      await enqueue();
      await expect(reconcilePreviews(db, env, sync, provider)).rejects.toThrow(
        "deferred",
      );
      expect(provider.mock.calls.map(([, init]) => init?.method)).toEqual([
        "GET",
      ]);
      provider.mockClear();
      protectedProject = true;
      await enqueue();
      await reconcilePreviews(db, env, sync, provider);
      expect(provider.mock.calls.map(([, init]) => init?.method)).toEqual([
        "GET",
        "GET",
        "POST",
      ]);
      await db.pool.query(
        "UPDATE scheduler_state SET value=value||jsonb_build_object('expiresAt',now()-interval '1 minute') WHERE key='ci-preview:record:10:5'",
      );
      await reconcilePreviews(db, env, sync, provider);
      expect(provider.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");

      const notify = vi.fn(
        async (_input: URL | string | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("X-CI-Signature")).toBe(
            signNotification(
              String(init?.body),
              secret,
              Number(headers.get("X-CI-Timestamp")),
            ),
          );
          return new Response(null, { status: 204 });
        },
      );
      await runStatus(21, "failure");
      await collectOwnerAlerts(db, env);
      await deliverOwnerAlerts(db, env, notify);
      await db.pool.query(
        "UPDATE workflow_runs SET updated_at=now() WHERE id=21",
      );
      await runStatus(22, "timed_out");
      await collectOwnerAlerts(db, env);
      await deliverOwnerAlerts(db, env, notify);
      expect(notify).toHaveBeenCalledTimes(1);
      await runStatus(23, "success");
      await collectOwnerAlerts(db, env);
      await deliverOwnerAlerts(db, env, notify);
      expect(
        notify.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
      ).toMatchObject([
        { event: "ci.failure.opened", failures: 1 },
        { event: "ci.failure.recovered", failures: 2 },
      ]);
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
  30000,
);

it.skipIf(!url)(
  "requires a matching Linode identity and preserves the pause across cloud power actions",
  async () => {
    const root = database(url!);
    const scoped = new URL(url!);
    const space = "ci_power_" + randomUUID().replaceAll("-", "");
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const id = randomUUID();
    const env = envSchema.parse({
      DATABASE_URL: scoped.toString(),
      WEB_ORIGINS: "http://localhost:3000",
      COMMAND_ENCRYPTION_KEY: "de".repeat(32),
      CI_LINODE_TOKEN: "fixture-token",
      CI_LINODE_INSTANCES: JSON.stringify({ [id]: 42 }),
      CI_AUTOSCALE: JSON.stringify({
        apply: true,
        hourlyBudgetCents: 100,
        workerHourlyCents: { [id]: 30 },
      }),
    });
    let tagged = false,
      status = "running";
    const calls: string[] = [];
    const api = vi.fn(
      async (url: string | URL | Request, options?: RequestInit) => {
        calls.push(options?.method + " " + String(url));
        if (options?.method === "POST") return new Response("{}");
        return Response.json({
          id: 42,
          status,
          tags: tagged ? ["ci-spare-" + id] : [],
        });
      },
    );
    const reconcile = () => reconcileCloudPower(db, env, api);
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      await db.pool.query(
        'UPDATE system_settings SET value=value || \'{"mode":"automatic","paused":false}\'::jsonb WHERE key=\'scheduler\'',
      );
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,credential_hash,configuration) VALUES($1,'dedicated spare','dedicated','paused','fixture','{}')",
        [id],
      );
      const key = autoscaleWorkerKey + id;
      const request = (state: string) =>
        db.pool.query(
          "INSERT INTO scheduler_state(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=excluded.value",
          [key, { state, changedAt: new Date().toISOString() }],
        );
      await request("cloud-stopping");
      await reconcile();
      expect(calls).toEqual([
        "GET https://api.linode.com/v4/linode/instances/42",
      ]);
      tagged = true;
      await reconcile();
      await reconcile(); // The durable cooldown suppresses a repeat while the provider still reports running.
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
        "POST https://api.linode.com/v4/linode/instances/42/shutdown",
      ]);
      expect(
        (await db.pool.query("SELECT state FROM servers WHERE id=$1", [id]))
          .rows[0].state,
      ).toBe("paused");
      status = "offline";
      await reconcile();
      expect(
        (
          await db.pool.query(
            "SELECT value FROM scheduler_state WHERE key=$1",
            [key],
          )
        ).rows[0].value.state,
      ).toBe("paused");
      await request("cloud-starting");
      await reconcile();
      expect(calls.at(-1)).toBe(
        "POST https://api.linode.com/v4/linode/instances/42/boot",
      );
      status = "running";
      await reconcile();
      expect(
        (
          await db.pool.query(
            "SELECT value FROM scheduler_state WHERE key=$1",
            [key],
          )
        ).rows[0].value.state,
      ).toBe("cloud-starting");
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
);
