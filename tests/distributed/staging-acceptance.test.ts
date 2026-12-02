import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { database, migrate } from "../../packages/database/src/index.js";
import {
  inspectStagingRun,
  stagingIsolationStep,
  stagingMatrix,
  stagingRun,
  stagingWorkflowPath,
} from "../../apps/api/src/staging-acceptance.js";

import { verifyStagingOnGitHub } from "../../apps/api/src/staging-github.js";
import { inspectStagingSwitch } from "../../apps/api/src/staging-switch.js";

it("requires separate native runs and workers from the same reviewed commit", () => {
  const first = {
    repository: "1701",
    run: "1702",
    attempt: 1,
    commit: "a".repeat(40),
    worker: randomUUID(),
    architecture: "amd64",
  };
  const second = {
    ...first,
    run: "1703",
    worker: randomUUID(),
    architecture: "arm64",
  };
  expect(stagingMatrix.safeParse([first, second]).success).toBe(true);
  for (const mismatch of [
    { architecture: first.architecture },
    { worker: first.worker.toUpperCase() },
    { run: first.run },
    { commit: "b".repeat(40) },
    { repository: "1801" },
  ]) {
    expect(
      stagingMatrix.safeParse([first, { ...second, ...mismatch }]).success,
    ).toBe(false);
  }
});

it("checks runner isolation on both native smoke jobs", () => {
  const workflow = parse(
    readFileSync(
      new URL(
        "../../config/self-hosted-ci-staging.example.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const script = (architecture: string): string =>
    workflow.jobs[architecture].steps.find(
      (step: { name: string }) => step.name === stagingIsolationStep,
    ).run;
  expect(script("amd64")).toEqual(script("arm64"));
  expect(workflow.on.workflow_dispatch.inputs.hold_seconds).toMatchObject({
    default: "0",
    options: ["0", "60", "120"],
  });
  const source = script("amd64").match(/node <<'JS'\n([\s\S]+?)\nJS\n/)?.[1];
  expect(source).toBeDefined();
  const guardedStatus =
    "CapPrm:\t0000\nCapEff:\t0000\nCapBnd:\t0000\nNoNewPrivs:\t1\nSeccomp:\t2\n";
  const mounts =
    "overlay / overlay ro,relatime 0 0\n" +
    "tmpfs /runner tmpfs rw,nosuid,nodev 0 0\n" +
    "tmpfs /tmp tmpfs rw,nosuid,nodev,noexec 0 0\n";
  const files = new Map([
    ["/proc/self/status", guardedStatus],
    ["/proc/mounts", mounts],
    ["/sys/fs/cgroup/memory.max", "2147483648"],
    ["/sys/fs/cgroup/cpu.max", "150000 100000"],
    ["/sys/fs/cgroup/pids.max", "128"],
  ]);
  const run = (present?: string) =>
    runInNewContext(source!, {
      process: {
        env: { CI_RUNNER_MEMORY_MB: "2048", CI_RUNNER_CPU_LIMIT: "1.5" },
      },
      require: (name: string) => {
        expect(name).toBe("node:fs");
        return {
          readFileSync: (file: string) => files.get(file),
          lstatSync: (path: string) => {
            if (path === present) return {};
            throw Object.assign(new Error("Missing entry"), { code: "ENOENT" });
          },
        };
      },
    });
  expect(() => run()).not.toThrow();
  expect(() => run("/run/docker.sock")).toThrow("Unexpected host entry");
  files.set(
    "/proc/self/status",
    guardedStatus.replace("CapEff:\t0000", "CapEff:\t0001"),
  );
  expect(() => run()).toThrow("CapEff must be zero");
  files.set("/proc/self/status", guardedStatus);
  files.set("/proc/mounts", mounts.replace("overlay ro", "overlay rw"));
  expect(() => run()).toThrow("Root filesystem is writable");
  files.set("/proc/mounts", mounts);
  files.set("/sys/fs/cgroup/pids.max", "max");
  expect(() => run()).toThrow("Runner process count is unbounded");
});

it("checks GitHub's exact attempt with a read-only request and a complete cleanup inventory", async () => {
  const evidence = {
    repository: "1701",
    run: "1702",
    attempt: 2,
    commit: "a".repeat(40),
    jobId: "1704",
    githubRunnerId: "1705",
  };
  const root = "https://api.github.com/repos/example/staging";
  const attempt = root + "/actions/runs/1702/attempts/2/jobs?per_page=100";
  const runners = root + "/actions/runners?per_page=100";
  const observedJob = {
    id: 1704,
    run_id: 1702,
    head_sha: evidence.commit,
    runner_id: 1705,
    status: "completed",
    conclusion: "success",
  };
  const replies = new Map<string, unknown>([
    [root, { id: 1701, private: true }],
    [
      attempt,
      {
        total_count: 2,
        jobs: [
          observedJob,
          {
            id: 1714,
            status: "completed",
            conclusion: "skipped",
            runner_id: null,
          },
        ],
      },
    ],
    [runners, { total_count: 0, runners: [] }],
  ]);
  const transport: typeof fetch = async (url, options) => {
    expect(options?.method).toBe("GET");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("authorization")).toBe(
      "Bearer test-token",
    );
    expect(replies.has(String(url))).toBe(true);
    return Response.json(replies.get(String(url)));
  };
  const verify = () =>
    verifyStagingOnGitHub(evidence, "example/staging", "test-token", transport);
  await expect(verify()).resolves.toEqual({
    status: "passed",
    githubVerified: true,
  });
  const strict = () =>
    verifyStagingOnGitHub(
      { ...evidence, isolationVerified: true },
      "example/staging",
      "test-token",
      transport,
    );
  await expect(strict()).resolves.toMatchObject({
    status: "failed",
    reason: expect.stringContaining("runner isolation step"),
  });
  const isolation = {
    name: stagingIsolationStep,
    status: "completed",
    conclusion: "success",
  };
  const timing = {
    started_at: "2026-01-01T00:00:00Z",
    completed_at: "2026-01-01T00:01:00Z",
  };
  replies.set(attempt, {
    total_count: 1,
    jobs: [{ ...observedJob, steps: [isolation, isolation] }],
  });
  await expect(strict()).resolves.toMatchObject({ status: "failed" });
  replies.set(attempt, {
    total_count: 1,
    jobs: [{ ...observedJob, ...timing, steps: [isolation] }],
  });
  await expect(strict()).resolves.toMatchObject({
    status: "passed",
    githubVerified: true,
    githubJobTiming: {
      startedAt: timing.started_at,
      completedAt: timing.completed_at,
    },
  });
  replies.set(runners, { total_count: 1, runners: [{ id: 1705 }] });
  await expect(verify()).resolves.toMatchObject({ status: "pending" });
  replies.set(runners, { total_count: 101, runners: [] });
  await expect(verify()).resolves.toMatchObject({
    status: "failed",
    reason: expect.stringContaining("incomplete"),
  });
  replies.set(attempt, {
    total_count: 1,
    jobs: [{ ...observedJob, run_attempt: 1 }],
  });
  await expect(verify()).resolves.toMatchObject({
    status: "failed",
    reason: expect.stringContaining("attempt"),
  });
  replies.set(root, { id: 1799, private: true });
  await expect(verify()).resolves.toMatchObject({
    status: "failed",
    reason: expect.stringContaining("private staging repository"),
  });
});

const connection = process.env.TEST_DATABASE_URL;
it.skipIf(!connection)(
  "ties verified smoke runs to a drained native switch",
  async () => {
    const namespace = "staging_switch_" + randomUUID().replaceAll("-", "");
    const base = database(connection!);
    const scoped = new URL(connection!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const [source, target, operation] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const at = (seconds: number) =>
      new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
    const start = at(10);
    const cleanup = at(40);
    const completed = at(42);
    const sourceSmoke = {
      worker: source,
      run: "1",
      reservedAt: at(1),
      reconciledAt: cleanup,
      githubJobTiming: {
        startedAt: at(5).toISOString(),
        completedAt: at(38).toISOString(),
      },
    };
    const targetSmoke = {
      worker: target,
      run: "2",
      reservedAt: at(45),
      reconciledAt: at(58),
    };
    const inspect = (runs = [targetSmoke, sourceSmoke]) =>
      inspectStagingSwitch(db, operation, runs);
    try {
      await base.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      await db.pool.query(
        `INSERT INTO servers(id,name,mode,state,configuration)
      VALUES($1,'source','dedicated','standby','{}'),($2,'target','dedicated','active','{}')`,
        [source, target],
      );
      await db.pool.query(
        `UPDATE system_settings SET value=value || $1 WHERE key='scheduler'`,
        [{ mode: "single", activeServerId: target }],
      );
      const transitions = [
        { state: "requested", at: start },
        { state: "validating", at: at(11) },
        { state: "draining", at: at(12) },
        { state: "draining", at: at(20) },
        { state: "waiting_for_cleanup", at: at(39) },
        { state: "activating", at: at(41) },
        { state: "completed", at: completed },
      ];
      expect(await inspect()).toMatchObject({ status: "pending" });
      await db.pool.query(
        `INSERT INTO server_switch_operations(id,source_id,target_id,state,deadline,previous_policy,history)
      VALUES($1,$2,$3,'completed',now(),$4,$5)`,
        [
          operation,
          source,
          target,
          { mode: "single", activeServerId: source },
          JSON.stringify(transitions),
        ],
      );
      const editHistory = (value: typeof transitions) =>
        db.pool.query(
          "UPDATE server_switch_operations SET history=$2 WHERE id=$1",
          [operation, JSON.stringify(value)],
        );
      expect(await inspect()).toMatchObject({
        status: "passed",
        operation,
        sourceRun: "1",
        targetRun: "2",
        requestedAt: start,
        sourceReconciledAt: cleanup,
        completedAt: completed,
        targetReservedAt: at(45),
      });
      expect(
        await inspect([
          { ...sourceSmoke, githubJobTiming: undefined },
          targetSmoke,
        ]),
      ).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("source smoke job running"),
      });
      expect(
        await inspect([{ ...sourceSmoke, reconciledAt: at(43) }, targetSmoke]),
      ).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("cutover order"),
      });
      expect(
        await inspect([sourceSmoke, { ...targetSmoke, reservedAt: at(41) }]),
      ).toMatchObject({ status: "failed" });
      expect(
        await inspect([sourceSmoke, { ...targetSmoke, worker: randomUUID() }]),
      ).toMatchObject({ status: "failed" });
      await editHistory(
        transitions.filter(({ state }) => state !== "activating"),
      );
      expect(await inspect()).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("ordered"),
      });
      await editHistory(transitions);
      await db.pool.query(
        "UPDATE server_switch_operations SET forced=true WHERE id=$1",
        [operation],
      );
      expect(await inspect()).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("forced"),
      });
    } finally {
      await db.pool.end();
      await base.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await base.pool.end();
    }
  },
);

it.skipIf(!connection)(
  "requires the exact private staging run, managed assignment and confirmed cleanup",
  async () => {
    const namespace = "staging_evidence_" + randomUUID().replaceAll("-", "");
    const base = database(connection!);
    const scoped = new URL(connection!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const expected = stagingRun.parse({
      repository: "1701",
      run: "1702",
      attempt: 1,
      commit: "a".repeat(40),
      worker: randomUUID(),
      architecture: "amd64",
    });
    const smoke = () => inspectStagingRun(db, expected);
    const runnerProfile = randomUUID();
    try {
      await base.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      await expect(smoke()).resolves.toMatchObject({
        status: "pending",
        reason: expect.stringContaining("synchronize"),
      });
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,metadata)
         VALUES(1701,'example/staging',true,'{"visibility":"private","default_branch":"main"}'),
           (1799,'example/other',true,'{"visibility":"private","default_branch":"main"}')`,
      );
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(1703,1701,'smoke',$1,'active')",
        [stagingWorkflowPath],
      );
      await db.pool.query(
        `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
         VALUES(1702,1701,1703,1,'completed','success','main','workflow_dispatch',1701,$1)`,
        [{ head_sha: expected.commit }],
      );
      await expect(
        inspectStagingRun(db, { ...expected, commit: "b".repeat(40) }),
      ).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("reviewed commit"),
      });
      await expect(
        inspectStagingRun(db, { ...expected, repository: "1799" }),
      ).resolves.toMatchObject({
        status: "pending",
      });
      await db.pool.query(
        `UPDATE repositories SET metadata=jsonb_set(metadata,'{visibility}','"public"') WHERE id=1701`,
      );
      await expect(smoke()).resolves.toMatchObject({ status: "failed" });
      await db.pool.query(
        `UPDATE repositories SET metadata=jsonb_set(metadata,'{visibility}','"private"') WHERE id=1701`,
      );
      await db.pool.query(
        `UPDATE workflows SET path='.github/workflows/other.yml' WHERE id=1703`,
      );
      await expect(smoke()).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("workflow file"),
      });
      await db.pool.query("UPDATE workflows SET path=$1 WHERE id=1703", [
        stagingWorkflowPath,
      ]);
      await db.pool.query(
        `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,runner_id,metadata)
         VALUES(1704,1701,1702,1,'completed','success','["self-hosted","Linux","X64"]',1705,$1)`,
        [{ name: "Managed worker smoke (amd64)" }],
      );
      await expect(smoke()).resolves.toMatchObject({
        status: "pending",
        reason: expect.stringContaining("smoke-step"),
      });
      await db.pool.query(
        "UPDATE jobs SET metadata=metadata || $1 WHERE id=1704",
        [
          {
            steps: [
              {
                name: "Verify managed runner",
                status: "completed",
                conclusion: "success",
              },
            ],
          },
        ],
      );
      await expect(smoke()).resolves.toMatchObject({
        status: "pending",
        reason: expect.stringContaining("matching the GitHub assignment"),
      });
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,configuration) VALUES($1,'fixture','dedicated','standby','{}')",
        [expected.worker],
      );
      await db.pool.query(
        `INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes)
         VALUES($1,'node','amd64',$2,1,2048,8,15)`,
        [runnerProfile, "ghcr.io/example/node@sha256:" + "a".repeat(64)],
      );
      await db.pool.query(
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,github_id,state,cpu,memory_mb,disk_gb)
         VALUES('staging-fixture',$1,1701,1704,1704,$2,1705,'cleanup_pending',1,2048,8)`,
        [expected.worker, runnerProfile],
      );
      await db.pool.query(
        `INSERT INTO job_reservations(job_id,runner_name,server_id) VALUES(1704,'staging-fixture',$1)`,
        [expected.worker],
      );
      await expect(
        inspectStagingRun(db, { ...expected, worker: randomUUID() }),
      ).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("intended job"),
      });
      await expect(smoke()).resolves.toMatchObject({
        status: "pending",
        reason: expect.stringContaining("reservation release"),
      });
      await db.pool.query(
        `INSERT INTO runner_lifecycle_events(runner_name,state,created_at)
         VALUES('staging-fixture','reserved',now()-interval '4 seconds'),
           ('staging-fixture','registered',now()-interval '3 seconds'),
           ('staging-fixture','destroyed',now())`,
      );
      await db.pool.query(
        "UPDATE runner_instances SET state='destroyed' WHERE name='staging-fixture'",
      );
      await expect(smoke()).resolves.toMatchObject({ status: "pending" });
      await db.pool.query("DELETE FROM job_reservations WHERE job_id=1704");
      await expect(smoke()).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("complete reservation"),
      });
      await db.pool.query(
        `INSERT INTO agent_events(id,server_id,type,detail,runner_name,created_at)
         SELECT $1::uuid,$2::uuid,'runner.started','sensitive-fixture-must-be-excluded','staging-fixture',max(created_at)-interval '2 seconds'
         FROM runner_lifecycle_events WHERE runner_name='staging-fixture'
         UNION ALL SELECT $3::uuid,$2::uuid,'runner.destroyed','sensitive-fixture-must-be-excluded','staging-fixture',max(created_at)-interval '1 second'
         FROM runner_lifecycle_events WHERE runner_name='staging-fixture'`,
        [randomUUID(), expected.worker, randomUUID()],
      );
      const passed = await smoke();
      expect(passed).toMatchObject({
        status: "passed",
        jobId: "1704",
        githubRunnerId: "1705",
        runnerName: "staging-fixture",
        workerRemovedAt: expect.any(Date),
        reconciledAt: expect.any(Date),
      });
      expect(JSON.stringify(passed)).not.toContain("sensitive-fixture");
      await expect(
        inspectStagingRun(db, expected, true),
      ).resolves.toMatchObject({
        status: "pending",
        reason: expect.stringContaining("runner isolation step"),
      });
      await db.pool.query(
        "UPDATE jobs SET metadata=jsonb_set(metadata,'{steps}',metadata->'steps' || $1::jsonb) WHERE id=1704",
        [
          JSON.stringify([
            {
              name: stagingIsolationStep,
              status: "completed",
              conclusion: "success",
            },
          ]),
        ],
      );
      await expect(
        inspectStagingRun(db, expected, true),
      ).resolves.toMatchObject({
        status: "passed",
        isolationVerified: true,
      });
      await db.pool.query(
        "UPDATE jobs SET metadata=jsonb_set(metadata,'{steps,1,conclusion}',to_jsonb($1::text)) WHERE id=1704",
        ["skipped"],
      );
      await expect(
        inspectStagingRun(db, expected, true),
      ).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("completed without success"),
      });
      await db.pool.query("UPDATE workflow_runs SET attempt=2 WHERE id=1702");
      await expect(smoke()).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("superseded"),
      });
    } finally {
      await db.pool.end();
      await base.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await base.pool.end();
    }
  },
  30_000,
);
