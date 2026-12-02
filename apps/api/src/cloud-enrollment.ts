import { transaction, type DB } from "@self-hosted-ci/database";
import { z } from "zod";
import { audit } from "./queue.js";
import { hash, token } from "./crypto.js";
import type { Environment } from "./config.js";
import {
  matchesEnrollmentKey,
  probeSshEnrollment,
  sshApproval,
  submitSshEnrollment,
} from "./enrollment-ssh.js";
import {
  resolveCloudEnrollmentTarget,
  tryLockCloudWorkers,
} from "./cloud-workers.js";

import { managedEnrollmentKey } from "./worker-enrollment.js";
const enrollment = z.object({
  state: z.enum([
    "submitted",
    "awaiting-heartbeat",
    "failed",
    "completed",
    "expired",
  ]),
  deadline: z.iso.datetime(),
});
type Enrollment = z.infer<typeof enrollment>;

export async function reconcileManagedEnrollment(
  db: DB,
  env: Environment,
  transport = fetch,
  submit = submitSshEnrollment,
  validateKey = matchesEnrollmentKey,
  signal?: AbortSignal,
  probe = probeSshEnrollment,
) {
  if (!env.CI_LINODE_ENROLLMENT_SSH || signal?.aborted) return;
  const review = sshApproval.parse(JSON.parse(env.CI_LINODE_ENROLLMENT_SSH));
  const key = managedEnrollmentKey + review.workerId;
  const claimed = await transaction(db, async (c) => {
    if (!(await tryLockCloudWorkers(c))) return;
    const row = (
      await c.query(
        `SELECT s.state,s.credential_hash IS NOT NULL AS enrolled,s.heartbeat_at,e.value FROM servers s
       LEFT JOIN scheduler_state e ON e.key=$2 WHERE s.id=$1 FOR UPDATE OF s`,
        [review.workerId, key],
      )
    ).rows[0];
    if (!row || ["revoked", "decommissioned"].includes(row.state)) return;
    const previous = enrollment.safeParse(row.value).data;
    if (row.value != null && !previous) return;
    if (previous) {
      const state: Enrollment["state"] =
        row.enrolled && row.heartbeat_at
          ? "completed"
          : ["submitted", "awaiting-heartbeat"].includes(previous.state) &&
              Date.now() >= Date.parse(previous.deadline)
            ? "expired"
            : previous.state;
      if (state !== previous.state) {
        await c.query(
          "UPDATE scheduler_state SET value=$2,updated_at=now() WHERE key=$1",
          [key, { ...previous, state }],
        );
        await audit(
          c,
          "scheduler",
          "cloud.worker.enrollment-" + state,
          review.workerId,
        );
      }
      // Partial installs and lost SSH responses require deliberate recovery.
      return;
    }
    if (!(await validateKey(review))) return;
    const target = await resolveCloudEnrollmentTarget(
      c,
      env,
      review,
      transport,
    );
    if (!target || signal?.aborted) return;
    if (
      "hostCaKey" in target &&
      !(await probe(target, signal).catch(() => false))
    )
      return;
    if (signal?.aborted) return;
    const secret = token();
    await c.query(
      "UPDATE server_enrollment_tokens SET used_at=now() WHERE server_id=$1 AND used_at IS NULL",
      [review.workerId],
    );
    const inserted = (
      await c.query<{ expires_at: Date }>(
        `INSERT INTO server_enrollment_tokens(token_hash,server_id,expires_at)
       VALUES($1,$2,now()+interval '15 minutes') RETURNING expires_at`,
        [hash(secret), review.workerId],
      )
    ).rows[0]!;
    await c.query("INSERT INTO scheduler_state(key,value) VALUES($1,$2)", [
      key,
      { state: "submitted", deadline: inserted.expires_at.toISOString() },
    ]);
    await audit(
      c,
      "scheduler",
      "cloud.worker.enrollment-submitted",
      review.workerId,
      { instanceId: target.instanceId },
    );
    return { target, secret };
  });
  if (!claimed) return;
  const accepted = await submit(claimed.target, claimed.secret, signal).catch(
    () => false,
  );
  await transaction(db, async (c) => {
    await c.query(
      "UPDATE scheduler_state SET value=jsonb_set(value,'{state}',to_jsonb($2::text)),updated_at=now() WHERE key=$1 AND value->>'state'='submitted'",
      [key, accepted ? "awaiting-heartbeat" : "failed"],
    );
    if (!accepted) {
      await c.query(
        "UPDATE server_enrollment_tokens SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL",
        [hash(claimed.secret)],
      );
      await audit(
        c,
        "scheduler",
        "cloud.worker.enrollment-failed",
        review.workerId,
      );
    }
  });
}
