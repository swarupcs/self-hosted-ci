import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { BuildCache } from "../../apps/api/src/build-cache.js";
import { CacheCredentials } from "../../apps/api/src/cache-auth.js";
import { database, migrate } from "../../packages/database/src/index.js";

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const audience = "https://ci.example.net/api/v1/build-cache/token";
  const key = "f1".repeat(32);
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "local-ci-key" };
  const credentials = new CacheCredentials(
    key,
    audience,
    vi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }))),
  );
  const jwt = (data: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const serialize = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const body =
      serialize({ kid: jwk.kid, alg: "RS256" }) +
      "." +
      serialize({
        iss: "https://token.actions.githubusercontent.com",
        aud: audience,
        repository_id: "11",
        repository: "owner/repo-one",
        repository_visibility: "private",
        ref: "refs/heads/main",
        ref_protected: "true",
        event_name: "push",
        iat: now,
        nbf: now,
        exp: now + 300,
        ...data,
      });
    return (
      body +
      "." +
      sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")
    );
  };
  return { credentials, jwt };
}

it("checks GitHub identity, rejects unprotected refs and separates cache sessions", async () => {
  const { credentials, jwt } = identity();
  expect((await credentials.github(jwt())).repository_id).toBe("11");
  await expect(
    credentials.github(jwt({ ref_protected: false })),
  ).rejects.toThrow("credential");
  await expect(
    credentials.github(jwt({ aud: "https://wrong.example" })),
  ).rejects.toThrow("credential");
  await expect(
    credentials.github(jwt({ event_name: "pull_request" })),
  ).rejects.toThrow("credential");
  const session = credentials.mint("11", "refs/heads/main", "push");
  expect(credentials.read(session).repo).toBe("11");
  expect(() => credentials.read(session + "AA")).toThrow("credential");
  await expect(credentials.github(session)).rejects.toThrow("credential");
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "scopes artifacts, protects leased content, checks integrity and respects quotas",
  async () => {
    const schema = "ci_cache_" + randomUUID().replaceAll("-", "");
    const admin = database(url);
    const scoped = new URL(url!);
    scoped.searchParams.set("options", "-csearch_path=" + schema);
    const db = database(scoped.toString());
    const root = await mkdtemp(join(tmpdir(), "ci-artifacts-"));
    const { credentials, jwt } = identity();
    try {
      await admin.pool.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES(11,'repo-one',true,'{}',$1),(12,'repo-two',true,'{}',$1)",
        [
          JSON.stringify({
            trusted: true,
            enabled: true,
            branches: ["main"],
            events: ["push"],
          }),
        ],
      );
      await db.pool.query(
        "INSERT INTO build_cache_namespaces(repo_id,enabled,writable,quota_bytes,retention_days) VALUES(11,true,true,32,7),(12,true,true,40,7)",
      );
      const cache = new BuildCache(db, root, 64, 20, credentials);
      expect(await cache.storageReport()).toMatchObject({
        quotaBytes: 64,
        storedBytes: "0",
        reservedBytes: "0",
        expiredEntries: "0",
        filesystem: { availableBytes: expect.stringMatching(/^\d+$/) },
      });
      const app = createApp(
        db,
        {
          NODE_ENV: "test",
          DATABASE_URL: scoped.toString(),
          COMMAND_ENCRYPTION_KEY: "50".repeat(32),
          WEB_ORIGINS: "http://localhost:3015",
        },
        undefined,
        undefined,
        undefined,
        cache,
      );
      const { default: request } =
        await import("../../apps/api/node_modules/supertest/index.js");
      const client = request(app);
      const exchange = await client
        .post("/api/v1/build-cache/token")
        .set("Authorization", "Bearer " + jwt());
      expect(exchange.status, JSON.stringify(exchange.body)).toBe(200);
      const token = exchange.body.token;
      const second = credentials.mint("12", "refs/heads/main", "push");
      const write = (key: string, bytes: string, auth = token) =>
        client
          .put("/v8/artifacts/" + key)
          .set("Authorization", "Bearer " + auth)
          .set("Content-Type", "application/octet-stream")
          .set("x-artifact-tag", "signed==")
          .send(Buffer.from(bytes));
      const read = (key: string, auth = token) =>
        client
          .get("/v8/artifacts/" + key)
          .set("Authorization", "Bearer " + auth);
      const value = "first-artifact";
      expect((await write("key-a", value)).status).toBe(200);
      expect((await write("key-copy", value)).status).toBe(200);
      const hit = await read("key-a");
      expect(hit.status).toBe(200);
      expect(hit.headers["x-artifact-tag"]).toBe("signed==");
      expect(hit.body.toString()).toBe(value);
      expect((await read("key-a", second)).status).toBe(404);
      expect((await write("key-a", "changed")).status).toBe(409);
      expect((await write("large", "x".repeat(21))).status).toBe(413);
      expect((await readdir(root)).length).toBe(1);
      const object = (
        await db.pool.query(
          "SELECT digest,file_id FROM build_cache_objects WHERE repo_id=11",
        )
      ).rows[0];
      const lease = randomUUID();
      await db.pool.query(
        "INSERT INTO build_cache_leases(id,repo_id,digest,expires_at) VALUES($1,11,$2,now()+interval '1 minute')",
        [lease, object.digest],
      );
      expect(await cache.clean("11", false)).toBe(0);
      expect((await write("new-artifact", "x".repeat(20))).status).toBe(507);
      await db.pool.query("DELETE FROM build_cache_leases WHERE id=$1", [
        lease,
      ]);
      expect((await write("new-artifact", "x".repeat(20))).status).toBe(200);
      expect((await read("key-a")).status).toBe(404);
      const disk = (await readdir(root))[0]!;
      await writeFile(join(root, disk), Buffer.from("y".repeat(20)));
      expect((await read("new-artifact")).status).toBe(503);
      await db.pool.query(
        "UPDATE build_cache_namespaces SET writable=false WHERE repo_id=11",
      );
      expect((await write("read-only", "123")).status).toBe(403);
      await db.pool.query(
        "UPDATE build_cache_namespaces SET enabled=false WHERE repo_id=11",
      );
      expect((await read("new-artifact")).status).toBe(403);
    } finally {
      await db.pool.end();
      await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.pool.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);
