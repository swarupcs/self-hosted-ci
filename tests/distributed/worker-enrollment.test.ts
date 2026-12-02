import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workerEnrollmentCommand } from "../../apps/api/src/worker-enrollment.js";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash } from "../../apps/api/src/crypto.js";
import { database, migrate } from "../../packages/database/src/index.js";

it("builds a pinned enrollment command with no token and rejects unsafe fields", () => {
  const input = {
    commit: "a".repeat(40),
    checksum: "b".repeat(64),
    mode: "shared",
    origin: "https://ci.example.net",
    owner: "owner",
    installationId: 12,
  };
  const command = workerEnrollmentCommand(input)!;
  expect(command.indexOf("sha256sum --check")).toBeLessThan(
    command.indexOf("tar -xzf"),
  );
  expect(command).toContain(input.commit);
  expect(command).toContain(input.checksum);
  expect(command).not.toContain("enrollment-token");
  expect(workerEnrollmentCommand({ ...input, commit: "main" })).toBeUndefined();
  expect(
    workerEnrollmentCommand({ ...input, owner: "name; false" }),
  ).toBeUndefined();
});

const url = process.env.TEST_DATABASE_URL;
it.skipIf(!url)(
  "imports only reviewed native profiles from a healthy worker snapshot",
  async () => {
    const root = database(url!);
    const scoped = new URL(url!);
    const space = "ci_profiles_" + randomUUID().replaceAll("-", "");
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const request = (
      await import("../../apps/api/node_modules/supertest/index.js")
    ).default;
    const origin = "http://localhost:3000",
      password = "profile-import-test-only",
      server = randomUUID(),
      user = randomUUID();
    const image = "ghcr.io/example/native@sha256:" + "a".repeat(64);
    const cap = {
      architecture: "arm64",
      cpu: 4,
      memoryMb: 8192,
      availableMemoryMb: 4096,
      diskGb: 80,
      cpuPercent: 10,
      memoryPercent: 10,
      pressure: false,
      linux: true,
      cgroupV2: true,
      verified: true,
      images: [{ image, verified: true }],
    };
    const profile = {
      name: "node",
      image,
      cpu: 1,
      memoryMb: 2048,
      diskGb: 8,
      timeoutMinutes: 30,
    };
    const state = { workerProfiles: [profile] };
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
        [user, "worker@example.net", await passwordHash(password)],
      );
      await db.pool.query(
        `INSERT INTO servers(id,name,mode,state,heartbeat_at,credential_expires_at,capabilities,configuration,agent_state)
      VALUES($1,'ARM fixture','dedicated','standby',now(),now()+interval '1 hour',$2,'{}',$3)`,
        [server, cap, state],
      );
      const app = createApp(db, {
        NODE_ENV: "test",
        WEB_ORIGINS: origin,
        DATABASE_URL: scoped.toString(),
        COMMAND_ENCRYPTION_KEY: "12".repeat(32),
      });
      const login = await request(app)
        .post("/api/v1/auth/login")
        .set("Origin", origin)
        .send({ email: "worker@example.net", password });
      const cookie = login.headers["set-cookie"][0].split(";")[0];
      const path = `/api/v1/servers/${server}/profile-import`;
      const preview = () => request(app).get(path).set("Cookie", cookie);
      const approve = (fingerprint: string) =>
        request(app)
          .post(path)
          .set("Origin", origin)
          .set("Cookie", cookie)
          .set("X-CSRF-Token", login.body.csrf)
          .send({ fingerprint, names: ["node"] });
      const first = await preview();
      expect(first.body.outcomes).toMatchObject([
        { kind: "insert", profile: { architecture: "arm64", name: "node" } },
      ]);
      expect((await approve("1".repeat(64))).status).toBe(409);
      expect(
        (await approve(first.body.fingerprint)).body.outcomes[0].kind,
      ).toBe("insert");
      expect(
        (await approve(first.body.fingerprint)).body.outcomes[0].kind,
      ).toBe("match");
      await db.pool.query("UPDATE servers SET agent_state=$2 WHERE id=$1", [
        server,
        { workerProfiles: [{ ...profile, cpu: 2 }] },
      ]);
      expect((await approve(first.body.fingerprint)).status).toBe(409);
      expect((await preview()).body.outcomes[0].kind).toBe("conflict");
      expect(
        (
          await db.pool.query(
            "SELECT name,architecture,approved FROM runner_profiles",
          )
        ).rows,
      ).toEqual([{ name: "node", architecture: "arm64", approved: true }]);
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
);
