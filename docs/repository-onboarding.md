# Repository onboarding

Configure the GitHub App as in `github-app-setup.md`. Central discovery includes accessible repositories but marks only private, owned, non-fork, non-archived, enabled repositories eligible. Review each eligible repository's collaborators, protected branches, event sources and every workflow requesting matching runner labels before setting `trusted` and `enabled` in its dashboard policy.

```json
{
  "trusted": true,
  "enabled": true,
  "branches": ["main"],
  "events": ["push", "workflow_dispatch"],
  "serverId": null,
  "architectures": ["amd64", "arm64"],
  "maximum": 1
}
```

Pull-request and fork events are excluded by the shared policy schema. The scheduler also requires the run's head repository ID to match the installation-owned repository. Workflow content inspection is available at `GET /api/v1/workflows/:id/compatibility`; it flags hosted/dynamic labels, job/service containers, Docker image actions and sudo, but is not a proof of security for referenced actions.

Existing GitHub-hosted workflows remain GitHub-hosted. A compatible workflow must request your stable labels, e.g. `[self-hosted, linux, personal-ci, node]`. This is a one-time onboarding change when needed; switching a native worker does not change portable labels. Reusable interfaces under `.github/workflows` and smoke examples under `docs/examples` are preserved. Use a reviewed commit SHA when referencing reusable workflows. No external repository is automatically modified by this application.
