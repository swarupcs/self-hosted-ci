import type { PoolClient } from "pg";
import { z } from "zod";
import { audit } from "./queue.js";
import { notifyQueue } from "./queue-signals.js";
import {
  invalidateRepositoryExecution,
  lockRepositoryPolicy,
  repositorySecurityInvalidated,
} from "./repository-policy.js";

const repositoryId = z.object({ id: z.number().int().positive() });
const repositoryEvent = z.object({
  action: z.string(),
  installation: repositoryId,
  repository: repositoryId.optional(),
  repositories_removed: z.array(repositoryId).optional(),
});
const identityActions = new Set([
  "publicized",
  "privatized",
  "transferred",
  "archived",
  "deleted",
  "unarchived",
  "renamed",
  "edited",
]);

export async function invalidateGitHubRepositoryFacts(
  c: PoolClient,
  event: string,
  raw: Buffer,
  installationId: number,
  deliveryId: string,
) {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  const parsed = repositoryEvent.safeParse(body);
  if (!parsed.success || parsed.data.installation.id !== installationId) return;
  const { action, repository, repositories_removed } = parsed.data;
  await lockRepositoryPolicy(c);
  await c.query(
    `INSERT INTO github_sync_state(key,value) VALUES('repository-events','1')
     ON CONFLICT(key) DO UPDATE SET value=to_jsonb((github_sync_state.value #>> '{}')::bigint+1),updated_at=now()`,
  );
  await c.query("DELETE FROM github_sync_state WHERE key='discovery'");
  const all =
    event === "installation" && ["deleted", "suspend"].includes(action);
  const securitySensitive =
    event === "repository" &&
    identityActions.has(action) &&
    !["edited", "renamed", "unarchived"].includes(action);
  const ids =
    event === "installation_repositories"
      ? (repositories_removed ?? []).map(({ id }) => id)
      : securitySensitive && repository
        ? [repository.id]
        : [];
  if (all || ids.length) {
    const affected = await c.query(
      `UPDATE repositories SET eligible=false,
          metadata=metadata || '{"visibilityPending":true,"policyEligible":false}'::jsonb,
          policy=(policy - 'publicTrust') || '{"trusted":false,"enabled":false}'::jsonb,
          updated_at=now(),next_poll_at=now()
        WHERE ($1 OR id=ANY($2::bigint[]))
        RETURNING id,metadata->>'visibility' AS visibility`,
      [all, ids],
    );
    for (const row of affected.rows) {
      await invalidateRepositoryExecution(
        c,
        Number(row.id),
        repositorySecurityInvalidated,
        deliveryId,
      );
      await audit(
        c,
        "github",
        "repository.identity.invalidated",
        String(row.id),
        {
          event,
          action,
          previousVisibility: row.visibility,
          deliveryId,
        },
      );
    }
  }
  await notifyQueue(c, "inventory");
}
