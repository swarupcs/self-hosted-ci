import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { schema, type DB } from "@self-hosted-ci/database";
import type { Request, Response, NextFunction } from "express";
import { hash } from "./crypto.js";
export function csrfToken(session: string, key: string) {
  return createHmac("sha256", key)
    .update("csrf:" + session)
    .digest("base64url");
}
export function verifyWebhook(body: Buffer, signature: string, secret: string) {
  const expected =
    "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return (
    expected.length === signature.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  );
}
export function databaseRateLimit(db: DB, scope: string, maximum: number) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = hash(scope + ":" + (req.ip ?? "unknown"));
      const limits = schema.authenticationLimits;
      // One atomic upsert per attempt, so limits hold across API replicas.
      const [row] = await db.orm
        .insert(limits)
        .values({
          key,
          attempts: 1,
          resetAt: sql`now() + interval '15 minutes'`,
        })
        .onConflictDoUpdate({
          target: limits.key,
          set: {
            attempts: sql`CASE WHEN ${limits.resetAt} < now() THEN 1 ELSE ${limits.attempts} + 1 END`,
            resetAt: sql`CASE WHEN ${limits.resetAt} < now() THEN now() + interval '15 minutes' ELSE ${limits.resetAt} END`,
          },
        })
        .returning({ attempts: limits.attempts, resetAt: limits.resetAt });
      if (!row) throw new Error("Rate limit row missing");
      if (row.attempts > maximum) {
        res.setHeader(
          "Retry-After",
          String(
            Math.max(1, Math.ceil((row.resetAt.getTime() - Date.now()) / 1000)),
          ),
        );
        res.status(429).json({ error: "Too many attempts; try again later" });
        return;
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}
