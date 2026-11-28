import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/database/src/migrations.js";
import { database } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { passwordHash } from "../../apps/api/src/crypto.js";
import { code, timeStep } from "../../apps/api/src/totp.js";

// Explicit opt-in; each run uses an isolated schema and never production credentials.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("two-step sign-in", () => {
  const schema = "ci_mfa_" + randomUUID().replaceAll("-", "");
  const adminDb = url ? database(url) : undefined;
  const scoped = new URL(url ?? "postgresql://localhost/unused");
  scoped.searchParams.set("options", `-csearch_path=${schema}`);
  const db = database(scoped.toString());
  const origin = "http://localhost:3000";
  const env = {
    NODE_ENV: "test" as const,
    PORT: 4000,
    DATABASE_URL: scoped.toString(),
    COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
    WEB_ORIGINS: origin,
    COOKIE_SAME_SITE: "lax" as const,
  };
  const credentials = {
    email: "admin@example.com",
    password: "this-is-a-test-password",
  };
  let app: ReturnType<typeof createApp>;
  let request: typeof import("../../apps/api/node_modules/supertest/index.js").default;
  let secret = "",
    recovery: string[] = [];
  // Only Date is faked, so each operation can use the next 30-second step.
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const tick = () => vi.setSystemTime((clock += 30_000));
  const current = () => code(secret, timeStep());

  const password = () =>
    request(app)
      .post("/api/v1/auth/login")
      .set("Origin", origin)
      .send(credentials);
  const signIn = async () => {
    const r = await password();
    expect(r.status).toBe(200);
    expect(r.body.mfaRequired).toBeUndefined();
    return session(r);
  };
  const session = (r: { headers: Record<string, any>; body: any }) => ({
    cookie: String(r.headers["set-cookie"][0]).split(";")[0]!,
    csrf: r.body.csrf as string,
  });
  const post = (s: { cookie: string; csrf: string }, path: string, body = {}) =>
    request(app)
      .post("/api/v1/" + path)
      .set("Origin", origin)
      .set("Cookie", s.cookie)
      .set("X-CSRF-Token", s.csrf)
      .send(body);
  const get = (s: { cookie: string }, path: string) =>
    request(app)
      .get("/api/v1/" + path)
      .set("Cookie", s.cookie);
  const second = (challenge: string, value: string) =>
    request(app)
      .post("/api/v1/auth/login/second-factor")
      .set("Origin", origin)
      .send({ challenge, code: value });

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    request = (await import("../../apps/api/node_modules/supertest/index.js"))
      .default;
    await adminDb!.pool.query(`CREATE SCHEMA ${schema}`);
    await migrate(db);
    await db.pool.query(
      "INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)",
      [
        randomUUID(),
        credentials.email,
        await passwordHash(credentials.password),
      ],
    );
    app = createApp(db, env);
  }, 30000);
  // Each test makes many attempts; the rate limiter is covered by its own tests.
  beforeEach(async () => {
    await db.pool.query("DELETE FROM authentication_limits");
  });
  afterAll(async () => {
    vi.useRealTimers();
    await db.pool.end();
    await adminDb!.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await adminDb!.pool.end();
  });

  it("turns on only after a valid code and signs other browsers out", async () => {
    const browser = await signIn(),
      other = await signIn();
    expect((await get(browser, "auth/two-step")).body).toMatchObject({
      enabled: false,
    });
    const setup = await post(browser, "auth/two-step/setup");
    expect(setup.status).toBe(200);
    secret = setup.body.secret;
    expect(setup.body.uri).toContain("secret=" + secret);
    // Pending only: sign-in is unchanged until confirmed.
    expect((await password()).body.mfaRequired).toBeUndefined();

    expect(
      (await post(browser, "auth/two-step/enable", { code: "000000" })).status,
    ).toBe(400);
    const enabled = await post(browser, "auth/two-step/enable", {
      code: current(),
    });
    expect(enabled.status).toBe(200);
    recovery = enabled.body.recoveryCodes;
    expect(recovery).toHaveLength(10);

    const stored = await db.pool.query(
      "SELECT totp_secret, totp_pending_secret FROM users",
    );
    expect(stored.rows[0].totp_secret).not.toContain(secret);
    expect(stored.rows[0].totp_pending_secret).toBeNull();
    const hashes = await db.pool.query("SELECT code_hash FROM recovery_codes");
    expect(hashes.rows.map((r) => r.code_hash)).not.toContain(recovery[0]);

    expect((await get(browser, "auth/session")).body.twoStep).toBe(true);
    expect((await get(other, "auth/session")).status).toBe(401);
    expect((await post(browser, "auth/two-step/setup")).status).toBe(409);
  });

  it("requires the code after the password and never accepts it twice", async () => {
    tick();
    const first = await password();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mfaRequired: true });
    expect(first.body.csrf).toBeUndefined();
    expect(first.headers["set-cookie"]).toBeUndefined();

    expect((await second(first.body.challenge, "123456")).status).toBe(401);
    const value = current();
    const ok = await second(first.body.challenge, value);
    expect(ok.status).toBe(200);
    expect((await get(session(ok), "auth/session")).status).toBe(200);
    // The challenge is single use, and so is the code.
    expect((await second(first.body.challenge, value)).status).toBe(401);
    const again = await password();
    expect((await second(again.body.challenge, value)).status).toBe(401);
  });

  it("accepts each recovery code once", async () => {
    const a = await password();
    const used = await second(a.body.challenge, recovery[0]!.toUpperCase());
    expect(used.status).toBe(200);
    const b = await password();
    expect((await second(b.body.challenge, recovery[0]!)).status).toBe(401);
    const s = session(used);
    expect((await get(s, "auth/two-step")).body.recoveryCodesRemaining).toBe(9);
  });

  it("ends the sign-in after five wrong codes", async () => {
    tick();
    const r = await password();
    for (let i = 0; i < 4; i++)
      expect((await second(r.body.challenge, "000000")).body.error).toMatch(
        /not valid/,
      );
    expect((await second(r.body.challenge, "000000")).body.error).toMatch(
      /expired/,
    );
    expect((await second(r.body.challenge, current())).status).toBe(401);
    const failures = await db.pool.query(
      "SELECT count(*)::int n FROM audit_logs WHERE action='auth.second_factor.failed'",
    );
    expect(failures.rows[0].n).toBeGreaterThanOrEqual(6);
  });

  it("asks for a code when confirming identity, then replaces recovery codes", async () => {
    tick();
    const r = await password();
    const s = session(await second(r.body.challenge, current()));
    const missing = await post(s, "auth/reauthenticate", {
      password: credentials.password,
    });
    expect(missing.status).toBe(401);
    expect(missing.body.secondFactor).toBe(true);
    tick();
    expect(
      (
        await post(s, "auth/reauthenticate", {
          password: credentials.password,
          code: current(),
        })
      ).status,
    ).toBe(200);

    const replaced = await post(s, "auth/two-step/recovery-codes", {
      code: recovery[1]!,
    });
    expect(replaced.status).toBe(200);
    const fresh: string[] = replaced.body.recoveryCodes;
    const old = await password();
    expect((await second(old.body.challenge, recovery[2]!)).status).toBe(401);
    recovery = fresh;
  });

  it("turns off with a code and restores password-only sign-in", async () => {
    tick();
    const r = await password();
    const s = session(await second(r.body.challenge, current()));
    expect(
      (await post(s, "auth/two-step/disable", { code: "000000" })).status,
    ).toBe(400);
    expect(
      (await post(s, "auth/two-step/disable", { code: recovery[0]! })).status,
    ).toBe(204);
    await signIn();
    const left = await db.pool.query(
      "SELECT (SELECT count(*)::int FROM recovery_codes) codes, (SELECT totp_secret FROM users) secret",
    );
    expect(left.rows[0]).toEqual({ codes: 0, secret: null });
  });
});
