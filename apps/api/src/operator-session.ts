import type { Response } from "express";
import { transaction, type DB } from "@self-hosted-ci/database";
import type { Environment } from "./config.js";
import { hash, token } from "./crypto.js";
import { audit } from "./queue.js";

export const operatorCookie = (secure: boolean) =>
  secure ? "__Host-ci_operator_session" : "ci_operator_session";
export const githubOperatorId = (env: Environment, id: string) =>
  !(env.ADMIN_GITHUB_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .includes(id);

export async function issueOperatorSession(
  db: DB,
  res: Response,
  env: Environment,
  secure: boolean,
  githubId: number,
) {
  if (
    !Number.isSafeInteger(githubId) ||
    githubId <= 0 ||
    !githubOperatorId(env, String(githubId))
  )
    return false;
  const value = token();
  const maxAge = 12 * 60 * 60_000;
  const authenticated = await transaction(db, async (c) => {
    const {
      rows: [row],
    } = await c.query(
      `INSERT INTO operator_sessions(token_hash,operator_id,expires_at)
     SELECT $1,id,now()+interval '12 hours' FROM operator_accounts WHERE github_id=$2 AND enabled RETURNING operator_id`,
      [hash(value), githubId],
    );
    if (!row) return false;
    await audit(c, "operator:" + row.operator_id, "operator.login");
    return true;
  });
  if (!authenticated) return false;
  res.cookie(operatorCookie(secure), value, {
    httpOnly: true,
    secure,
    sameSite: env.COOKIE_SAME_SITE,
    path: "/",
    maxAge,
  });
  return true;
}
