# CI operations insights

- [x] Branch from the merged VPS and repository-management work.
- [x] Add capacity forecasts and profile demand attribution.
- [x] Add worker reliability scorecards.
- [ ] Add a durable drift review inbox with exact diffs and reviewed fix drafts.
- [ ] Add repository-scoped operator roles with server-side permissions.
- [ ] Validate the rollout and document the limits.

This change extends the reporting, audit, and authorization boundaries in the platform. Forecasts and scorecards are advisory. Repository writes require existing migration safeguards and explicit administrator confirmation. Earlier deployments keep their current administrator access.

Publish changes after each milestone and keep the pull request in draft for review.

## Worker forecasts and scorecards

Open **Scheduling → Worker forecasts and reliability**. Forecasts fit seven days of completed hourly means to each server's configured CPU and memory ceilings and disk floor. They need 24 sufficiently recent samples and only show crossings within seven days. Profile demand uses the reserved CPU, memory and disk integrated over the allocation lifetime. Shared host utilization can come from other services.

Scorecards compare per-worker queue-to-start time for confirmed GitHub assignments, failed provisioning observed before startup, and measured pressure episodes. A recovery estimate requires both a preceding healthy observation and a subsequent healthy observation without a telemetry gap. Small samples suppress p95 rather than extrapolating a percentile.
