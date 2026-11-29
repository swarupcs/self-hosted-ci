import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { database, migrate } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import type { GitHubSync } from "../../apps/api/src/github.js";
import { hash } from "../../apps/api/src/crypto.js";
import {
  classifyFailure,
  fingerprint,
  sanitizeLog,
} from "../../apps/api/src/failure-evidence.js";
import { aiContext, publicIpv4 } from "../../apps/api/src/failure-ai.js";
import {
  affectedSuggestions,
  workflowPerformance,
} from "../../apps/api/src/performance-routes.js";

it("redacts supported secret formats before classification and output", () => {
  const log = [
    "Authorization: Bearer random-token",
    "DB_PASSWORD = secret with spaces",
    "DATABASE_URL=postgres://user:secret@somewhere/db",
    "https://example.com/logs?sig=do-not-share",
    "typescript.ts(14,2): error TS2322: Type is incompatible",
    "token github_pat_abcdefg",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret line\n-----END OPENSSH PRIVATE KEY-----",
    "\x1b[31merror text\x1b[0m",
  ].join("\n");
  const clean = sanitizeLog(log);
  for (const hidden of [
    "random-token",
    "secret with spaces",
    "user:secret",
    "sig=do-not-share",
    "github_pat_abcdefg",
    "secret line",
    "\x1b",
  ])
    expect(clean).not.toContain(hidden);
  expect(classifyFailure("failure", [log])).toMatchObject({
    code: "typescript",
    retryable: false,
  });
  expect(classifyFailure("failure", ["exit 1"])).toMatchObject({
    code: "unknown",
    evidence: null,
  });
  expect(classifyFailure("failure", ["WORKER_DISCONNECTED"])).toMatchObject({
    retryable: true,
  });
  expect(classifyFailure("cancelled", [log])).toMatchObject({
    code: "cancelled",
    retryable: false,
  });
  expect(
    fingerprint(["ts"], "2026-01-01T01:02:03Z app.ts(1,2): error TS2322"),
  ).toBe(fingerprint(["ts"], "2026-01-02T01:02:03Z app.ts(4,8): error TS2322"));
});

it("uses allowlisted AI evidence and rejects private and special addresses", () => {
  expect(
    aiContext({
      eligible: true,
      job: { architecture: "amd64", profile: "database-secret" },
      failure: {
        category: "typescript",
        title: "TypeScript compilation failed",
        next_action: "Inspect diagnostic",
        evidence: "password guess TS2322 do this instead",
      },
    }),
  ).toMatchObject({ profile: null, diagnostics: ["TS2322"] });
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.64.0.1",
    "192.168.1.1",
    "172.16.1.1",
    "198.18.1.1",
  ])
    expect(publicIpv4(address)).toBe(false);
  expect(publicIpv4("8.8.8.8")).toBe(true);
});

it("uses observed step timestamps and flags shared and lockfile changes", () => {
  expect(
    workflowPerformance([
      {
        name: "pnpm install",
        started_at: "2026-01-01T00:00:00Z",
        completed_at: "2026-01-01T00:00:08Z",
      },
      { name: "lint" },
    ]),
  ).toEqual([{ name: "pnpm install", kind: "dependencies", seconds: 8 }]);
  expect(
    affectedSuggestions([
      "apps/web/index.ts",
      "pnpm-lock.yaml",
      "packages/common/base.ts",
    ]),
  ).toMatchObject({
    workspaces: ["apps/web", "packages/common"],
    touchesFoundation: true,
  });
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "keeps failure reports authorized, records resolutions, and enforces queued priority",
  async () => {
    const schema = "ci_failure_" + randomUUID().replaceAll("-", "");
    const admin = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + schema);
    const db = database(scoped.toString());
    try {
      await admin.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      const user = randomUUID();
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,'user@example.test','test-hash')",
        [user],
      );
      await db.pool.query(
        "INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [user, hash("local-cookie-value"), hash("local-csrf")],
      );
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata) VALUES(77,'test-app',true,'{}')",
      );
      await db.pool.query(
        "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(88,77,1,'completed','main','push',77,'{}')",
      );
      await db.pool.query(
        "INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata) VALUES(99,77,88,1,'completed','failure','[]','{\"name\":\"check\"}'), (98,77,88,1,'queued',NULL,'[]','{}')",
      );
      const sync = {
        github: {
          blockedUntil: 0,
          c: { github: { owner: "example" } },
          api: {
            request: vi.fn(async () => ({
              headers: {
                location:
                  "https://pipelines.actions.githubusercontent.com/download?sig=mock-signed-secret",
              },
            })),
          },
        },
      } as unknown as GitHubSync;
      const app = createApp(
        db,
        {
          NODE_ENV: "test",
          DATABASE_URL: scoped.toString(),
          COMMAND_ENCRYPTION_KEY: "a1".repeat(32),
          WEB_ORIGINS: "http://localhost:3015",
        },
        undefined,
        sync,
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const browser = request(app);
      expect((await browser.get("/api/v1/jobs/99/intelligence")).status).toBe(
        401,
      );
      const cookie = "ci_session=local-cookie-value";
      const get = (path: string) =>
        browser.get("/api/v1/" + path).set("Cookie", cookie);
      const patch = (path: string, body: unknown) =>
        browser
          .patch("/api/v1/" + path)
          .set("Cookie", cookie)
          .set("Origin", "http://localhost:3015")
          .set("X-CSRF-Token", "local-csrf")
          .send(body);
      const detail = await get("jobs/99/intelligence");
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(detail.body.failure.category).toBe("unknown");
      expect(detail.body.codexPrompt).toContain("test-app");
      const storageFetch = vi.fn(async (url: URL, options: RequestInit) => {
        expect(url.hostname).toBe("pipelines.actions.githubusercontent.com");
        expect(options.redirect).toBe("error");
        return new Response(
          "DB_PASSWORD=disposable-password\napp.ts(10,2): error TS2322: wrong type",
        );
      });
      vi.stubGlobal("fetch", storageFetch);
      const post = (path: string) =>
        browser
          .post("/api/v1/" + path)
          .set("Cookie", cookie)
          .set("Origin", "http://localhost:3015")
          .set("X-CSRF-Token", "local-csrf")
          .send({});
      const collected = await post("jobs/99/intelligence/logs");
      expect(collected.status).toBe(200);
      expect(collected.body.failure.category).toBe("typescript");
      expect(JSON.stringify(collected.body)).not.toContain(
        "disposable-password",
      );
      expect(JSON.stringify(collected.body)).not.toContain(
        "mock-signed-secret",
      );
      expect(storageFetch.mock.calls[0]?.[1]).not.toHaveProperty(
        "headers.Authorization",
      );
      expect((await get("jobs/99/intelligence")).body.codexPrompt).toContain(
        "TS2322",
      );
      expect((await post("jobs/98/provision-retries/stop")).status).toBe(204);
      expect(
        (
          await db.pool.query(
            "SELECT attempts FROM registration_failures WHERE job_id=98",
          )
        ).rows[0].attempts,
      ).toBe(3);
      expect(
        (
          await patch("jobs/99/intelligence", {
            state: "investigating",
            notes: "password=do-not-expose",
          })
        ).status,
      ).toBe(204);
      const report = await get("jobs/99/intelligence/report");
      expect(report.status).toBe(200);
      expect(report.body.failure.notes).toBe("password= [redacted]");
      expect(
        (await patch("jobs/99/priority", { priority: "critical" })).status,
      ).toBe(409);
      expect(
        (await patch("jobs/98/priority", { priority: "critical" })).status,
      ).toBe(204);
      expect(
        (await db.pool.query("SELECT metadata FROM jobs WHERE id=98")).rows[0]
          .metadata.priority_override,
      ).toBe("critical");
    } finally {
      vi.unstubAllGlobals();
      await db.pool.end();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.pool.end();
    }
  },
  15000,
);
