# CI automation

- [x] Validate GitHub merge queue candidates.
- [ ] Deploy and expire trusted pull request previews.
- [ ] Add budget-aware runner capacity scaling.
- [x] Plan test shards from historical durations.
- [ ] Route grouped alerts to repository owners.

## Merge queue

Manager CI and distributed integration run on GitHub’s combined merge-group commit as well as on pushes and pull requests. Enable GitHub’s merge queue in the branch ruleset and select the checks your repository requires. These validations use GitHub-hosted runners.

## Test sharding

A workflow run’s **Test shards** tab uses JUnit durations from successful default-branch pushes of the same workflow over the prior 30 days. It estimates wall time for two to sixteen shards by putting longer tests into the least-loaded group. Export the plan for a test-runner adapter. Reconcile the plan against the runner’s current test inventory so new or unobserved tests still run. The estimate excludes startup and contention overhead.
