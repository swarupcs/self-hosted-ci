import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID, generateKeyPairSync, createHmac } from "node:crypto";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  database,
  loadMigrations,
  migrate,
} from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash, hash, cipher } from "../../apps/api/src/crypto.js";
import { config } from "../fixtures.js";
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("extended PostgreSQL operations", () => {
  const schema = "ci_ops_" + randomUUID().replaceAll("-", ""),
    admin = database(url ?? "postgresql://localhost/unused"),
    scoped = new URL(url ?? "postgresql://localhost/unused");
  scoped.searchParams.set("options", "-csearch_path=" + schema);
  const db = database(scoped.toString()),
    env = {
      NODE_ENV: "test" as const,
      PORT: 4000,
      DATABASE_URL: scoped.toString(),
      COMMAND_ENCRYPTION_KEY: "cd".repeat(32),
      WEB_ORIGINS: "http://localhost:3000",
      COOKIE_SAME_SITE: "lax" as const,
    };
  let request: typeof import("../../apps/api/node_modules/supertest/index.js").default,
    app: ReturnType<typeof createApp>,
    cookie: string,
    csrf: string,
    dir: string,
    serverId: string,
    credential: string;
  const previousKey = process.env.POLICY_SIGNING_PRIVATE_KEY_PATH,
    previousWebhook = process.env.GITHUB_WEBHOOK_SECRET;
  beforeAll(async () => {
    request = (await import("../../apps/api/node_modules/supertest/index.js"))
      .default;
    await admin.pool.query(`CREATE SCHEMA ${schema}`);
    // Exercise upgrading an actual pre-existing v1 schema rather than only empty creation.
    await db.pool.query(
      await readFile("packages/database/migrations/001.sql", "utf8"),
    );
    await db.pool.query(
      "CREATE TABLE schema_migrations(version integer PRIMARY KEY,applied_at timestamptz DEFAULT now()); INSERT INTO schema_migrations(version) VALUES(1)",
    );
    await migrate(db);
    dir = await mkdtemp(join(tmpdir(), "ci-policy-"));
    const keys = generateKeyPairSync("ed25519");
    process.env.POLICY_SIGNING_PRIVATE_KEY_PATH = join(dir, "key.pem");
    await writeFile(
      process.env.POLICY_SIGNING_PRIVATE_KEY_PATH,
      keys.privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    process.env.GITHUB_WEBHOOK_SECRET = "isolated-webhook-key";
    await db.pool.query(
      "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
      [
        randomUUID(),
        "ops@example.com",
        await passwordHash("operations-test-password"),
      ],
    );
    app = createApp(db, env);
    const login = await request(app)
      .post("/api/v1/auth/login")
      .set("Origin", env.WEB_ORIGINS)
      .send({ email: "ops@example.com", password: "operations-test-password" });
    cookie = login.headers["set-cookie"][0].split(";")[0];
    csrf = login.body.csrf;
  }, 30000);
  afterAll(async () => {
    await db.pool.end();
    await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (previousKey === undefined)
      delete process.env.POLICY_SIGNING_PRIVATE_KEY_PATH;
    else process.env.POLICY_SIGNING_PRIVATE_KEY_PATH = previousKey;
    if (previousWebhook === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = previousWebhook;
  });
  const mutate = (path: string, body: unknown, method = "post") =>
    (method === "patch" ? request(app).patch(path) : request(app).post(path))
      .set("Origin", env.WEB_ORIGINS)
      .set("Cookie", cookie)
      .set("X-CSRF-Token", csrf)
      .send(body);
  it("upgrades, records checksums and refuses migration tampering", async () => {
    const expected = (await loadMigrations()).map(
      ({ version, name, checksum }) => ({ version, name, checksum }),
    );
    expect(
      (
        await db.pool.query(
          "SELECT version,name,checksum FROM schema_migrations ORDER BY version",
        )
      ).rows,
    ).toEqual(expected);
    await migrate(db);
    await db.pool.query(
      "UPDATE schema_migrations SET checksum='tampered' WHERE version=2",
    );
    await expect(migrate(db)).rejects.toThrow("checksum");
    await db.pool.query(
      "UPDATE schema_migrations SET checksum=NULL WHERE version=2",
    );
    await migrate(db);
  });
  it("keeps CSRF valid across tabs and API instances", async () => {
    const second = await request(createApp(db, env))
      .get("/api/v1/auth/session")
      .set("Cookie", cookie);
    expect(second.body.csrf).toBe(csrf);
    expect(
      (
        await mutate(
          "/api/v1/scheduling",
          { paused: true, mode: "single", maximum: 2 },
          "patch",
        )
      ).status,
    ).toBe(200);
  });
  it("creates signed policy deliveries only for drained servers and tracks acknowledgements", async () => {
    const created = await mutate("/api/v1/servers", {
      name: "Managed worker",
      mode: "dedicated",
    });
    serverId = created.body.id;
    const enrolled = await request(app)
      .post("/api/v1/agent/enroll")
      .send({ token: created.body.enrollmentToken });
    credential = enrolled.body.credential;
    const base = config();
    await db.pool.query(
      "UPDATE servers SET state='paused',capabilities=$2,configuration=$3 WHERE id=$1",
      [
        serverId,
        JSON.stringify({ architecture: "arm64" }),
        JSON.stringify({
          maximum: 1,
          reserveCpu: 0.5,
          reserveMemoryMb: 1536,
          minimumFreeDiskGb: 15,
          maxCpuPercent: 85,
          maxMemoryPercent: 80,
        }),
      ],
    );
    const p = base.profiles.node!,
      profile = {
        name: "node",
        architecture: "arm64",
        image: p.image,
        cpu: p.cpu,
        memoryMb: p.memory_mb,
        diskGb: p.disk_gb,
        timeoutMinutes: p.timeout_minutes,
        approved: true,
      };
    expect((await mutate("/api/v1/profiles", profile)).status).toBe(200);
    const configured = await mutate(
      `/api/v1/servers/${serverId}/configure`,
      {},
    );
    expect(configured.status).toBe(202);
    const raw = (
      await db.pool.query("SELECT payload FROM agent_commands WHERE id=$1", [
        configured.body.commandId,
      ])
    ).rows[0].payload;
    const payload = cipher(env.COMMAND_ENCRYPTION_KEY).open(raw) as any;
    expect(payload.type).toBe("UPDATE_CONFIGURATION");
    expect(payload.policy.document.serverId).toBe(serverId);
    expect(raw).not.toContain(p.image);
    await db.pool.query(
      "UPDATE server_configuration_versions SET state='completed' WHERE server_id=$1",
      [serverId],
    );
    expect(
      (await mutate(`/api/v1/servers/${serverId}/preload`, { image: p.image }))
        .status,
    ).toBe(202);
    expect(
      (
        await mutate(`/api/v1/servers/${serverId}/preload`, {
          image: "ghcr.io/unapproved/runner@sha256:" + "f".repeat(64),
        })
      ).status,
    ).toBe(409);
    await db.pool.query("UPDATE servers SET state='active' WHERE id=$1", [
      serverId,
    ]);
    expect(
      (await mutate(`/api/v1/servers/${serverId}/configure`, {})).status,
    ).toBe(409);
    const other = await request(app)
      .get("/api/v1/agent/commands")
      .set("Authorization", "Bearer " + credential);
    expect(other.status).toBe(200);
  });
  it("preserves profile versions and rolls back the reviewed digest", async () => {
    const p = (await db.pool.query("SELECT * FROM runner_profiles")).rows[0],
      original = p.image,
      next = {
        name: p.name,
        architecture: p.architecture,
        image: "ghcr.io/swarupcs/self-hosted-ci/node@sha256:" + "b".repeat(64),
        cpu: p.cpu,
        memoryMb: p.memory_mb,
        diskGb: p.disk_gb,
        timeoutMinutes: p.timeout_minutes,
        approved: true,
      };
    expect((await mutate("/api/v1/profiles", next)).status).toBe(200);
    const versions = await request(app)
      .get(`/api/v1/profiles/${p.id}/versions`)
      .set("Cookie", cookie);
    expect(versions.body.items).toHaveLength(1);
    expect(
      (
        await mutate(`/api/v1/profiles/${p.id}/rollback`, {
          versionId: versions.body.items[0].id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await db.pool.query("SELECT image FROM runner_profiles WHERE id=$1", [
          p.id,
        ])
      ).rows[0].image,
    ).toBe(original);
  });
  it("searches without credential disclosure and records in-app notifications", async () => {
    expect(
      (
        await mutate(
          "/api/v1/notification-preferences",
          { enabled: true, events: ["scheduling.updated"] },
          "patch",
        )
      ).status,
    ).toBe(200);
    await mutate(
      "/api/v1/scheduling",
      { paused: true, mode: "single", maximum: 2 },
      "patch",
    );
    const notes = await request(app)
      .get("/api/v1/notifications")
      .set("Cookie", cookie);
    expect(
      notes.body.items.some((n: any) => n.event === "scheduling.updated"),
    ).toBe(true);
    const found = await request(app)
      .get("/api/v1/search?q=Managed")
      .set("Cookie", cookie);
    expect(found.body.items[0].name).toBe("Managed worker");
    const detail = await request(app)
      .get("/api/v1/entities/servers/" + serverId)
      .set("Cookie", cookie);
    expect(JSON.stringify(detail.body)).not.toContain(hash(credential));
    expect(
      (
        await request(app)
          .get("/api/v1/servers?q=%27%20OR%201=1--")
          .set("Cookie", cookie)
      ).body.items,
    ).toHaveLength(0);
  });
  it("verifies webhook signatures and deduplicates GitHub deliveries", async () => {
    const body = JSON.stringify({ action: "queued" }),
      id = randomUUID(),
      sig =
        "sha256=" +
        createHmac("sha256", process.env.GITHUB_WEBHOOK_SECRET!)
          .update(body)
          .digest("hex");
    expect(
      (
        await request(app)
          .post("/api/v1/github/webhook")
          .set("Content-Type", "application/json")
          .set("x-github-delivery", id)
          .set("x-github-event", "workflow_job")
          .set("x-hub-signature-256", "bad")
          .send(body)
      ).status,
    ).toBe(401);
    for (let i = 0; i < 2; i++)
      expect(
        (
          await request(app)
            .post("/api/v1/github/webhook")
            .set("Content-Type", "application/json")
            .set("x-github-delivery", id)
            .set("x-github-event", "workflow_job")
            .set("x-hub-signature-256", sig)
            .send(body)
        ).status,
      ).toBe(202);
    expect(
      (await db.pool.query("SELECT * FROM github_webhook_deliveries")).rows,
    ).toHaveLength(1);
  });
  it("enforces durable rate limits across API replicas", async () => {
    const second = createApp(db, env);
    let response;
    for (let i = 0; i < 11; i++)
      response = await request(i % 2 ? app : second)
        .post("/api/v1/auth/login")
        .set("Origin", env.WEB_ORIGINS)
        .send({ email: "unknown@example.com", password: "invalid" });
    expect(response!.status).toBe(429);
  });
});
