# CI operations insights

- [x] Branch from the merged VPS and repository-management work.
- [ ] Add capacity forecasts and profile demand attribution.
- [ ] Add worker reliability scorecards.
- [ ] Add a durable drift review inbox with exact diffs and reviewed fix drafts.
- [ ] Add repository-scoped operator roles with server-side permissions.
- [ ] Validate the rollout and document the limits.

This change extends the reporting, audit, and authorization boundaries in the platform. Forecasts and scorecards are advisory. Repository writes require existing migration safeguards and explicit administrator confirmation. Earlier deployments keep their current administrator access.

Publish changes after each milestone and keep the pull request in draft for review.
