# CI operations insights

- [x] Branch from the merged VPS and repository-management work.
- [x] Add capacity forecasts and profile demand attribution.
- [x] Add worker reliability scorecards.
- [x] Add a durable drift review inbox with exact diffs and reviewed fix drafts.
- [x] Add repository-scoped operator roles with server-side permissions.
- [ ] Validate the rollout and document the limits.

This change extends the reporting, audit, and authorization boundaries in the platform. Forecasts and scorecards are advisory. Repository writes require existing migration safeguards and explicit administrator confirmation. Earlier deployments keep their current administrator access.

Publish changes after each milestone and keep the pull request in draft for review.

## Worker forecasts and scorecards

Open **Scheduling → Worker forecasts and reliability**. Forecasts fit seven days of completed hourly means to each server's configured CPU and memory ceilings and disk floor. They need 24 sufficiently recent samples and only show crossings within seven days. Profile demand uses the reserved CPU, memory and disk integrated over the allocation lifetime. Shared host utilization can come from other services.

Scorecards compare per-worker queue-to-start time for confirmed GitHub assignments, failed provisioning observed before startup, and measured pressure episodes. A recovery estimate requires both a preceding healthy observation and a subsequent healthy observation without a telemetry gap. Small samples suppress p95 rather than extrapolating a percentile.

## Drift inbox

Open **Administration → Workflow drift**. Administrators can assign a reviewer and record disposition on each observed event. Newly observed source changes retain the two verified Git blob IDs. The inbox shows the precise observed diff and, where the current protected branch still matches, the inverse diff for a restore draft. Older events can still be assigned and reviewed. Events without both source IDs lack an exact source diff.

Opening a restore draft requires recent administrator authentication and a matching preview fingerprint. The API rechecks repository trust, identity, workflow state and branch protection, then uses the existing dedicated-branch draft publisher. The endpoint only proposes a restore of recorded source.

## Scoped operators

Apply migration `0008_operator_access` with the reviewed migration-role connection before starting the updated API. Configure the existing GitHub OAuth sign-in for administrators. Under **Administration → Operators**, grant a GitHub numeric account ID access to explicit private repository IDs. Choose read-only or permit eligible retries. Accounts in the administrator OAuth allowlist keep their current sign-in flow. Operator permissions can be updated or disabled by a recently authenticated administrator.

Operator tokens are stored separately and authenticate on the scoped API only. Operator grants are checked again during retry authorization and changes invalidate existing operator sessions. Operators can read job statuses and steps on assigned repositories. A retry requires the latest completed failure or timeout, an approved repository and branch, a same-repository workflow and GitHub App Actions write access. A durable operation prevents a second operator retry for the same workflow attempt, even if GitHub's result is ambiguous.
