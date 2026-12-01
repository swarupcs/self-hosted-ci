import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash } from "../../apps/api/src/crypto.js";
import { database, migrate } from "../../packages/database/src/index.js";

const url = process.env.TEST_DATABASE_URL;
const origin = "https://ci.example.net";
const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest();
const encoded = (value: Buffer) => value.toString("base64url");
const clientData = (type: string, challenge: string) =>
  Buffer.from(JSON.stringify({ type, challenge, origin }));

it.skipIf(!url)(
  "registers and verifies a user-verified discoverable passkey, then rejects a replay",
  async () => {
    const root = database(url!);
    const scoped = new URL(url!);
    const space = "ci_passkey_" + randomUUID().replaceAll("-", "");
    scoped.searchParams.set("options", "-csearch_path=" + space);
    const db = database(scoped.toString());
    const request = (
      await import("../../apps/api/node_modules/supertest/index.js")
    ).default;
    const userId = randomUUID(),
      password = "one-passkey-test-password";
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const jwk = publicKey.export({ format: "jwk" });
    const cose = Buffer.concat([
      Buffer.from("a5010203262001215820", "hex"),
      Buffer.from(jwk.x!, "base64url"),
      Buffer.from("225820", "hex"),
      Buffer.from(jwk.y!, "base64url"),
    ]);
    const credentialId = randomBytes(32);
    const id = encoded(credentialId);
    const common = {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
    };
    const head = (flags: number, counter: number) => {
      const bytes = Buffer.alloc(37);
      digest("ci.example.net").copy(bytes);
      bytes[32] = flags;
      bytes.writeUInt32BE(counter, 33);
      return bytes;
    };
    try {
      await root.pool.query(`CREATE SCHEMA ${space}`);
      await migrate(db);
      await db.pool.query(
        "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
        [userId, "passkey@example.net", await passwordHash(password)],
      );
      const app = createApp(db, {
        NODE_ENV: "production",
        WEB_ORIGINS: origin,
        APP_URL: origin,
        PASSKEYS_ENABLED: true,
        DATABASE_URL: scoped.toString(),
        COMMAND_ENCRYPTION_KEY: "da".repeat(32),
      });
      const login = await request(app)
        .post("/api/v1/auth/login")
        .set("Origin", origin)
        .send({ email: "passkey@example.net", password });
      expect(login.status).toBe(200);
      const session = login.headers["set-cookie"][0].split(";")[0];
      const mutate = (path: string) =>
        request(app)
          .post(path)
          .set("Origin", origin)
          .set("Cookie", session)
          .set("X-CSRF-Token", login.body.csrf);
      const register = await mutate("/api/v1/auth/passkeys/options").send({});
      expect(register.status).toBe(200);
      expect(register.body.authenticatorSelection.userVerification).toBe(
        "required",
      );
      const authData = Buffer.concat([
        head(0x45, 0),
        Buffer.alloc(16),
        Buffer.from([0, credentialId.length]),
        credentialId,
        cose,
      ]);
      const attestation = Buffer.concat([
        Buffer.from(
          "a363666d74646e6f6e656761747453746d74a068617574684461746158",
          "hex",
        ),
        Buffer.from([authData.length]),
        authData,
      ]);
      const registration = {
        ...common,
        response: {
          clientDataJSON: encoded(
            clientData("webauthn.create", register.body.challenge),
          ),
          attestationObject: encoded(attestation),
        },
      };
      expect(
        (
          await mutate("/api/v1/auth/passkeys").send({
            name: "Fixture",
            registration,
          })
        ).status,
      ).toBe(201);
      const denied = await request(app)
        .post("/api/v1/auth/passkey/options")
        .send({});
      expect(denied.status).toBe(403);
      const auth = await request(app)
        .post("/api/v1/auth/passkey/options")
        .set("Origin", origin)
        .send({});
      expect(auth.status).toBe(200);
      expect(auth.headers["set-cookie"][0]).toContain("HttpOnly");
      expect(auth.headers["set-cookie"][0]).toContain("Secure");
      const ticket = auth.headers["set-cookie"][0].split(";")[0];
      const data = clientData("webauthn.get", auth.body.challenge);
      const authenticatorData = head(0x05, 1);
      const assertion = {
        ...common,
        response: {
          clientDataJSON: encoded(data),
          authenticatorData: encoded(authenticatorData),
          signature: encoded(
            sign(
              "sha256",
              Buffer.concat([authenticatorData, digest(data)]),
              privateKey,
            ),
          ),
          userHandle: encoded(Buffer.from(userId)),
        },
      };
      const verify = () =>
        request(app)
          .post("/api/v1/auth/passkey/verify")
          .set("Origin", origin)
          .set("Cookie", ticket)
          .send(assertion);
      expect((await verify()).status).toBe(200);
      expect((await verify()).status).toBe(401);
      expect(
        (
          await db.pool.query(
            "SELECT method FROM sessions WHERE user_id=$1 AND method='passkey'",
            [userId],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (await db.pool.query("SELECT counter FROM passkeys WHERE id=$1", [id]))
          .rows[0].counter,
      ).toBe("1");
      await db.pool.query(
        "UPDATE sessions SET authenticated_at=now()-interval '1 hour' WHERE method='password'",
      );
      const options = await mutate(
        "/api/v1/auth/passkey/reauthenticate/options",
      ).send({});
      expect(options.status).toBe(200);
      expect(options.body.allowCredentials).toMatchObject([{ id }]);
      const secondData = clientData("webauthn.get", options.body.challenge);
      const secondAuthData = head(0x05, 2);
      const confirm = () =>
        mutate("/api/v1/auth/passkey/reauthenticate").send({
          ...common,
          response: {
            clientDataJSON: encoded(secondData),
            authenticatorData: encoded(secondAuthData),
            signature: encoded(
              sign(
                "sha256",
                Buffer.concat([secondAuthData, digest(secondData)]),
                privateKey,
              ),
            ),
          },
        });
      expect((await confirm()).status).toBe(204);
      expect((await confirm()).status).toBe(401);
      expect(
        (
          await db.pool.query(
            "SELECT (authenticated_at>now()-interval '1 minute') AS recent FROM sessions WHERE method='password'",
          )
        ).rows[0].recent,
      ).toBe(true);
    } finally {
      await db.pool.end();
      await root.pool.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`);
      await root.pool.end();
    }
  },
);
