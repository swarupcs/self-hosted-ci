import {
  createHmac,
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { envSchema } from "../../apps/api/src/config.js";
import { GitHubSync } from "../../apps/api/src/github.js";
import { hash } from "../../apps/api/src/crypto.js";
import { syncBlockedChecks } from "../../apps/api/src/blocked-checks.js";
import { reconcilePreflights } from "../../apps/api/src/workflow-preflight.js";
import {
  hashReleaseArchive,
  releaseStatement,
  verifiesRelease,
} from "../../apps/api/src/release-verification.js";
import { cacheOutcomes } from "../../apps/api/src/regressions.js";
import type { GitHub } from "../../src/github/github.client.js";

it("binds a release signature to the artifact, source and run attempt", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signed = {
    repoId: "1",
    id: "20",
    attempt: 1,
    source: "a".repeat(40),
    artifact: "4",
    digest: "sha256:" + "b".repeat(64),
  };
  const signature = sign(
    null,
    Buffer.from(releaseStatement(signed)),
    privateKey,
  ).toString("base64url");
  expect(verifiesRelease(signed, signature, publicKey)).toBe(true);
  expect(verifiesRelease({ ...signed, attempt: 2 }, signature, publicKey)).toBe(
    false,
  );
  expect(
    verifiesRelease({ ...signed, artifact: "5" }, signature, publicKey),
  ).toBe(false);
  await expect(
    hashReleaseArchive(new Response("archive").body!, 3),
  ).rejects.toThrow("size limit");
  expect(
    cacheOutcomes(
      "2026-01-01T12:00:00.000Z Cache restored from key: sample\nCache not found for input keys: other",
    ),
  ).toMatchObject({ hits: 1, misses: 1 });
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "reconciles checks and pinned preflights, compares runs, correlates incidents and gates promotion",
  async () => {
    const namespace = "ci_insights_" + randomUUID().replaceAll("-", "");
    const root = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const directory = await mkdtemp(join(tmpdir(), "ci-release-test-"));
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const keyFile = join(directory, "attestation.pem");
    const origin = "http://localhost:3000";
    const src = "a".repeat(40);
    const archive = "synthetic artifact archive bytes";
    const digest =
      "sha256:" + createHash("sha256").update(archive).digest("hex");
    const env = envSchema.parse({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      WEB_ORIGINS: origin,
      COMMAND_ENCRYPTION_KEY: "ac".repeat(32),
      APP_URL: origin,
      BLOCKED_CHECKS_REPOS: "10",
      WORKFLOW_PREFLIGHT_REPOS: "10",
      RELEASE_ATTESTATION_PUBLIC_KEY_FILE: keyFile,
      RELEASE_PUBLISH_REPOS: "10",
      RELEASE_FINALIZE_REPOS: "10",
      RELEASE_REGISTRY_REPOS: "10",
      RELEASE_REGISTRY_ORIGIN: "https://registry.example.test",
      RELEASE_REGISTRY_NAMESPACE: "ci",
      RELEASE_REGISTRY_AUTHORIZATION: "Basic fixture",
    });
    const create = vi.fn(async () => ({ data: { id: 400 } }));
    const update = vi.fn(async () => ({ data: { id: 400 } }));
    const path = ".github/workflows/ci.yml";
    const action = ".github/actions/build/action.yml";
    const getContent = vi.fn(async ({ path: file }: { path: string }) => ({
      data: {
        type: "file",
        encoding: "base64",
        size: 160,
        content: Buffer.from(
          file === action
            ? "runs: {using: docker, image: Dockerfile}"
            : "on: push\njobs:\n  build:\n    runs-on: [self-hosted, linux, personal-ci, missing]\n    steps:\n      - uses: ./.github/actions/build\n",
        ).toString("base64"),
      },
    }));
    const pr = {
      base: {
        repo: { id: 10, private: true },
        ref: "main",
        sha: "b".repeat(40),
      },
      head: { sha: src },
      changed_files: 1,
    };
    let draft = false,
      tagTarget = src,
      notes = "Reviewed notes";
    const assets: {
      id: number;
      name: string;
      digest: string;
      state: string;
    }[] = [];
    const finalize = vi.fn(async () => {
      draft = false;
      throw Object.assign(new Error("lost response"), { status: 502 });
    });
    const upload = vi.fn(
      async ({ name, data }: { name: string; data: Buffer }) => {
        expect(data.toString()).toBe(archive);
        const asset = { id: 5, name, digest, state: "uploaded" };
        assets.push(asset);
        return { data: asset };
      },
    );
    const github = {
      blockedUntil: 0,
      c: {
        github: { owner: "example", installation_id: 99 },
        instance: { name: "personal-ci" },
      },
      api: {
        paginate: async () => assets,
        request: async (route: string, params: { job_id?: number }) => ({
          headers: {
            location:
              "https://fixture.actions.githubusercontent.com/" +
              (route.endsWith("/logs") ? "logs/" + params.job_id : "archive"),
          },
        }),
        rest: {
          checks: {
            listForRef: async () => ({ data: { check_runs: [] } }),
            create,
            update,
          },
          pulls: {
            get: async () => ({ data: pr }),
            listFiles: async () => ({
              data: [{ filename: path, status: "modified" }],
            }),
          },
          repos: {
            get: async () => ({ data: { id: 10, private: true } }),
            getContent,
            getRelease: async () => ({
              data: {
                id: 4,
                draft,
                tag_name: "v1.0.0",
                target_commitish: src,
                body: notes,
              },
            }),
            listReleaseAssets: async () => ({ data: assets }),
            uploadReleaseAsset: upload,
            updateRelease: finalize,
          },
          git: {
            getRef: async () => ({
              data: { object: { type: "commit", sha: tagTarget } },
            }),
          },
          actions: {
            getArtifact: async () => ({
              data: {
                id: 102,
                expired: false,
                size_in_bytes: archive.length,
                digest,
                workflow_run: { id: 20, head_sha: src },
              },
            }),
          },
        },
      },
    } as unknown as GitHub;
    const sync = new GitHubSync(db, github);
    let remoteArchive = "mismatched bytes";
    vi.stubEnv("GITHUB_APP_ID", "33");
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "synthetic-preflight-secret");
    const registryObjects = new Set<string>();
    const registryWrites = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.hostname === "registry.example.test") {
          if (init?.method === "HEAD") {
            const digest = url.pathname.split("/").at(-1)!;
            return new Response(null, {
              status: registryObjects.has(digest) ? 200 : 404,
              headers: registryObjects.has(digest)
                ? { "Docker-Content-Digest": digest }
                : {},
            });
          }
          if (init?.method === "POST")
            return new Response(null, {
              status: 202,
              headers: { Location: "/v2/ci/repo-10/blobs/uploads/fixture" },
            });
          const digest =
            url.searchParams.get("digest") ?? url.pathname.split("/").at(-1)!;
          registryWrites(digest);
          registryObjects.add(digest);
          return new Response(null, {
            status: 201,
            headers: { "Docker-Content-Digest": digest },
          });
        }
        return new Response(
          url.pathname.startsWith("/logs/")
            ? url.pathname.endsWith("/30")
              ? "Cache not found for input keys: synthetic"
              : "Cache restored from key: synthetic"
            : remoteArchive,
        );
      }),
    );
    try {
      await writeFile(
        keyFile,
        publicKey.export({ type: "spki", format: "pem" }),
      );
      await root.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      const user = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'reviewer@example.test','fixture')",
        [user],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [user, hash("tester"), hash("csrf")],
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const app = request(createApp(db, env, undefined, sync));
      const get = (path: string) =>
        app.get("/api/v1/" + path).set("Cookie", "ci_session=tester");
      const post = (path: string, body: unknown) =>
        app
          .post("/api/v1/" + path)
          .set("Cookie", "ci_session=tester")
          .set("Origin", origin)
          .set("X-CSRF-Token", "csrf")
          .send(body);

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
        "INSERT INTO workflows(id,repo_id,name,path,state) VALUES(7,10,'CI',$1,'active')",
        [path],
      );
      await db.pool.query(
        `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata,updated_at)
      VALUES(20,10,7,1,'completed','success','main','push',10,$1,now()),
      (21,10,7,1,'completed','success','main','push',10,$2,now()-interval '1 day'),
      (22,10,7,1,'queued',NULL,'main','push',10,$1,now())`,
        [{ head_sha: src }, { head_sha: pr.base.sha }],
      );
      const now = Date.now();
      const timestamps = (elapsed: number) => ({
        name: "build",
        queued_at: new Date(now - 180_000).toISOString(),
        started_at: new Date(now - 120_000).toISOString(),
        completed_at: new Date(now - 120_000 + elapsed * 1000).toISOString(),
        steps: [
          {
            name: "compile",
            started_at: new Date(now - 120_000).toISOString(),
            completed_at: new Date(
              now - 120_000 + elapsed * 1000,
            ).toISOString(),
          },
        ],
      });
      await db.pool.query(
        `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata)
      VALUES(30,10,20,1,'completed','failure','[]',$1),
      (31,10,21,1,'completed','success','[]',$2),
      (32,10,22,1,'queued',NULL,'["self-hosted","linux","personal-ci","missing"]',$3)`,
        [timestamps(90), timestamps(25), { name: "waiting" }],
      );
      await db.pool.query(
        "INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable) VALUES(32,'No approved runner profile matches internal-label',true)",
      );
      await syncBlockedChecks(db, env, sync);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          head_sha: src,
          conclusion: "neutral",
          details_url: origin + "/jobs/32",
          output: {
            title: "Job blocked",
            summary: "No approved runner profile matches this job.",
          },
        }),
      );
      await syncBlockedChecks(db, env, sync);
      expect(create).toHaveBeenCalledTimes(1);
      await db.pool.query("UPDATE jobs SET status='in_progress' WHERE id=32");
      await syncBlockedChecks(db, env, sync);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 400,
          output: expect.objectContaining({
            title: "Job is no longer blocked",
          }),
        }),
      );

      const payload = JSON.stringify({
        action: "synchronize",
        number: 3,
        installation: { id: 99 },
        repository: { id: 10, private: true },
        pull_request: { head: { sha: src } },
      });
      await app
        .post("/api/v1/github/webhook")
        .set("Content-Type", "application/json")
        .set("X-GitHub-Delivery", randomUUID())
        .set("X-GitHub-Event", "pull_request")
        .set(
          "X-Hub-Signature-256",
          "sha256=" +
            createHmac("sha256", "synthetic-preflight-secret")
              .update(payload)
              .digest("hex"),
        )
        .send(payload)
        .expect(202);
      await reconcilePreflights(db, env, sync);
      const preflight = await get("repositories/10/preflight").expect(200);
      expect(preflight.body.reports[0]).toMatchObject({
        pull: 3,
        head: src,
        incomplete: false,
        files: [
          {
            path,
            findings: expect.arrayContaining([
              expect.objectContaining({
                message: "No approved runner profile matches these labels.",
              }),
              { job: "build", message: "Docker actions are unsupported" },
            ]),
          },
        ],
      });
      expect(getContent).toHaveBeenCalledWith({
        owner: "example",
        repo: "demo",
        path,
        ref: src,
      });
      expect(getContent).toHaveBeenCalledWith({
        owner: "example",
        repo: "demo",
        path: action,
        ref: src,
      });
      await post("repositories/10/preflight", { pull: 3 }).expect(200);

      const regression = await get("runs/20/regression").expect(200);
      expect(regression.body).toMatchObject({
        baselineRuns: ["21"],
        current: { build: 90, queue: 60 },
        baseline: { build: 25 },
        steps: [{ job: "build", step: "compile", delta: 65 }],
      });
      await post("runs/20/regression/cache", {}).expect(200, {
        collected: 2,
        unavailable: 0,
      });
      expect((await get("runs/20/regression").expect(200)).body).toMatchObject({
        current: { cache: { rate: 0 } },
        baseline: { cache: { rate: 1 } },
      });

      await db.pool.query(
        "INSERT INTO audit_logs(actor,action,target) VALUES('reviewer','repository.policy','10'),('reviewer','repository.policy','11')",
      );
      const worker = randomUUID(),
        profile = randomUUID();
      await db.pool.query(
        "INSERT INTO servers(id,name,mode,state,configuration,capabilities) VALUES($1,'test worker','dedicated','active','{}','{}')",
        [worker],
      );
      await db.pool.query(
        "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64','test-image',1,2048,8,20,true)",
        [profile],
      );
      await db.pool.query(
        `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,state,cpu,memory_mb,disk_gb,created_at)
        VALUES('test-runner',$1,10,30,30,$2,'destroyed',1,2048,8,now()-interval '2 minutes')`,
        [worker, profile],
      );
      await db.pool.query(
        `INSERT INTO server_metrics(server_id,data,created_at)
        VALUES($1,$2,now()-interval '2 minutes'),($1,$3,now()-interval '1 minute')`,
        [
          worker,
          {
            pressure: true,
            runtimeStatus: { recovery: { phase: "recovering" } },
          },
          {
            pressure: false,
            runtimeStatus: { recovery: { phase: "recovered" } },
          },
        ],
      );
      const incident = await get("incidents/30").expect(200);
      expect(incident.body.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: "configuration", record: "10" }),
          expect.objectContaining({
            source: "job",
            event: "failure",
            record: "30",
          }),
          expect.objectContaining({
            source: "worker",
            event: "Runtime recovery: recovered",
            record: worker,
          }),
        ]),
      );
      expect(
        incident.body.events.some(
          (event: { record: string }) => event.record === "11",
        ),
      ).toBe(false);

      await db.pool.query(
        "INSERT INTO run_provenance(run_id,attempt,evidence) VALUES(20,1,$1)",
        [
          {
            sourceCommit: src,
            artifacts: [{ id: "102", digest, name: "package", expired: false }],
          },
        ],
      );
      const release = "runs/20/release-verification";
      const releaseData = await get(release).expect(200);
      const signature = sign(
        null,
        Buffer.from(releaseData.body.artifacts[0].statement),
        privateKey,
      ).toString("base64url");
      const publishRegistry = () =>
        post(release + "/102/publish-registry", { attempt: 1 });
      await publishRegistry().expect(409);
      expect(registryWrites).not.toHaveBeenCalled();
      await post(release + "/102/promote", { attempt: 1 }).expect(409);
      await post(release, { artifact: "102", attempt: 1, signature }).expect(
        409,
      );
      remoteArchive = archive;
      await post(release, { artifact: "102", attempt: 1, signature }).expect(
        204,
      );
      const rotated = generateKeyPairSync("ed25519").publicKey;
      await writeFile(keyFile, rotated.export({ type: "spki", format: "pem" }));
      expect(
        (await get(release).expect(200)).body.artifacts[0].proof.usable,
      ).toBe(false);
      await post(release + "/102/promote", { attempt: 1 }).expect(409);
      await writeFile(
        keyFile,
        publicKey.export({ type: "spki", format: "pem" }),
      );
      await post(release + "/102/promote", { attempt: 1 }).expect(204);
      await post(release + "/102/promote", { attempt: 1 }).expect(204);
      const publish = () =>
        post(release + "/102/publish", { attempt: 1, releaseId: 4 });
      await publish().expect(409);
      draft = true;
      tagTarget = "b".repeat(40);
      await publish().expect(409);
      tagTarget = src;
      remoteArchive = "wrong bytes";
      await publish().expect(409);
      remoteArchive = archive;
      await publish().expect(200);
      await publish().expect(200);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_logs WHERE action='release.artifact.published'",
          )
        ).rowCount,
      ).toBe(1);
      const oci = (await publishRegistry().expect(200)).body;
      expect(oci.reference).toMatch(
        /^registry\.example\.test\/ci\/repo-10@sha256:[a-f0-9]{64}$/,
      );
      expect((await publishRegistry().expect(200)).body).toEqual(oci);
      expect(registryWrites).toHaveBeenCalledTimes(3);
      expect(
        (await get(release).expect(200)).body.artifacts[0].registryReference,
      ).toBe(oci.reference);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_logs WHERE action='release.registry.published'",
          )
        ).rowCount,
      ).toBe(1);
      const releaseBody = { attempt: 1, releaseId: 4 };
      const previewRelease = () =>
        post(release + "/finalize/preview", releaseBody);
      const publishRelease = (fingerprint: string, confirmation = "v1.0.0") =>
        post(release + "/finalize", {
          ...releaseBody,
          fingerprint,
          confirmation,
        });
      assets.push({ id: 9, name: "unverified.zip", digest, state: "uploaded" });
      await previewRelease().expect(409);
      assets.pop();
      const original = (await previewRelease().expect(200)).body;
      expect(original.assets).toHaveLength(1);
      await publishRelease(original.fingerprint, "v2.0.0").expect(409);
      notes = "Changed after review";
      await publishRelease(original.fingerprint).expect(409);
      expect(finalize).not.toHaveBeenCalled();
      const ready = (await previewRelease().expect(200)).body;
      expect(
        (await publishRelease(ready.fingerprint)).status,
      ).toBeGreaterThanOrEqual(500);
      await publishRelease(ready.fingerprint).expect(200);
      await publishRelease(ready.fingerprint).expect(200);
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_logs WHERE action='release.published'",
          )
        ).rowCount,
      ).toBe(1);
      const proof = (await get(release).expect(200)).body.artifacts[0].proof;
      expect(proof).toMatchObject({
        verifiedAt: expect.any(String),
        promotedAt: expect.any(String),
      });
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM audit_logs WHERE action='release.artifact.promoted'",
          )
        ).rowCount,
      ).toBe(1);

      await db.pool.query("UPDATE repositories SET metadata=$1 WHERE id=10", [
        { visibility: "public" },
      ]);
      await get(release).expect(404);
      await get("incidents/30").expect(404);
      await post("repositories/10/preflight", { pull: 3 }).expect(404);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await root.pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
