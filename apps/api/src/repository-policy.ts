import { eq } from "drizzle-orm";
import { ormFor, schema } from "@self-hosted-ci/database";
import {
  policySchema,
  repositorySettingsSchema,
  type RepositorySettings,
} from "@self-hosted-ci/shared";
import type { PoolClient } from "pg";
import { audit } from "./queue.js";
import { notifyQueue } from "./queue-signals.js";

export const repositorySettingsKey = "repository-policy";
export const defaultRepositorySettings = repositorySettingsSchema.parse({});
const publicBoundary =
  "GitHub repository JIT runners cannot be bound to an approved public workflow job";
const legacyPublicReason = "Public repositories are rejected";

export type PolicyRepository = {
  id: number;
  eligible: boolean;
  policy: unknown;
  metadata: Record<string, unknown>;
};

// Both the scheduler and command gateway apply the private-only admission fence.
export const privateAdmission = `r.eligible
  AND coalesce(r.metadata->>'visibility', 'private') = 'private'
  AND coalesce(r.metadata->>'private', 'true') = 'true'
  AND coalesce(r.metadata->>'installed', 'true') = 'true'
  AND NOT (r.metadata ? 'visibilityPending')`;

export const runAfterRepositoryReview = `(
  r.metadata->>'trustInvalidatedAt' IS NULL OR
  wr.metadata->>'created_at' IS NOT NULL AND
  (wr.metadata->>'created_at')::timestamptz > (r.metadata->>'trustInvalidatedAt')::timestamptz
)`;

export const privateRunAfterReview = `${privateAdmission} AND wr.head_repo_id=r.id AND ${runAfterRepositoryReview}`;

export function observedVisibility({ metadata, eligible }: PolicyRepository) {
  if (metadata.visibility === "internal" || metadata.visibility === "unknown")
    return metadata.visibility;
  if (metadata.visibility === "public" || metadata.private === false)
    return "public";
  if (
    metadata.visibility === "private" ||
    metadata.private === true ||
    (metadata.visibility === undefined && eligible)
  )
    return "private";
  return "unknown";
}

function identityReasons(repo: PolicyRepository) {
  const input = repo.metadata.identityReasons ?? repo.metadata.eligibility;
  const reasons = Array.isArray(input)
    ? input.filter(
        (reason): reason is string =>
          typeof reason === "string" && reason !== legacyPublicReason,
      )
    : [];
  if (repo.metadata.installed === false)
    reasons.push("GitHub App installation access is unavailable");
  if (repo.metadata.visibilityPending)
    reasons.push(
      "GitHub repository identity or visibility is awaiting verification",
    );
  return reasons;
}

export function effectiveRepositoryPolicy(
  repo: PolicyRepository,
  settings = defaultRepositorySettings,
  workflowId?: number,
) {
  const visibility = observedVisibility(repo);
  const parsed = policySchema.safeParse(repo.policy);
  const policy = parsed.data;
  const override = policy?.eligibilityOverride ?? "inherit";
  const visibilityEligible =
    (visibility === "private" || visibility === "public") &&
    override !== "deny" &&
    ((override === "allow" && settings.allowRepositoryOverrides) ||
      settings.visibilityPolicy === "private-and-public" ||
      settings.visibilityPolicy === visibility + "-only");
  const reasons = identityReasons(repo);
  if (visibility === "internal" || visibility === "unknown")
    reasons.push("Repository visibility does not permit self-hosted execution");
  if (!visibilityEligible && reasons.length === 0)
    reasons.push(
      override === "deny"
        ? "Repository eligibility was explicitly denied"
        : "Repository is excluded by the visibility policy",
    );
  if (visibility === "public" && !settings.allowPublicSelfHostedExecution)
    reasons.push("Public self-hosted execution is disabled in Settings");
  const eligible = reasons.length === 0;
  const workflow = workflowId && policy?.workflowRouting?.[workflowId];
  const repository = policy?.runnerRouting;
  const desiredRunner =
    (settings.allowRepositoryOverrides &&
      workflow &&
      workflow !== "default" &&
      workflow) ||
    (settings.allowRepositoryOverrides &&
      repository &&
      repository !== "default" &&
      repository) ||
    (visibility === "private"
      ? settings.privateDefaultRunner
      : settings.publicDefaultRunner);
  const preferenceSource =
    settings.allowRepositoryOverrides && workflow && workflow !== "default"
      ? "workflow"
      : settings.allowRepositoryOverrides &&
          repository &&
          repository !== "default"
        ? "repository"
        : "global";
  const trusted =
    visibility === "public"
      ? !!policy?.publicTrust &&
        (!workflowId || policy.publicTrust.workflows.includes(workflowId))
      : visibility === "private" && !!policy?.trusted;
  if (!parsed.success) reasons.push("Repository policy is invalid");
  if (!trusted)
    reasons.push(
      visibility === "public" && workflowId && policy?.publicTrust
        ? "Workflow is outside the approved public trust policy"
        : "Repository requires explicit trust approval",
    );
  if (visibility === "public") reasons.push(publicBoundary);
  if (visibility === "private" && !policy?.enabled)
    reasons.push("Self-hosted CI is disabled for this repository");
  if (policy?.paused) reasons.push("Repository scheduling is paused");
  const effectiveRunner =
    desiredRunner === "self-hosted" && reasons.length > 0
      ? "blocked"
      : desiredRunner;
  return {
    repositoryId: repo.id,
    visibility,
    visibilityEligible,
    eligible,
    trusted,
    desiredRunner,
    effectiveRunner,
    decisionSource:
      effectiveRunner === "blocked" ? "security-policy" : preferenceSource,
    preferenceSource,
    reasons,
    warnings: [
      ...(visibility === "public" ? [publicBoundary] : []),
      ...(!settings.allowRepositoryOverrides && override === "allow"
        ? ["The repository allow override is disabled globally"]
        : []),
    ],
    override,
    publicTrust: policy?.publicTrust ?? null,
    publicExecutionSupported: false as const,
    admissionEligible: eligible && visibility === "private",
  };
}

export async function lockRepositoryPolicy(c: PoolClient) {
  await c.query("SELECT pg_advisory_xact_lock(192734,12)");
}

export async function readRepositorySettings(orm: ReturnType<typeof ormFor>) {
  const row = await orm.query.systemSettings.findFirst({
    where: eq(schema.systemSettings.key, repositorySettingsKey),
  });
  return row
    ? repositorySettingsSchema.parse(row.value)
    : defaultRepositorySettings;
}

export function materializePolicy(
  repo: PolicyRepository,
  settings: RepositorySettings,
) {
  const visibility = observedVisibility(repo);
  const metadata = {
    ...repo.metadata,
    visibility,
    identityReasons: identityReasons(repo).filter(
      (reason) =>
        reason !== "GitHub App installation access is unavailable" &&
        reason !==
          "GitHub repository identity or visibility is awaiting verification",
    ),
  };
  const effective = effectiveRepositoryPolicy({ ...repo, metadata }, settings);
  return {
    eligible: effective.admissionEligible,
    metadata: {
      ...metadata,
      policyEligible: effective.eligible,
      eligibility:
        effective.eligible && effective.visibility === "private"
          ? []
          : effective.reasons,
      defaultRunner:
        visibility === "private"
          ? settings.privateDefaultRunner
          : settings.publicDefaultRunner,
      routingOverridesAllowed: settings.allowRepositoryOverrides,
    },
  };
}

/** Invalidate private credentials and mark only this repository's runners for cleanup. */
export async function invalidateRepositoryExecution(
  c: PoolClient,
  repoId: number,
  reason: string,
  correlationId?: string,
) {
  await c.query(
    `UPDATE repositories SET metadata=jsonb_set(metadata,'{trustInvalidatedAt}',to_jsonb(clock_timestamp()))
      WHERE id=$1`,
    [repoId],
  );
  await c.query(
    "UPDATE build_cache_namespaces SET enabled=false,writable=false WHERE repo_id=$1",
    [repoId],
  );
  await c.query(
    `UPDATE agent_commands cmd SET expires_at=now(),payload=''
      FROM runner_instances ri WHERE ri.repo_id=$1 AND ri.name=cmd.runner_name
        AND cmd.type='PROVISION_RUNNER' AND cmd.state IN ('pending','delivered')`,
    [repoId],
  );
  await c.query("DELETE FROM github_job_hints WHERE repo_id=$1", [repoId]);
  const queued = await c.query(
    `INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable)
      SELECT id,$2,true FROM jobs WHERE repo_id=$1 AND status='queued'
      ON CONFLICT(job_id) DO UPDATE SET reason=excluded.reason,unschedulable=true,
        server_id=NULL,updated_at=now()`,
    [repoId, reason],
  );
  const affected = await c.query(
    `UPDATE runner_instances SET failure_reason=$2
      WHERE repo_id=$1 AND state NOT IN ('destroyed','failed','cleanup_pending','terminating')
      RETURNING name`,
    [repoId, reason],
  );
  await audit(
    c,
    "controller",
    "repository.execution.invalidated",
    String(repoId),
    {
      reason,
      correlationId,
      queuedJobs: queued.rowCount,
      runners: affected.rows.map(({ name }) => name),
    },
  );
  await notifyQueue(c, "scheduler");
}

export const repositorySecurityInvalidated =
  "Repository security authorization was invalidated";
