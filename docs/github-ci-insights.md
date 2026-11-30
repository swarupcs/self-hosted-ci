# GitHub CI insights

- [x] Surface blocked jobs in GitHub Checks.
- [ ] Inspect proposed workflow changes before merging.
- [ ] Compare run timings, cache outcomes, and workflow steps with `main`.
- [ ] Correlate job, worker, and configuration events in an incident timeline.
- [ ] Verify signed release artifact evidence before promotion.
- [ ] Validate the completed feature branch.

## Blocked job checks

Set `BLOCKED_CHECKS_REPOS` to the numeric IDs of the private repositories that should publish queue updates. Set `APP_URL` and grant the GitHub App **Checks write**. The manager reconciles checks every minute. Checks are informational and use a neutral conclusion. They contain a short reason and a link to the job. They omit worker names and raw scheduler records.
