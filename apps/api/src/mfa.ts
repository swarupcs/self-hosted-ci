import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { schema, type Orm } from "@self-hosted-ci/database";
import type { cipher } from "./crypto.js";
import {
  looksLikeRecoveryCode,
  newRecoveryCodes,
  recoveryHash,
  verify,
} from "./totp.js";

type Cipher = ReturnType<typeof cipher>;
export type Factor = "totp" | "recovery";

/** Reads the sealed authenticator secret for a user, or null when two-step sign-in is off. */
export async function enabledSecret(tx: Orm, crypt: Cipher, userId: string) {
  const [user] = await tx
    .select({
      secret: schema.users.totpSecret,
      lastStep: schema.users.totpLastStep,
      enabledAt: schema.users.totpEnabledAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!user?.secret || !user.enabledAt) return null;
  return {
    secret: String(crypt.open(user.secret)),
    lastStep: user.lastStep === null ? null : Number(user.lastStep),
  };
}

/**
 * Checks an authenticator code or an unused recovery code. Acceptance is a single conditional
 * update, so two concurrent requests cannot both use the same code or time step.
 */
export async function checkSecondFactor(
  tx: Orm,
  crypt: Cipher,
  userId: string,
  input: string,
): Promise<Factor | null> {
  const enabled = await enabledSecret(tx, crypt, userId);
  if (!enabled) return null;
  if (looksLikeRecoveryCode(input)) {
    const [used] = await tx
      .update(schema.recoveryCodes)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(schema.recoveryCodes.codeHash, recoveryHash(input)),
          eq(schema.recoveryCodes.userId, userId),
          isNull(schema.recoveryCodes.usedAt),
        ),
      )
      .returning({ hash: schema.recoveryCodes.codeHash });
    return used ? "recovery" : null;
  }
  const step = verify(enabled.secret, input, enabled.lastStep);
  if (step === null) return null;
  const [accepted] = await tx
    .update(schema.users)
    .set({ totpLastStep: step })
    .where(
      and(
        eq(schema.users.id, userId),
        or(
          isNull(schema.users.totpLastStep),
          lt(schema.users.totpLastStep, step),
        ),
      ),
    )
    .returning({ id: schema.users.id });
  return accepted ? "totp" : null;
}

/** Replaces every recovery code for a user and returns the new plain codes once. */
export async function replaceRecoveryCodes(tx: Orm, userId: string) {
  const codes = newRecoveryCodes();
  await tx
    .delete(schema.recoveryCodes)
    .where(eq(schema.recoveryCodes.userId, userId));
  await tx
    .insert(schema.recoveryCodes)
    .values(codes.map((c) => ({ codeHash: recoveryHash(c), userId })));
  return codes;
}

export async function remainingRecoveryCodes(tx: Orm, userId: string) {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.recoveryCodes)
    .where(
      and(
        eq(schema.recoveryCodes.userId, userId),
        isNull(schema.recoveryCodes.usedAt),
      ),
    );
  return row?.n ?? 0;
}

/** Turns two-step sign-in off and removes every code and pending challenge for the user. */
export async function clearSecondFactor(tx: Orm, userId: string) {
  await tx
    .update(schema.users)
    .set({
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabledAt: null,
      totpLastStep: null,
    })
    .where(eq(schema.users.id, userId));
  await tx
    .delete(schema.recoveryCodes)
    .where(eq(schema.recoveryCodes.userId, userId));
  await tx
    .delete(schema.signInChallenges)
    .where(eq(schema.signInChallenges.userId, userId));
}

export const liveChallenge = (tokenHash: string) =>
  and(
    eq(schema.signInChallenges.tokenHash, tokenHash),
    gt(schema.signInChallenges.expiresAt, sql`now()`),
  );
