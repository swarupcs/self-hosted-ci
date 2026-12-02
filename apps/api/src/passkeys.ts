import type { PoolClient } from "pg";
import type express from "express";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { ormFor, schema, transaction, type DB } from "@self-hosted-ci/database";
import { databaseRateLimit } from "./auth.js";
import type { Environment } from "./config.js";
import { hash, token } from "./crypto.js";
import { HttpError, conflict, notFound } from "./errors.js";
import { audit } from "./queue.js";
import { issueSession, recentAuth, type SessionCookie } from "./routes/auth.js";

const keyId = z.string().regex(/^[\w-]{1,1400}$/);
const browserRegistration = z.object({
  id: keyId,
  rawId: keyId,
  type: z.literal("public-key"),
  clientExtensionResults: z.object({}),
  response: z.object({
    clientDataJSON: z.string().max(4096),
    attestationObject: z.string().max(49152),
  }),
});
const browserAuthentication = browserRegistration
  .omit({ response: true })
  .extend({
    response: z.object({
      clientDataJSON: z.string().max(4096),
      authenticatorData: z.string().max(4096),
      signature: z.string().max(4096),
      userHandle: keyId.nullish().transform((value) => value ?? undefined),
    }),
  });
const cookieName = "__Host-ci_passkey";

export function passkeySettings(env: Environment) {
  if (!env.PASSKEYS_ENABLED || !env.APP_URL) return undefined;
  const url = new URL(env.APP_URL);
  if (
    url.protocol !== "https:" ||
    url.origin !== env.APP_URL.replace(/\/$/, "")
  )
    return undefined;
  return { origin: url.origin, rpID: url.hostname };
}

async function remember(db: DB, binding: string, challenge: string) {
  await db.orm
    .insert(schema.passkeyChallenges)
    .values({
      binding,
      challenge,
      expiresAt: sql`now() + interval '5 minutes'`,
    })
    .onConflictDoUpdate({
      target: schema.passkeyChallenges.binding,
      set: { challenge, expiresAt: sql`now() + interval '5 minutes'` },
    });
}

async function claim(db: DB, binding: string) {
  const [result] = await db.orm
    .delete(schema.passkeyChallenges)
    .where(
      and(
        eq(schema.passkeyChallenges.binding, binding),
        gt(schema.passkeyChallenges.expiresAt, sql`now()`),
      ),
    )
    .returning({ challenge: schema.passkeyChallenges.challenge });
  if (!result)
    throw new HttpError(401, "Passkey challenge expired. Start again.");
  return result.challenge;
}

async function verifyAssertion(
  c: PoolClient,
  assertion: z.infer<typeof browserAuthentication>,
  expectedChallenge: string,
  settings: NonNullable<ReturnType<typeof passkeySettings>>,
  expectedUser?: string,
) {
  const tx = ormFor(c);
  const { origin, rpID } = settings;
  const [credential] = await tx
    .select()
    .from(schema.passkeys)
    .where(eq(schema.passkeys.id, assertion.id))
    .for("update");
  if (
    !credential ||
    (expectedUser !== undefined && credential.userId !== expectedUser) ||
    (assertion.response.userHandle != null
      ? assertion.response.userHandle !==
        Buffer.from(credential.userId).toString("base64url")
      : expectedUser === undefined)
  )
    return undefined;
  try {
    const result = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        counter: credential.counter,
        publicKey: Buffer.from(credential.publicKey, "base64url"),
      },
    });
    if (!result.verified) return undefined;
    await tx
      .update(schema.passkeys)
      .set({
        counter: result.authenticationInfo.newCounter,
        usedAt: sql`now()`,
      })
      .where(eq(schema.passkeys.id, credential.id));
    return credential.userId;
  } catch {
    await audit(c, credential.userId, "auth.passkey.failed");
    return undefined;
  }
}

export function publicPasskeyRoutes(
  router: express.Router,
  db: DB,
  env: Environment,
  cookie: SessionCookie,
) {
  const settings = passkeySettings(env);
  if (!settings || !cookie.secure) return;
  const { origin, rpID } = settings;
  const limit = databaseRateLimit(db, "passkey-login", 30);
  const cookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: cookie.sameSite,
    path: "/",
  } as const;
  const originRequired: express.RequestHandler = (req, _res, next) =>
    req.get("origin") === origin
      ? next()
      : next(new HttpError(403, "Passkey origin required"));
  router.post("/passkey/options", originRequired, limit, async (_req, res) => {
    const ticket = token();
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: "required",
      timeout: 300000,
    });
    await remember(db, hash("login:" + ticket), options.challenge);
    res.cookie(cookieName, ticket, { ...cookieOptions, maxAge: 300000 });
    res.json(options);
  });
  router.post("/passkey/verify", originRequired, limit, async (req, res) => {
    const assertion = browserAuthentication.parse(req.body);
    const ticket = z
      .string()
      .min(20)
      .max(100)
      .safeParse(req.cookies[cookieName]);
    res.clearCookie(cookieName, cookieOptions);
    if (!ticket.success)
      throw new HttpError(401, "Start passkey sign-in again");
    const expectedChallenge = await claim(db, hash("login:" + ticket.data));
    const userId = await transaction(db, (c) =>
      verifyAssertion(c, assertion, expectedChallenge, settings),
    );
    if (!userId) throw new HttpError(401, "Passkey verification failed");
    res.json({
      csrf: await issueSession(db, res, env, cookie, userId, "passkey"),
    });
  });
}

export function sessionPasskeyRoutes(
  router: express.Router,
  db: DB,
  env: Environment,
  cookie: SessionCookie,
) {
  const settings = passkeySettings(env);
  if (!settings || !cookie.secure) return;
  const { origin, rpID } = settings;
  const recent = recentAuth(env);
  const binding = (session: { tokenHash: string }) =>
    hash("registration:" + session.tokenHash);
  const originRequired: express.RequestHandler = (req, _res, next) =>
    req.get("origin") === origin
      ? next()
      : next(new HttpError(403, "Passkey origin required"));
  const reauthLimit = databaseRateLimit(db, "passkey-reauth", 30);
  const reauthBinding = (session: { tokenHash: string }) =>
    hash("reauth:" + session.tokenHash);
  router.post(
    "/auth/passkey/reauthenticate/options",
    originRequired,
    reauthLimit,
    async (_req, res) => {
      const session = res.locals.session;
      const keys = await db.orm
        .select({ id: schema.passkeys.id })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, session.userId));
      if (!keys.length)
        throw conflict("No passkey is registered for this account");
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: "required",
        timeout: 300000,
        allowCredentials: keys,
      });
      await remember(db, reauthBinding(session), options.challenge);
      res.json(options);
    },
  );
  router.post(
    "/auth/passkey/reauthenticate",
    originRequired,
    reauthLimit,
    async (req, res) => {
      const assertion = browserAuthentication.parse(req.body);
      const session = res.locals.session;
      const expected = await claim(db, reauthBinding(session));
      const accepted = await transaction(db, async (c, tx) => {
        const user = await verifyAssertion(
          c,
          assertion,
          expected,
          settings,
          session.userId,
        );
        if (!user) return false;
        const [row] = await tx
          .update(schema.sessions)
          .set({ authenticatedAt: sql`now()` })
          .where(
            and(
              eq(schema.sessions.tokenHash, session.tokenHash),
              eq(schema.sessions.userId, user),
              gt(schema.sessions.expiresAt, sql`now()`),
            ),
          )
          .returning({ user: schema.sessions.userId });
        if (!row) return false;
        await audit(c, user, "auth.reauthenticated", undefined, {
          method: "passkey",
        });
        return true;
      });
      if (!accepted) throw new HttpError(401, "Passkey confirmation failed");
      res.sendStatus(204);
    },
  );
  router.get("/auth/passkeys", async (_req, res) => {
    const keys = schema.passkeys;
    res.json({
      items: await db.orm
        .select({
          id: keys.id,
          name: keys.name,
          createdAt: keys.createdAt,
          usedAt: keys.usedAt,
        })
        .from(keys)
        .where(eq(keys.userId, res.locals.session.userId))
        .orderBy(keys.createdAt),
    });
  });
  router.post(
    "/auth/passkeys/options",
    originRequired,
    recent,
    async (_req, res) => {
      const session = res.locals.session;
      const user = await db.orm.query.users.findFirst({
        where: eq(schema.users.id, session.userId),
      });
      if (!user) throw notFound("Administrator account is unavailable");
      const keys = await db.orm
        .select({ id: schema.passkeys.id })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, user.id));
      if (keys.length >= 10)
        throw conflict("Remove an existing passkey before adding another");
      const options = await generateRegistrationOptions({
        rpName: "Self-Hosted CI",
        rpID,
        userName: user.email,
        userID: new TextEncoder().encode(user.id),
        timeout: 300000,
        attestationType: "none",
        excludeCredentials: keys,
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
      });
      await remember(db, binding(session), options.challenge);
      res.json(options);
    },
  );
  router.post("/auth/passkeys", originRequired, recent, async (req, res) => {
    const input = z
      .strictObject({
        name: z.string().trim().min(1).max(80),
        registration: browserRegistration,
      })
      .parse(req.body);
    const session = res.locals.session;
    const expectedChallenge = await claim(db, binding(session));
    const result = await verifyRegistrationResponse({
      response: input.registration,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    }).catch(() => undefined);
    if (!result?.verified || !result.registrationInfo)
      throw new HttpError(400, "Passkey registration could not be verified");
    const { credential } = result.registrationInfo;
    await transaction(db, async (c, tx) => {
      await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, session.userId))
        .for("update");
      const existing = await tx
        .select({ id: schema.passkeys.id })
        .from(schema.passkeys)
        .where(eq(schema.passkeys.userId, session.userId));
      if (existing.length >= 10) throw conflict("Maximum passkeys reached");
      const created = await tx
        .insert(schema.passkeys)
        .values({
          id: credential.id,
          userId: session.userId,
          name: input.name,
          publicKey: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
        })
        .onConflictDoNothing()
        .returning({ id: schema.passkeys.id });
      if (!created.length) throw conflict("Passkey already registered");
      await audit(c, session.userId, "auth.passkey.added", undefined, {
        name: input.name,
      });
    });
    res.sendStatus(201);
  });
  router.delete(
    "/auth/passkeys/:id",
    originRequired,
    recent,
    async (req, res) => {
      const id = keyId.parse(req.params.id);
      const user = res.locals.session.userId;
      await transaction(db, async (c, tx) => {
        const [removed] = await tx
          .delete(schema.passkeys)
          .where(
            and(eq(schema.passkeys.id, id), eq(schema.passkeys.userId, user)),
          )
          .returning({ name: schema.passkeys.name });
        if (!removed) throw notFound("Passkey not found");
        await audit(c, user, "auth.passkey.removed", undefined, {
          name: removed.name,
        });
      });
      res.sendStatus(204);
    },
  );
}
