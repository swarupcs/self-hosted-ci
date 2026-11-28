import type { DB } from "@self-hosted-ci/database";
import {
  compatible,
  policySchema,
  capabilitiesSchema,
} from "@self-hosted-ci/shared";
/**
 * Read-only switch analysis: target readiness, queued workload compatibility and the
 * source workload that must drain before the target can be activated.
 */
export async function switchPreview(
  db: DB,
  id: string,
  instance = "personal-ci",
  offlineSeconds = 45,
) {
  const target = (
    await db.pool.query(
      "SELECT id,name,state,capabilities,heartbeat_at,credential_expires_at FROM servers WHERE id=$1",
      [id],
    )
  ).rows[0];
  if (!target) throw new Error("Unknown target server");
  const architecture = target.capabilities?.architecture;
  const profiles = (
    await db.pool.query(
      "SELECT * FROM runner_profiles WHERE approved AND architecture=$1",
      [architecture],
    )
  ).rows;
  const settings =
    (
      await db.pool.query(
        "SELECT value FROM system_settings WHERE key='scheduler'",
      )
    ).rows[0]?.value ?? {};
  const source = settings.activeServerId
    ? (
        await db.pool.query(
          "SELECT id,name,state,heartbeat_at,capabilities FROM servers WHERE id=$1",
          [settings.activeServerId],
        )
      ).rows[0]
    : null;
  const queued = (
    await db.pool.query(
      "SELECT j.id,j.labels,r.name,r.policy FROM jobs j JOIN repositories r ON r.id=j.repo_id WHERE j.status='queued' AND r.eligible AND (r.policy->>'trusted')::boolean AND (r.policy->>'enabled')::boolean ORDER BY j.updated_at LIMIT 500",
    )
  ).rows;
  const verifiedImages = new Set(
    (target.capabilities?.images ?? [])
      .filter((i: { verified: boolean }) => i.verified)
      .map((i: { image: string }) => i.image),
  );
  const jobs = queued.map((j) => {
    const parsed = policySchema.safeParse(j.policy);
    const matches = profiles.filter((p) =>
      compatible(j.labels, p.name, architecture, instance),
    );
    let reason: string | null = null;
    if (!parsed.success) reason = "Repository policy is invalid";
    else {
      const p = parsed.data,
        dedicated =
          p.assignment === "dedicated" ||
          (p.assignment === "global" && p.serverId);
      if (dedicated && p.serverId !== id)
        reason = "Repository is dedicated to another server";
      else if (p.assignment === "pool" && !p.serverIds.includes(id))
        reason = "Target is outside the repository server pool";
      else if (!p.architectures.includes(architecture))
        reason = "Repository architecture restriction";
      else if (!matches.length)
        reason = "No approved native profile matches workflow labels";
      else if (!matches.some((m) => verifiedImages.has(m.image)))
        reason = "Approved image is not verified on target";
    }
    return {
      id: j.id,
      repository: j.name,
      labels: j.labels,
      compatible: !reason,
      reason,
    };
  });
  const sourceWorkload = source
    ? (
        await db.pool.query(
          "SELECT count(*) FILTER (WHERE state='busy' OR (state='online' AND actual_job_id IS NOT NULL))::int AS running,count(*) FILTER (WHERE state='online' AND actual_job_id IS NULL)::int AS idle,count(*) FILTER (WHERE state IN ('registration_pending','command_pending','provisioning','starting'))::int AS provisioning,count(*) FILTER (WHERE state IN ('terminating','cleanup_pending','orphaned'))::int AS cleanup FROM runner_instances WHERE server_id=$1",
          [source.id],
        )
      ).rows[0]
    : null;
  const cap = capabilitiesSchema.safeParse(target.capabilities);
  const fresh =
    !!target.heartbeat_at &&
    Date.now() - new Date(target.heartbeat_at).getTime() <
      offlineSeconds * 1000;
  const blockers: string[] = [];
  if (!cap.success) blockers.push("No valid capability report");
  else if (!cap.data.verified)
    blockers.push("Runtime or security isolation verification failed");
  if (!fresh) blockers.push("No recent heartbeat");
  if (!["standby", "active"].includes(target.state))
    blockers.push(`Target is ${target.state}`);
  if (
    !target.credential_expires_at ||
    new Date(target.credential_expires_at).getTime() <= Date.now()
  )
    blockers.push("Agent credential is missing or expired");
  if (!profiles.length)
    blockers.push(
      `No approved runner profiles for ${architecture ?? "unknown"} architecture`,
    );
  else if (!profiles.some((p) => verifiedImages.has(p.image)))
    blockers.push("No approved runner image is verified on the target");
  return {
    target,
    source,
    sourceWorkload,
    sourceReachable:
      !source ||
      (!!source.heartbeat_at &&
        Date.now() - new Date(source.heartbeat_at).getTime() <
          offlineSeconds * 1000),
    profiles,
    jobs,
    incompatibleJobs: jobs.filter((j) => !j.compatible),
    blockers,
    canActivate: blockers.length === 0,
    truncated: queued.length === 500,
    warning:
      "Running jobs stay on the source and are never migrated. Architecture-specific or repository-pinned jobs may remain queued; review incompatible jobs before confirming.",
  };
}
