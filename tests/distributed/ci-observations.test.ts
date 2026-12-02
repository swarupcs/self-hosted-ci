import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { junitCases } from "../../apps/api/src/ci-observations.js";
import { hash } from "../../apps/api/src/crypto.js";
import { runFailureAnalysis } from "../../apps/api/src/failure-ai.js";
import { envSchema } from "../../apps/api/src/config.js";
import { GitHubSync } from "../../apps/api/src/github.js";
import {
  optionalCheckRunClaim,
  workflowJobCheckRunId,
} from "../../apps/api/src/github-check-run.js";
import {
  failureAutomation,
  permitsAutomation,
} from "../../apps/api/src/failure-automation.js";
import {
  cpuThrottleCounters,
  dockerBytePair,
} from "../../src/runtime/docker.adapter.js";
import { database, migrate } from "../../packages/database/src/index.js";

const failed =
  '<testsuites><testsuite name="suite"><testcase classname="repo" name="works" time="0.02"><failure>never-store-this</failure></testcase></testsuite></testsuites>';
const passed =
  '<testsuite name="suite"><testcase classname="repo" name="works" time="0.02"/></testsuite>';
const policy = {
  trusted: true,
  enabled: true,
  branches: ["main"],
  events: ["push"],
  runnerRouting: "self-hosted",
};

it("normalizes signed check run claims and inventory URLs without trusting alternate origins", () => {
  expect(optionalCheckRunClaim.parse("1999")).toBe("1999");
  expect(optionalCheckRunClaim.parse(1999)).toBe("1999");
  expect(optionalCheckRunClaim.parse(2 ** 54)).toBeUndefined();
  expect(optionalCheckRunClaim.parse(undefined)).toBeUndefined();
  const url = "https://api.github.com/repos/example/repo/check-runs/1999";
  expect(workflowJobCheckRunId(url)).toBe("1999");
  expect(
    workflowJobCheckRunId(url.replace("github.com", "example.org")),
  ).toBeUndefined();
  expect(workflowJobCheckRunId(url + "?redirect=1")).toBeUndefined();
});

it("parses bounded JUnit without preserving failure text or accepting declarations", () => {
  expect(junitCases(failed)).toMatchObject([
    { name: "repo · works", outcome: "failed", seconds: 0.02 },
  ]);
  expect(JSON.stringify(junitCases(failed))).not.toContain("never-store-this");
  expect(() =>
    junitCases(
      '<!DOCTYPE x [<!ENTITY y SYSTEM "file:///dev/null">]><testsuite name="&y;"/>',
    ),
  ).toThrow("invalid");
  expect(() => junitCases("<testsuite><testcase/></testsuite>")).toThrow(
    "invalid",
  );
});

it("parses network, disk and cgroup counters without inventing missing measurements", () => {
  expect(dockerBytePair("2.5MB / 187kB")).toEqual([2500000, 187000]);
  expect(dockerBytePair("0B / 1MiB")).toEqual([0, 1048576]);
  expect(dockerBytePair("No IO")).toBeUndefined();
  expect(
    cpuThrottleCounters("usage_usec 4\nnr_throttled 5\nthrottled_usec 143"),
  ).toEqual({ throttledPeriods: 5, throttledMicros: 143 });
  expect(cpuThrottleCounters("usage_usec 4")).toBeUndefined();
  const rule = {
    eligible: true,
    policy,
    branch: "main",
    event: "push" as const,
    workflow_id: "6",
  };
  expect(permitsAutomation(rule, true)).toBe(true);
  expect(permitsAutomation({ ...rule, branch: "feature" }, true)).toBe(false);
  expect(
    permitsAutomation(
      { ...rule, policy: { ...policy, runnerRouting: "github-hosted" } },
      true,
    ),
  ).toBe(false);
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "scopes authenticated CI observations, sanitizes logs and detects same-commit intermittent tests",
  async () => {
    const schema = "ci_observer_" + randomUUID().replaceAll("-", "");
    const admin = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + schema);
    const db = database(scoped.toString());
    try {
      await admin.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      const owner = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'observer@example.test','test-only')",
        [owner],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [owner, hash("observer-session"), hash("test-csrf")],
      );
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES(13,'test-observations',true,'{}',$1)",
        [policy],
      );
      await db.pool.query(
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(5,13,'test','.github/workflows/test.yml','active')",
      );
      const revision = { head_sha: "a".repeat(40) };
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata) VALUES(71,13,5,1,'in_progress',NULL,'main','push',13,$1),(72,13,5,1,'completed','success','main','push',13,$2)",
        [
          { ...revision, created_at: "2026-01-03T00:00:00Z" },
          { ...revision, created_at: "2026-01-01T00:00:00Z" },
        ],
      );
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      const kid = "observation-test";
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                keys: [{ ...publicKey.export({ format: "jwk" }), kid }],
              }),
            ),
        ),
      );
      const app = createApp(db, {
        NODE_ENV: "test",
        DATABASE_URL: scoped.toString(),
        WEB_ORIGINS: "http://localhost:3015",
        API_URL: "https://ci.example.net",
        COMMAND_ENCRYPTION_KEY: "de".repeat(32),
        CI_OBSERVATION_REPOS: "13",
      });
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const client = request(app);
      const get = (path: string) =>
        client
          .get("/api/v1/" + path)
          .set("Cookie", "ci_session=observer-session");
      const runLogs = (run = 71, search = "") =>
        get(`runs/${run}/observations${search}`);
      const send = (
        run: string,
        data: Record<string, unknown>,
        additional: Record<string, unknown> = {},
      ) => {
        const now = Math.floor(Date.now() / 1000);
        const encode = (value: unknown) =>
          Buffer.from(JSON.stringify(value)).toString("base64url");
        const jwt =
          encode({ alg: "RS256", kid }) +
          "." +
          encode({
            iss: "https://token.actions.githubusercontent.com",
            aud: "https://ci.example.net/api/v1/ci/observations",
            repository_id: "13",
            repository: "owner/test-observations",
            repository_visibility: "private",
            event_name: "push",
            ref_protected: "true",
            ref: "refs/heads/main",
            iat: now,
            nbf: now,
            exp: now + 300,
            run_id: run,
            run_attempt: "1",
            ...additional,
          });
        return client
          .post("/api/v1/ci/observations")
          .set(
            "Authorization",
            "Bearer " +
              jwt +
              "." +
              sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString(
                "base64url",
              ),
          )
          .send({ source: "unit", key: "step", ...data });
      };
      expect((await send("72", { kind: "junit", xml: passed })).status).toBe(
        204,
      );
      expect((await send("71", { kind: "junit", xml: failed })).status).toBe(
        204,
      );
      expect(
        (
          await send("71", {
            kind: "log",
            text: "Authorization: Bearer disposable-secret\n\u001b[33m  ##[ADD-MASK]legacy-mask-value\u001b[0m\n ::ADD-MASK::mixed-case-value",
          })
        ).status,
      ).toBe(204);
      expect(
        (await send("71", { kind: "log", text: "duplicate ignored" })).status,
      ).toBe(204);
      expect(
        (
          await send(
            "71",
            { kind: "log", text: "untrusted" },
            { repository_id: "14" },
          )
        ).status,
      ).toBe(403);
      const inventory = new GitHubSync(db, {} as GitHubSync["github"]);
      const job = (id: number, check: number) => ({
        id,
        name: "Observation job " + id,
        html_url:
          "https://github.com/owner/test-observations/actions/runs/71/job/" +
          id,
        check_run_url:
          "https://api.github.com/repos/owner/test-observations/check-runs/" +
          check,
        created_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        completed_at: null,
        status: "in_progress" as const,
        conclusion: null,
        labels: ["self-hosted"],
      });
      await inventory.persistJob(13, 71, 1, job(901, 9101));
      await inventory.persistJob(13, 71, 1, job(902, 9102));
      await inventory.persistJob(13, 72, 1, job(903, 9103));
      const scopedLog = {
        kind: "log",
        scope: "job",
        text: "first job message",
      };
      const getLogs = (jobId: number, query = "attempt=1") =>
        client
          .get("/api/v1/jobs/" + jobId + "/observations?" + query)
          .set("Cookie", "ci_session=observer-session");
      await send("71", scopedLog).expect(403);
      await send("71", scopedLog, { check_run_id: "9103" }).expect(409);
      await send(
        "71",
        { ...scopedLog, job_id: "902" },
        { check_run_id: "9101" },
      ).expect(400);
      await send("71", scopedLog, { check_run_id: "9101" }).expect(204);
      await send(
        "71",
        { ...scopedLog, text: "duplicate" },
        { check_run_id: "9101" },
      ).expect(204);
      await send(
        "71",
        { ...scopedLog, text: "second job message" },
        { check_run_id: 9102 },
      ).expect(204);
      await send(
        "71",
        {
          ...scopedLog,
          text: "Authorization: Bearer scoped-secret",
          key: "next",
        },
        { check_run_id: "9101" },
      ).expect(204);
      await client.get("/api/v1/jobs/901/observations?attempt=1").expect(401);
      const firstJob = await getLogs(901)
        .expect("Cache-Control", "no-store")
        .expect(200);
      expect(firstJob.body.logs).toHaveLength(2);
      expect(firstJob.body.logs[0].text).toBe("first job message");
      expect(JSON.stringify(firstJob.body)).not.toContain("scoped-secret");
      const secondJob = await getLogs(902).expect(200);
      expect(
        secondJob.body.logs.map(({ text }: { text: string }) => text),
      ).toEqual(["second job message"]);
      expect(
        (
          await getLogs(901, "attempt=1&after=" + firstJob.body.cursor).expect(
            200,
          )
        ).body.logs,
      ).toEqual([]);
      await getLogs(901, "attempt=2").expect(404);
      await db.pool.query(
        'UPDATE repositories SET metadata=\'{"visibility":"public"}\' WHERE id=13',
      );
      await getLogs(901).expect(404);
      await runLogs().expect(404);
      await db.pool.query("UPDATE repositories SET metadata='{}' WHERE id=13");
      const refreshed = job(901, 9101);
      await inventory.persistJob(13, 71, 2, {
        ...refreshed,
        check_run_url: undefined,
      });
      expect(
        (
          await db.pool.query(
            "SELECT metadata ? 'check_run_id' AS scoped FROM jobs WHERE id=901",
          )
        ).rows[0].scoped,
      ).toBe(false);
      await getLogs(901).expect(404);
      expect(
        (
          await send(
            "71",
            { kind: "log", text: "untrusted" },
            { run_attempt: "2" },
          )
        ).status,
      ).toBe(403);
      expect((await client.get("/api/v1/runs/71/observations")).status).toBe(
        401,
      );
      const observed = await runLogs()
        .expect("Cache-Control", "no-store")
        .expect(200);
      expect(observed.body.logs).toHaveLength(1);
      expect(observed.body.logs[0].text).not.toContain("disposable-secret");
      expect(observed.body.logs[0].text).not.toMatch(
        /legacy-mask-value|mixed-case-value/,
      );
      expect(observed.body.reports[0].failures[0]).toMatchObject({
        suspectedFlaky: true,
        observations: 2,
      });
      const shards = (run = 71) => get(`runs/${run}/test-shards`);
      expect(
        (await shards().expect("Cache-Control", "no-store").expect(200)).body,
      ).toMatchObject({ sampleRuns: 1, totalTests: 1 });
      await runLogs(71, "?attempt=2").expect(404);
      for (const change of [
        { metadata: { visibilityPending: true }, policy },
        { metadata: { installed: false }, policy },
        { metadata: {}, policy: { ...policy, trusted: false } },
        { metadata: {}, policy: { ...policy, branches: ["release"] } },
        { metadata: {}, policy: { ...policy, events: ["workflow_dispatch"] } },
      ]) {
        await db.pool.query(
          "UPDATE repositories SET metadata=$1,policy=$2 WHERE id=13",
          [change.metadata, change.policy],
        );
        await runLogs().expect(404);
      }
      await db.pool.query(
        "UPDATE repositories SET metadata=$1,policy=$2 WHERE id=13",
        [{ trustInvalidatedAt: "2026-01-02T00:00:00Z" }, policy],
      );
      await runLogs(72).expect(404);
      await shards(72).expect(404);
      expect((await shards().expect(200)).body).toMatchObject({
        sampleRuns: 0,
        totalTests: 0,
      });
      const reviewed = await runLogs().expect(200);
      expect(reviewed.body.reports[0].failures[0]).toMatchObject({
        suspectedFlaky: false,
        observations: 1,
      });
      await db.pool.query("UPDATE repositories SET metadata='{}' WHERE id=13");
      await db.pool.query(
        "UPDATE workflow_runs SET branch='unreviewed' WHERE id=72",
      );
      expect(
        (await runLogs().expect(200)).body.reports[0].failures[0],
      ).toMatchObject({ suspectedFlaky: false });
      await db.pool.query("UPDATE workflow_runs SET branch='main' WHERE id=72");
      const server = randomUUID(),
        profile = randomUUID(),
        runner = "personal-ci-13-personal-ci-amd64-abcdef123456";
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
        images: [],
      };
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,credential_hash,credential_expires_at,heartbeat_at,capabilities,configuration) VALUES($1,'runner-host','dedicated','active',$2,now()+interval '1 hour',now(),$3,'{}')",
        [server, hash("observation-agent-credential"), cap],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1,2048,8,20,true)",
        [profile, "ghcr.io/example/node@sha256:" + "d".repeat(64)],
      );
      await db.pool.query(
        "INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata,updated_at) VALUES(81,13,72,1,'completed','failure',$1,'{}',now()-interval '2 minutes')",
        [JSON.stringify(["self-hosted", "personal-ci", "linux", "node"])],
      );
      await db.pool.query(
        "INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,state,cpu,memory_mb,disk_gb,failure_reason) VALUES($1,$2,13,81,81,$3,'online',1,2048,8,'SECURITY_VERIFICATION_FAILED')",
        [runner, server, profile],
      );
      const observedCounters = await client
        .post("/api/v1/agent/heartbeat")
        .set("Authorization", "Bearer observation-agent-credential")
        .send({
          version: 1,
          capabilities: cap,
          events: [],
          runners: [],
          runnerResources: [
            {
              name: runner,
              cpuPercent: 12,
              memoryMb: 50,
              io: { receivedBytes: 2000, throttledPeriods: 2 },
            },
          ],
        });
      expect(observedCounters.status).toBe(200);
      expect(observedCounters.body.runnerIOResourceSupport).toBe(true);
      expect(
        (
          await db.pool.query(
            "SELECT resource_usage FROM runner_instances WHERE name=$1",
            [runner],
          )
        ).rows[0].resource_usage.io,
      ).toMatchObject({ receivedBytes: 2000, throttledPeriods: 2 });
      await db.pool.query(
        "UPDATE runner_instances SET state='destroyed' WHERE name=$1",
        [runner],
      );
      await db.pool.query(
        `INSERT INTO github_sync_state(key,value) VALUES('permissions','{"actions":"write"}')`,
      );
      await db.pool.query(
        "UPDATE system_settings SET value=value||'{\"paused\":false}'::jsonb WHERE key='scheduler'",
      );
      const githubRequest = vi.fn(async () => ({ status: 201 }));
      const github = {
        github: {
          c: { instance: { name: "personal-ci" }, github: { owner: "owner" } },
          blockedUntil: 0,
          api: { request: githubRequest },
        },
      } as unknown as GitHubSync;
      const rule = envSchema.parse({
        NODE_ENV: "test",
        DATABASE_URL: scoped.toString(),
        WEB_ORIGINS: "http://localhost:3015",
        COMMAND_ENCRYPTION_KEY: "de".repeat(32),
        CI_AUTO_RERUN_REPOS: "13",
      });
      await failureAutomation(db, rule, github);
      expect(githubRequest).not.toHaveBeenCalled();
      await db.pool.query(
        "UPDATE runner_instances SET failure_reason='RUNTIME_BROKER_UNAVAILABLE' WHERE name=$1",
        [runner],
      );
      await Promise.all([
        failureAutomation(db, rule, github),
        failureAutomation(db, rule, github),
      ]);
      expect(githubRequest).toHaveBeenCalledTimes(1);
      expect(
        (await db.pool.query("SELECT actor,state FROM github_operations")).rows,
      ).toEqual([{ actor: "failure-automation", state: "pending" }]);

      vi.stubEnv(
        "CI_FAILURE_AI",
        JSON.stringify({
          name: "primary",
          url: "https://api.openai.com/v1/chat/completions",
          model: "first",
          key: "fake-key",
        }),
      );
      vi.stubEnv(
        "CI_FAILURE_AI_FALLBACK",
        JSON.stringify({
          name: "fallback",
          url: "https://api.groq.com/openai/v1/chat/completions",
          model: "second",
          key: "fake-fallback-key",
        }),
      );
      const invoke = vi
        .fn()
        .mockRejectedValueOnce(new Error("Unavailable"))
        .mockResolvedValueOnce("Review compiler error TS2322");
      const summary = await runFailureAnalysis(
        db,
        "81",
        {
          eligible: true,
          job: { architecture: "amd64", profile: "node" },
          failure: {
            category: "typescript",
            title: "Compiler failure",
            evidence: "TS2322",
            next_action: "Review types",
          },
        },
        "test",
        invoke,
      );
      expect(summary).toMatchObject({
        state: "completed",
        result: "Review compiler error TS2322",
      });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(
        (
          await db.pool.query(
            "SELECT provider,state FROM failure_analyses ORDER BY created_at",
          )
        ).rows,
      ).toEqual([
        { provider: "primary", state: "failed" },
        { provider: "fallback", state: "completed" },
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await db.pool.end();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.pool.end();
    }
  },
  15000,
);
