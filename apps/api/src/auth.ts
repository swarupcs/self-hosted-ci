import { createHmac, timingSafeEqual } from "node:crypto";
import type { DB } from "@self-hosted-ci/database";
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
      const row = (
        await db.pool.query(
          `INSERT INTO authentication_limits(key,attempts,reset_at) VALUES($1,1,now()+interval '15 minutes') ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN authentication_limits.reset_at<now() THEN 1 ELSE authentication_limits.attempts+1 END,reset_at=CASE WHEN authentication_limits.reset_at<now() THEN now()+interval '15 minutes' ELSE authentication_limits.reset_at END RETURNING attempts,reset_at`,
          [key],
        )
      ).rows[0];
      if (row.attempts > maximum) {
        res.setHeader(
          "Retry-After",
          String(
            Math.max(
              1,
              Math.ceil((new Date(row.reset_at).getTime() - Date.now()) / 1000),
            ),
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
