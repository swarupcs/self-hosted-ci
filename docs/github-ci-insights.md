# GitHub CI insights

- [x] Surface blocked jobs in GitHub Checks.
- [x] Inspect proposed workflow changes before merging.
- [x] Compare run timings, cache outcomes, and workflow steps with `main`.
- [x] Correlate job, worker, and configuration events in an incident timeline.
- [ ] Verify signed release artifact evidence before promotion.
- [ ] Validate the completed feature branch.

## Blocked job checks

Set `BLOCKED_CHECKS_REPOS` to the numeric IDs of the private repositories that should publish queue updates. Set `APP_URL` and grant the GitHub App **Checks write**. The manager reconciles checks every minute. Checks are informational and use a neutral conclusion. They contain a short reason and a link to the job. They omit worker names and raw scheduler records.

## Workflow preflight

Open a repository’s **Runner routing** tab and enter a PR number. For automatic reports, subscribe the GitHub App to `pull_request` events and set `WORKFLOW_PREFLIGHT_REPOS` to an allowlist of private repository IDs. The App needs Pull requests read and Contents read. Preflight reads the changed workflow YAML at the pinned head commit and compares runner labels, images, and routing against current inventory. Fork commits that the installation cannot read and reports that hit a scan limit appear as partial. The scanner inspects up to 100 changed paths and 12 workflow files. The results are advisory.

## Regression reports

Open a workflow run’s **Regression report** tab. It compares the latest attempt to up to ten successful push runs of the same workflow on `main` from the preceding 30 days. Build wall time spans the first observed start and last completion. The report identifies slower steps with unambiguous job and step names. Cache collection scans a sample of GitHub Actions job logs using Actions read permission. Log-reported hit rates include sample coverage and can be unavailable when cache markers or logs are missing.

## Incident timelines

Open **Incident timeline** from a job or select a recent failure under **Monitoring → Incidents**. The timeline combines the job attempt, its runner lifecycle, related worker telemetry, and relevant configuration changes in chronological order. It shows up to 250 retained events in a window of up to 72 hours. A nearby event provides context and does not establish cause.
