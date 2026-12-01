import express from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { schema, transaction, type DB } from "@self-hosted-ci/database";
import { cipher, hash, token, verifyPassword } from "../crypto.js";
import { csrfToken, databaseRateLimit } from "../auth.js";
import { audit } from "../queue.js";
import { oauthConfigured, type Environment } from "../config.js";
import { HttpError, conflict } from "../errors.js";
import {
  checkSecondFactor,
  clearSecondFactor,
  liveChallenge,
  remainingRecoveryCodes,
  replaceRecoveryCodes,
  type Factor,
} from "../mfa.js";
import { newSecret, otpauthUri, verify } from "../totp.js";
import {
  passkeySettings,
  publicPasskeyRoutes,
  sessionPasskeyRoutes,
} from "../passkeys.js";
import { issueOperatorSession, operatorCookie } from "../operator-session.js";

/** Wrong codes allowed for one password sign-in before it must start again. */
const challengeAttempts = 5;
const codeInput = z.string().trim().min(6).max(32);

export interface SessionCookie {
  name: string;
  secure: boolean;
  sameSite: "lax" | "none";
}
const dummyHash = "00000000000000000000000000000000:" + "0".repeat(128);
export async function issueSession(
  db: DB,
  res: express.Response,
  env: Environment,
  cookie: SessionCookie,
  userId: string,
  method: (typeof schema.sessionMethods)[number],
  factor?: Factor,
) {
  const session = token(),
    csrf = csrfToken(session, env.COMMAND_ENCRYPTION_KEY);
  await transaction(db, async (c, tx) => {
    await tx.insert(schema.sessions).values({
      tokenHash: hash(session),
      userId,
      csrfHash: hash(csrf),
      expiresAt: sql`now() + interval '12 hours'`,
      method,
    });
    await audit(c, userId, "auth.login", undefined, {
      method,
      ...(factor ? { secondFactor: factor } : {}),
    });
  });
  res.cookie(cookie.name, session, {
    httpOnly: true,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    path: "/",
    maxAge: 12 * 3600000,
  });
  res.clearCookie(operatorCookie(cookie.secure), {
    httpOnly: true,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    path: "/",
  });
  return csrf;
}
/** Requires a password or GitHub sign-in within RECENT_AUTH_SECONDS for sensitive operations. */
export function recentAuth(env: Environment): express.RequestHandler {
  return (_req, res, next) => {
    const at = res.locals.session.authenticatedAt.getTime();
    if (Date.now() - at > env.RECENT_AUTH_SECONDS * 1000) {
      res.status(403).json({
        error:
          "Confirm your identity to continue with this sensitive operation",
        reauthenticate: true,
      });
      return;
    }
    next();
  };
}
/** Public sign-in routes: password and optional allowlisted GitHub OAuth. */
export function publicAuth(
  db: DB,
  env: Environment,
  origins: string[],
  cookie: SessionCookie,
): express.Router {
  const router = express.Router();
  const crypt = cipher(env.COMMAND_ENCRYPTION_KEY);
  const loginLimit = databaseRateLimit(db, "login", 10);
  router.get("/providers", (_req, res) =>
    res.json({
      password: true,
      github: oauthConfigured(env),
      ...(cookie.secure && passkeySettings(env) && { passkey: true }),
    }),
  );
  publicPasskeyRoutes(router, db, env, cookie);
  router.post("/login", loginLimit, async (req, res) => {
    if (!origins.includes(req.get("origin") ?? "")) {
      res.status(403).json({ error: "Origin required" });
      return;
    }
    const input = z
      .strictObject({ email: z.email(), password: z.string().min(1).max(256) })
      .parse(req.body);
    const user = await db.orm.query.users.findFirst({
      columns: { id: true, passwordHash: true, totpEnabledAt: true },
      where: eq(schema.users.email, input.email.toLowerCase()),
    });
    // Perform the expensive hash even for an unknown account.
    const valid = await verifyPassword(
      input.password,
      user?.passwordHash ?? dummyHash,
    );
    if (!user || !valid) {
      await transaction(db, (c) =>
        audit(c, "anonymous", "auth.login.failed", undefined, {
          account: hash(input.email.toLowerCase()).slice(0, 12),
        }),
      );
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }
    if (user.totpEnabledAt) {
      // The password is correct; no session exists until the second factor is checked.
      const challenge = token();
      await db.orm.insert(schema.signInChallenges).values({
        tokenHash: hash(challenge),
        userId: user.id,
        expiresAt: sql`now() + interval '5 minutes'`,
      });
      res.json({ mfaRequired: true, challenge });
      return;
    }
    res.json({
      csrf: await issueSession(db, res, env, cookie, user.id, "password"),
    });
  });
  router.post(
    "/login/second-factor",
    databaseRateLimit(db, "second-factor", 20),
    async (req, res) => {
      if (!origins.includes(req.get("origin") ?? "")) {
        res.status(403).json({ error: "Origin required" });
        return;
      }
      const input = z
        .strictObject({
          challenge: z.string().min(20).max(100),
          code: codeInput,
        })
        .parse(req.body);
      const result = await transaction(db, async (c, tx) => {
        const [challenge] = await tx
          .select()
          .from(schema.signInChallenges)
          .where(liveChallenge(hash(input.challenge)))
          .for("update");
        if (!challenge) return { kind: "expired" as const };
        const factor = await checkSecondFactor(
          tx,
          crypt,
          challenge.userId,
          input.code,
        );
        if (factor) {
          await tx
            .delete(schema.signInChallenges)
            .where(eq(schema.signInChallenges.tokenHash, challenge.tokenHash));
          return { kind: "ok" as const, userId: challenge.userId, factor };
        }
        await audit(c, challenge.userId, "auth.second_factor.failed");
        if (challenge.attempts + 1 >= challengeAttempts) {
          await tx
            .delete(schema.signInChallenges)
            .where(eq(schema.signInChallenges.tokenHash, challenge.tokenHash));
          return { kind: "expired" as const };
        }
        await tx
          .update(schema.signInChallenges)
          .set({ attempts: challenge.attempts + 1 })
          .where(eq(schema.signInChallenges.tokenHash, challenge.tokenHash));
        return { kind: "invalid" as const };
      });
      if (result.kind === "expired") {
        res
          .status(401)
          .json({ error: "Sign-in expired. Enter your password again." });
        return;
      }
      if (result.kind === "invalid") {
        res.status(401).json({ error: "That code is not valid. Try again." });
        return;
      }
      res.json({
        csrf: await issueSession(
          db,
          res,
          env,
          cookie,
          result.userId,
          "password",
          result.factor,
        ),
      });
    },
  );
  const allowed = new Set(
    (env.ADMIN_GITHUB_IDS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );
  router.get(
    "/github/start",
    databaseRateLimit(db, "oauth", 30),
    async (_req, res) => {
      if (!oauthConfigured(env)) {
        res.status(404).json({ error: "GitHub sign-in is not configured" });
        return;
      }
      const state = token(),
        verifier = token() + token(),
        challenge = createHash("sha256").update(verifier).digest("base64url");
      await db.orm.insert(schema.oauthStates).values({
        stateHash: hash(state),
        verifier,
        expiresAt: sql`now() + interval '10 minutes'`,
      });
      // The state is bound to this browser so another site cannot complete a login for it.
      res.cookie("ci_oauth_state", state, {
        httpOnly: true,
        secure: cookie.secure,
        sameSite: "lax",
        path: "/api/v1/auth/github",
        maxAge: 600000,
      });
      const url = new URL("https://github.com/login/oauth/authorize");
      url.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID!);
      url.searchParams.set(
        "redirect_uri",
        new URL("/api/v1/auth/github/callback", env.API_URL).href,
      );
      url.searchParams.set("state", state);
      url.searchParams.set("allow_signup", "false");
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      res.redirect(302, url.href);
    },
  );
  router.get(
    "/github/callback",
    databaseRateLimit(db, "oauth", 30),
    async (req, res) => {
      const app = env.APP_URL ?? origins[0];
      const fail = (reason: string) =>
        res.redirect(302, new URL(`/?login=${reason}`, app).href);
      if (!oauthConfigured(env)) {
        fail("unavailable");
        return;
      }
      const input = z
        .object({
          code: z.string().min(1).max(200),
          state: z.string().min(20).max(100),
        })
        .safeParse(req.query);
      const bound = req.cookies?.ci_oauth_state;
      res.clearCookie("ci_oauth_state", { path: "/api/v1/auth/github" });
      if (!input.success || bound !== input.data.state) {
        fail("invalid");
        return;
      }
      // Single use: the state row is consumed atomically.
      const [row] = await db.orm
        .delete(schema.oauthStates)
        .where(
          and(
            eq(schema.oauthStates.stateHash, hash(input.data.state)),
            gt(schema.oauthStates.expiresAt, sql`now()`),
          ),
        )
        .returning({ verifier: schema.oauthStates.verifier });
      if (!row) {
        fail("expired");
        return;
      }
      const exchange = await fetch(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            client_id: env.GITHUB_OAUTH_CLIENT_ID,
            client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
            code: input.data.code,
            code_verifier: row.verifier,
            redirect_uri: new URL("/api/v1/auth/github/callback", env.API_URL)
              .href,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        },
      ).catch(() => null);
      const grant = exchange?.ok
        ? ((await exchange.json()) as { access_token?: string })
        : null;
      if (!grant?.access_token) {
        fail("rejected");
        return;
      }
      const profile = await fetch("https://api.github.com/user", {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${grant.access_token}`,
          "User-Agent": "self-hosted-ci",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      }).catch(() => null);
      const account = profile?.ok
        ? ((await profile.json()) as { id?: number })
        : null;
      // Authorization is by immutable numeric account ID, never by mutable login name.
      if (!account?.id || !allowed.has(String(account.id))) {
        if (
          account?.id &&
          (await issueOperatorSession(db, res, env, cookie.secure, account.id))
        ) {
          res.clearCookie(cookie.name, {
            httpOnly: true,
            secure: cookie.secure,
            sameSite: cookie.sameSite,
            path: "/",
          });
          res.redirect(302, new URL("/", app).href);
          return;
        }
        await transaction(db, (c) =>
          audit(c, "anonymous", "auth.login.failed", undefined, {
            method: "github",
            reason: "not allowlisted",
          }),
        );
        fail("denied");
        return;
      }
      const githubId = account.id;
      const user = await transaction(db, async (_c, tx) => {
        const linked = await tx.query.users.findFirst({
          columns: { id: true },
          where: eq(schema.users.githubId, githubId),
        });
        if (linked) return linked;
        // Single-administrator platform: link the allowlisted account to the initialized administrator.
        const first = tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(isNull(schema.users.githubId))
          .orderBy(schema.users.createdAt)
          .limit(1);
        const [updated] = await tx
          .update(schema.users)
          .set({ githubId })
          .where(eq(schema.users.id, sql`(${first})`))
          .returning({ id: schema.users.id });
        return updated;
      });
      if (!user) {
        fail("uninitialized");
        return;
      }
      await issueSession(db, res, env, cookie, user.id, "github");
      res.redirect(302, new URL("/", app).href);
    },
  );
  return router;
}
/** Session routes behind administrator authentication and CSRF checks. */
export function sessionRoutes(
  db: DB,
  env: Environment,
  cookie: SessionCookie,
): express.Router {
  const router = express.Router();
  const crypt = cipher(env.COMMAND_ENCRYPTION_KEY);
  const codeLimit = databaseRateLimit(db, "second-factor", 20);
  sessionPasskeyRoutes(router, db, env, cookie);
  router.get("/auth/session", async (req, res) => {
    const session = res.locals.session;
    const user = await db.orm.query.users.findFirst({
      columns: { totpEnabledAt: true },
      where: eq(schema.users.id, session.userId),
    });
    const csrf = csrfToken(
      req.cookies[cookie.name],
      env.COMMAND_ENCRYPTION_KEY,
    );
    if (hash(csrf) !== session.csrfHash)
      await db.orm
        .update(schema.sessions)
        .set({ csrfHash: hash(csrf) })
        .where(eq(schema.sessions.tokenHash, session.tokenHash));
    const passkey =
      cookie.secure &&
      passkeySettings(env) &&
      (await db.orm.query.passkeys.findFirst({
        columns: { id: true },
        where: eq(schema.passkeys.userId, session.userId),
      }));
    res.json({
      userId: session.userId,
      csrf,
      expiresAt: session.expiresAt,
      authenticatedAt: session.authenticatedAt,
      method: session.method,
      recentAuthSeconds: env.RECENT_AUTH_SECONDS,
      twoStep: !!user?.totpEnabledAt,
      ...(passkey && { passkey: true }),
    });
  });
  router.post(
    "/auth/reauthenticate",
    databaseRateLimit(db, "reauth", 10),
    async (req, res) => {
      const input = z
        .strictObject({
          password: z.string().min(1).max(256),
          code: codeInput.optional(),
        })
        .parse(req.body);
      const user = await db.orm.query.users.findFirst({
        columns: { id: true, passwordHash: true, totpEnabledAt: true },
        where: eq(schema.users.id, res.locals.session.userId),
      });
      if (
        !user ||
        !(await verifyPassword(input.password, user.passwordHash ?? dummyHash))
      ) {
        await transaction(db, (c) =>
          audit(c, res.locals.session.userId, "auth.reauthenticate.failed"),
        );
        throw new HttpError(401, "Password confirmation failed");
      }
      if (user.totpEnabledAt) {
        const factor = input.code
          ? await transaction(db, (_c, tx) =>
              checkSecondFactor(tx, crypt, user.id, input.code!),
            )
          : null;
        if (!factor) {
          await transaction(db, (c) =>
            audit(c, user.id, "auth.second_factor.failed", undefined, {
              during: "reauthenticate",
            }),
          );
          res.status(401).json({
            error: input.code
              ? "That code is not valid. Try again."
              : "Enter the code from your authenticator app",
            secondFactor: true,
          });
          return;
        }
      }
      await transaction(db, async (c, tx) => {
        await tx
          .update(schema.sessions)
          .set({ authenticatedAt: sql`now()` })
          .where(eq(schema.sessions.tokenHash, res.locals.session.tokenHash));
        await audit(c, user.id, "auth.reauthenticated");
      });
      res.json({ ok: true });
    },
  );
  router.post("/auth/logout", async (_req, res) => {
    await db.orm
      .delete(schema.sessions)
      .where(eq(schema.sessions.tokenHash, res.locals.session.tokenHash));
    res.clearCookie(cookie.name, {
      httpOnly: true,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
      path: "/",
    });
    res.sendStatus(204);
  });
  router.get("/auth/sessions", async (_req, res) => {
    const { userId, tokenHash } = res.locals.session;
    // Only a short prefix of the token hash is exposed as an identifier.
    const items = await db.orm
      .select({
        id: sql<string>`left(${schema.sessions.tokenHash}, 12)`,
        method: schema.sessions.method,
        authenticated_at: schema.sessions.authenticatedAt,
        expires_at: schema.sessions.expiresAt,
        current: sql<boolean>`${schema.sessions.tokenHash} = ${tokenHash}`,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.userId, userId),
          gt(schema.sessions.expiresAt, sql`now()`),
        ),
      )
      .orderBy(desc(schema.sessions.authenticatedAt));
    res.json({ items });
  });
  router.get("/auth/two-step", async (_req, res) => {
    const { userId } = res.locals.session;
    const user = await db.orm.query.users.findFirst({
      columns: { totpEnabledAt: true },
      where: eq(schema.users.id, userId),
    });
    res.json({
      enabled: !!user?.totpEnabledAt,
      enabledAt: user?.totpEnabledAt ?? null,
      recoveryCodesRemaining: user?.totpEnabledAt
        ? await remainingRecoveryCodes(db.orm, userId)
        : 0,
    });
  });
  // Starting setup stores a pending secret; nothing changes for sign-in until it is confirmed.
  router.post("/auth/two-step/setup", recentAuth(env), async (_req, res) => {
    const { userId } = res.locals.session;
    const user = await db.orm.query.users.findFirst({
      columns: { email: true, totpEnabledAt: true },
      where: eq(schema.users.id, userId),
    });
    if (!user) throw new HttpError(404, "Account not found");
    if (user.totpEnabledAt)
      throw conflict("Two-step sign-in is already on. Turn it off first.");
    const secret = newSecret();
    await db.orm
      .update(schema.users)
      .set({ totpPendingSecret: crypt.seal(secret) })
      .where(eq(schema.users.id, userId));
    res.json({ secret, uri: otpauthUri(secret, user.email) });
  });
  router.post(
    "/auth/two-step/enable",
    recentAuth(env),
    codeLimit,
    async (req, res) => {
      const { userId, tokenHash } = res.locals.session;
      const input = z.strictObject({ code: codeInput }).parse(req.body);
      const codes = await transaction(db, async (c, tx) => {
        const [user] = await tx
          .select({
            pending: schema.users.totpPendingSecret,
            enabledAt: schema.users.totpEnabledAt,
          })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .for("update");
        if (user?.enabledAt) throw conflict("Two-step sign-in is already on");
        if (!user?.pending)
          throw new HttpError(400, "Start setup again to get a new key");
        const step = verify(String(crypt.open(user.pending)), input.code, null);
        if (step === null)
          throw new HttpError(
            400,
            "That code is not valid. Check the time on your device and try again.",
          );
        await tx
          .update(schema.users)
          .set({
            totpSecret: user.pending,
            totpPendingSecret: null,
            totpEnabledAt: sql`now()`,
            totpLastStep: step,
          })
          .where(eq(schema.users.id, userId));
        // Other browsers signed in with the password alone must sign in again.
        await tx
          .delete(schema.sessions)
          .where(
            and(
              eq(schema.sessions.userId, userId),
              sql`${schema.sessions.tokenHash} <> ${tokenHash}`,
            ),
          );
        const codes = await replaceRecoveryCodes(tx, userId);
        await audit(c, userId, "auth.two_step.enabled");
        return codes;
      });
      res.json({ recoveryCodes: codes });
    },
  );
  router.post(
    "/auth/two-step/disable",
    recentAuth(env),
    codeLimit,
    async (req, res) => {
      const { userId } = res.locals.session;
      const input = z.strictObject({ code: codeInput }).parse(req.body);
      const done = await transaction(db, async (c, tx) => {
        if (!(await checkSecondFactor(tx, crypt, userId, input.code)))
          return false;
        await clearSecondFactor(tx, userId);
        await audit(c, userId, "auth.two_step.disabled");
        return true;
      });
      if (!done) throw new HttpError(400, "That code is not valid. Try again.");
      res.sendStatus(204);
    },
  );
  router.post(
    "/auth/two-step/recovery-codes",
    recentAuth(env),
    codeLimit,
    async (req, res) => {
      const { userId } = res.locals.session;
      const input = z.strictObject({ code: codeInput }).parse(req.body);
      const codes = await transaction(db, async (c, tx) => {
        if (!(await checkSecondFactor(tx, crypt, userId, input.code)))
          return null;
        const codes = await replaceRecoveryCodes(tx, userId);
        await audit(c, userId, "auth.two_step.recovery_codes_replaced");
        return codes;
      });
      if (!codes)
        throw new HttpError(400, "That code is not valid. Try again.");
      res.json({ recoveryCodes: codes });
    },
  );
  router.post("/auth/revoke-sessions", recentAuth(env), async (_req, res) => {
    await transaction(db, async (c, tx) => {
      await tx
        .delete(schema.sessions)
        .where(eq(schema.sessions.userId, res.locals.session.userId));
      await audit(c, res.locals.session.userId, "auth.sessions.revoked");
    });
    res.sendStatus(204);
  });
  return router;
}
