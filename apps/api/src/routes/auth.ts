import express from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { transaction, type DB } from "@self-hosted-ci/database";
import { hash, token, verifyPassword } from "../crypto.js";
import { csrfToken, databaseRateLimit } from "../auth.js";
import { audit } from "../queue.js";
import { oauthConfigured, type Environment } from "../config.js";
import { HttpError } from "../errors.js";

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
  method: "password" | "github",
) {
  const session = token(),
    csrf = csrfToken(session, env.COMMAND_ENCRYPTION_KEY);
  await transaction(db, async (c) => {
    await c.query(
      "INSERT INTO sessions(token_hash,user_id,csrf_hash,expires_at,method) VALUES($1,$2,$3,now()+interval '12 hours',$4)",
      [hash(session), userId, hash(csrf), method],
    );
    await audit(c, userId, "auth.login", undefined, { method });
  });
  res.cookie(cookie.name, session, {
    httpOnly: true,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    path: "/",
    maxAge: 12 * 3600000,
  });
  return csrf;
}
/** Requires a password or GitHub sign-in within RECENT_AUTH_SECONDS for sensitive operations. */
export function recentAuth(env: Environment): express.RequestHandler {
  return (_req, res, next) => {
    const at = new Date(res.locals.session.authenticated_at).getTime();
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
  const loginLimit = databaseRateLimit(db, "login", 10);
  router.get("/providers", (_req, res) =>
    res.json({ password: true, github: oauthConfigured(env) }),
  );
  router.post("/login", loginLimit, async (req, res) => {
    if (!origins.includes(req.get("origin") ?? "")) {
      res.status(403).json({ error: "Origin required" });
      return;
    }
    const input = z
      .strictObject({ email: z.email(), password: z.string().min(1).max(256) })
      .parse(req.body);
    const user = (
      await db.pool.query("SELECT * FROM users WHERE email=$1", [
        input.email.toLowerCase(),
      ])
    ).rows[0];
    // Perform the expensive hash even for an unknown account.
    const valid = await verifyPassword(
      input.password,
      user?.password_hash ?? dummyHash,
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
    res.json({
      csrf: await issueSession(db, res, env, cookie, user.id, "password"),
    });
  });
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
      await db.pool.query(
        "INSERT INTO oauth_states(state_hash,verifier,expires_at) VALUES($1,$2,now()+interval '10 minutes')",
        [hash(state), verifier],
      );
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
      const row = (
        await db.pool.query(
          "DELETE FROM oauth_states WHERE state_hash=$1 AND expires_at>now() RETURNING verifier",
          [hash(input.data.state)],
        )
      ).rows[0];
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
        await transaction(db, (c) =>
          audit(c, "anonymous", "auth.login.failed", undefined, {
            method: "github",
            reason: "not allowlisted",
          }),
        );
        fail("denied");
        return;
      }
      const user = await transaction(db, async (c) => {
        const linked = (
          await c.query("SELECT id FROM users WHERE github_id=$1", [account.id])
        ).rows[0];
        if (linked) return linked;
        // Single-administrator platform: link the allowlisted account to the initialized administrator.
        return (
          await c.query(
            "UPDATE users SET github_id=$1 WHERE id=(SELECT id FROM users WHERE github_id IS NULL ORDER BY created_at LIMIT 1) RETURNING id",
            [account.id],
          )
        ).rows[0];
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
  router.get("/auth/session", async (req, res) => {
    const session = res.locals.session;
    const csrf = csrfToken(
      req.cookies[cookie.name],
      env.COMMAND_ENCRYPTION_KEY,
    );
    if (hash(csrf) !== session.csrf_hash)
      await db.pool.query(
        "UPDATE sessions SET csrf_hash=$2 WHERE token_hash=$1",
        [session.token_hash, hash(csrf)],
      );
    res.json({
      userId: session.user_id,
      csrf,
      expiresAt: session.expires_at,
      authenticatedAt: session.authenticated_at,
      method: session.method,
      recentAuthSeconds: env.RECENT_AUTH_SECONDS,
    });
  });
  router.post(
    "/auth/reauthenticate",
    databaseRateLimit(db, "reauth", 10),
    async (req, res) => {
      const input = z
        .strictObject({ password: z.string().min(1).max(256) })
        .parse(req.body);
      const user = (
        await db.pool.query("SELECT * FROM users WHERE id=$1", [
          res.locals.session.user_id,
        ])
      ).rows[0];
      if (
        !user ||
        !(await verifyPassword(input.password, user.password_hash ?? dummyHash))
      ) {
        await transaction(db, (c) =>
          audit(c, res.locals.session.user_id, "auth.reauthenticate.failed"),
        );
        throw new HttpError(401, "Password confirmation failed");
      }
      await transaction(db, async (c) => {
        await c.query(
          "UPDATE sessions SET authenticated_at=now() WHERE token_hash=$1",
          [res.locals.session.token_hash],
        );
        await audit(c, user.id, "auth.reauthenticated");
      });
      res.json({ ok: true });
    },
  );
  router.post("/auth/logout", async (_req, res) => {
    await db.pool.query("DELETE FROM sessions WHERE token_hash=$1", [
      res.locals.session.token_hash,
    ]);
    res.clearCookie(cookie.name, {
      httpOnly: true,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
      path: "/",
    });
    res.sendStatus(204);
  });
  router.get("/auth/sessions", async (_req, res) => {
    res.json({
      items: (
        await db.pool.query(
          "SELECT left(token_hash,12) AS id,method,authenticated_at,expires_at,token_hash=$2 AS current FROM sessions WHERE user_id=$1 AND expires_at>now() ORDER BY authenticated_at DESC",
          [res.locals.session.user_id, res.locals.session.token_hash],
        )
      ).rows,
    });
  });
  router.post("/auth/revoke-sessions", recentAuth(env), async (_req, res) => {
    await transaction(db, async (c) => {
      await c.query("DELETE FROM sessions WHERE user_id=$1", [
        res.locals.session.user_id,
      ]);
      await audit(c, res.locals.session.user_id, "auth.sessions.revoked");
    });
    res.sendStatus(204);
  });
  return router;
}
