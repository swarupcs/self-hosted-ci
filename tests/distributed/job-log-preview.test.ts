import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { csrfToken } from "../../apps/api/src/auth.js";
import { hash } from "../../apps/api/src/crypto.js";
import type { GitHubSync } from "../../apps/api/src/github.js";
import { searchSanitizedArchive } from "../../apps/api/src/job-log-search.js";
import { sanitizedJobPreview } from "../../apps/api/src/job-log-preview.js";

it("redacts secrets and never displays a cut-off or oversized log line", () => {
  const result = sanitizedJobPreview({
    text: [
      "\x1b[32mTask passed\x1b[0m",
      "Authorization: Bearer sensitive-test",
      "x".repeat(2100) + " oversized secret",
      "-----BEGIN PRIVATE KEY-----",
      "secret pem block",
      "-----END PRIVATE KEY-----",
      "line prefix from the cut-off tail",
    ].join("\n"),
    capped: true,
  });
  expect(result).toEqual({
    text: [
      "Task passed",
      "Authorization: [redacted]",
      "[Oversized line omitted]",
      "[redacted private key]",
    ].join("\n"),
    capped: true,
  });
});

it("searches sanitized whole lines while tracking oversized and cross-line secrets", () => {
  const raw = {
    text: [
      "x".repeat(2100) + " -----BEGIN PRIVATE KEY-----",
      "private-key-search-marker-here",
      "-----END PRIVATE KEY-----",
      "API_TOKEN",
      "= private-key-search-marker-here",
      "P\u202eASSWORD: private-key-search-marker-here",
      "postgresql://me:private-key-search-marker-here@db.example/",
      ...Array.from({ length: 51 }, (_, idx) => "build search-marker " + idx),
      "cut-off search-marker",
    ].join("\n"),
    capped: true,
  };
  expect(
    searchSanitizedArchive(raw, "private-key-search-marker-here", 0).matches,
  ).toEqual([]);
  const page = searchSanitizedArchive(raw, "SEARCH-marker", 0);
  expect(page.matches).toHaveLength(50);
  expect(page.matches[0]).toEqual({ line: 8, text: "build search-marker 0" });
  expect(page.nextAfterLine).toBe(57);
  expect(searchSanitizedArchive(raw, "SEARCH-marker", 57)).toEqual({
    matches: [{ line: 58, text: "build search-marker 50" }],
    nextAfterLine: null,
    capped: true,
  });
  const tooMany = "x\n".repeat(100_000) + "search-marker";
  expect(
    searchSanitizedArchive(
      { text: tooMany, capped: false },
      "search-marker",
      0,
    ),
  ).toEqual({ matches: [], nextAfterLine: null, capped: true });
});

const connection = process.env.TEST_DATABASE_URL;
it.skipIf(!connection)(
  "previews a private job only for the exact completed attempt and current repository access",
  async () => {
    const namespace = "job_log_" + randomUUID().replaceAll("-", "");
    const base = database(connection!);
    const scoped = new URL(connection!);
    scoped.searchParams.set("options", "-csearch_path=" + namespace);
    const db = database(scoped.toString());
    const origin = "http://localhost:3000";
    const key = "ab".repeat(32);
    const login = randomUUID();
    const csrf = csrfToken(login, key);
    const path = "/api/v1/jobs/4112/log-preview";
    let remoteAttempt = 2;
    let remoteRepo = 4110;
    let replaceVisibility = false;
    let location =
      "https://example.actions.githubusercontent.com/job-log?signature=temporary";
    const authorize = vi.fn(async () => ({
      headers: { authorization: "token repository-fixture" },
      request: { scopedRepositoryAuthorization: true },
    }));
    const source = vi.fn(async (_url: URL, options: RequestInit) => {
      expect(options.redirect).toBe("error");
      expect(options.headers).toBeUndefined();
      if (replaceVisibility)
        await db.pool.query(
          `UPDATE repositories SET metadata=metadata || '{"visibilityPending":true}' WHERE id=4110`,
        );
      const log =
        "Build complete\nGITHUB_TOKEN=synthetic-test-secret\n" +
        "output line\n".repeat(49_000) +
        "Tail-only diagnostic marker\n";
      return new Response(log);
    });
    const fake = {
      github: {
        blockedUntil: 0,
        c: { github: { owner: "test-owner" } },
        repositoryAuthorization: authorize,
        api: {
          request: async (_route: string, options: Record<string, unknown>) => {
            expect(options).toMatchObject({
              owner: "test-owner",
              repo: "logs-fixture",
              job_id: 4112,
              request: { scopedRepositoryAuthorization: true },
              headers: { authorization: "token repository-fixture" },
            });
            return { headers: { location } };
          },
          rest: {
            repos: {
              get: async () => ({ data: { id: remoteRepo, private: true } }),
            },
            actions: {
              getJobForWorkflowRun: async () => ({
                data: {
                  id: 4112,
                  run_id: 4111,
                  run_attempt: remoteAttempt,
                  status: "completed",
                },
              }),
            },
          },
        },
      },
    } as unknown as GitHubSync;
    try {
      await base.pool.query(`CREATE SCHEMA ${namespace}`);
      await migrate(db);
      await db.pool.query(
        `INSERT INTO repositories(id,name,eligible,metadata) VALUES(4110,'logs-fixture',true,'{"visibility":"private"}');
         INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata)
         VALUES(4111,4110,2,'completed','main','push',4110,'{}');
         INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata)
         VALUES(4112,4110,4111,2,'in_progress','[]','{}');`,
      );
      const user = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'logs@example.test','fixture')",
        [user],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [user, hash(login), hash(csrf)],
      );
      vi.stubGlobal("fetch", source);
      const { default: supertest } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const runner = supertest(
        createApp(
          db,
          {
            NODE_ENV: "test",
            PORT: 4000,
            DATABASE_URL: scoped.toString(),
            COMMAND_ENCRYPTION_KEY: key,
            WEB_ORIGINS: origin,
            COOKIE_SAME_SITE: "lax",
          },
          undefined,
          fake,
        ),
      );
      const preview = (attempt = 2) =>
        runner
          .post(path)
          .set("Cookie", "ci_session=" + login)
          .set("Origin", origin)
          .set("X-CSRF-Token", csrf)
          .send({ attempt });
      await runner.post(path).send({ attempt: 2 }).expect(401);
      await runner
        .post(path)
        .set("Cookie", "ci_session=" + login)
        .set("Origin", origin)
        .send({ attempt: 2 })
        .expect(403);
      await preview().expect(409);
      await db.pool.query("UPDATE jobs SET status='completed' WHERE id=4112");
      await preview(1).expect(409);
      await db.pool.query(
        `UPDATE repositories SET metadata='{"visibility":"public"}' WHERE id=4110`,
      );
      await preview().expect(404);
      expect(authorize).not.toHaveBeenCalled();
      await db.pool.query(
        `UPDATE repositories SET metadata='{"visibility":"private"}' WHERE id=4110`,
      );
      remoteRepo = 4999;
      await preview().expect(409);
      remoteRepo = 4110;
      remoteAttempt = 1;
      await preview().expect(409);
      remoteAttempt = 2;
      location = "https://actions.githubusercontent.com.example.invalid/path";
      await preview().expect(502);
      expect(source).not.toHaveBeenCalled();
      location =
        "https://example.actions.githubusercontent.com/job-log?signature=temporary";
      const response = await preview()
        .expect(200)
        .expect("Cache-Control", "private, no-store");
      expect(response.body).toMatchObject({ attempt: 2, capped: true });
      expect(response.body.text).toContain(
        "Build complete\nGITHUB_TOKEN= [redacted]",
      );
      expect(JSON.stringify(response.body)).not.toContain(
        "synthetic-test-secret",
      );
      expect(JSON.stringify(response.body)).not.toContain("signature");
      expect(authorize).toHaveBeenCalledWith(4110, { actions: "read" });
      expect(response.body.text).not.toContain("Tail-only diagnostic");
      const search = (query: string, attempt = 2) =>
        runner
          .post(path.replace("log-preview", "log-search"))
          .set("Cookie", "ci_session=" + login)
          .set("Origin", origin)
          .set("X-CSRF-Token", csrf)
          .send({ attempt, query });
      await search("tail-only diagnostic", 1).expect(409);
      const archived = await search("tail-only diagnostic")
        .expect(200)
        .expect("Cache-Control", "private, no-store");
      expect(archived.body).toEqual({
        attempt: 2,
        matches: [{ line: 49003, text: "Tail-only diagnostic marker" }],
        capped: false,
        nextAfterLine: null,
      });
      expect(
        (await search("synthetic-test-secret").expect(200)).body.matches,
      ).toEqual([]);
      const searches = await db.pool.query(
        "SELECT detail FROM audit_logs WHERE action='job.logs.searched'",
      );
      expect(searches.rows).toHaveLength(2);
      expect(
        searches.rows.every(
          ({ detail }) =>
            Object.keys(detail).length === 2 && detail.attempt === 2,
        ),
      ).toBe(true);

      replaceVisibility = true;
      await search("tail-only diagnostic").expect(409);
      const events = await db.pool.query(
        "SELECT detail FROM audit_logs WHERE action='job.logs.previewed'",
      );
      expect(events.rows).toEqual([{ detail: { attempt: 2, capped: true } }]);
    } finally {
      vi.unstubAllGlobals();
      await db.pool.end();
      await base.pool.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await base.pool.end();
    }
  },
  30_000,
);
