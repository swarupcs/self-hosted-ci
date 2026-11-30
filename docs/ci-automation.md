# CI automation

- [x] Validate GitHub merge queue candidates.
- [ ] Deploy and expire trusted pull request previews.
- [x] Add budget-aware runner capacity scaling.
- [x] Plan test shards from historical durations.
- [ ] Route grouped alerts to repository owners.

## Merge queue

Manager CI and distributed integration run on GitHub’s combined merge-group commit as well as on pushes and pull requests. Enable GitHub’s merge queue in the branch ruleset and select the checks your repository requires. These validations use GitHub-hosted runners.

## Test sharding

A workflow run’s **Test shards** tab uses JUnit durations from successful default-branch pushes of the same workflow over the prior 30 days. It estimates wall time for two to sixteen shards by putting longer tests into the least-loaded group. Export the plan for a test-runner adapter. Reconcile the plan against the runner’s current test inventory so new or unobserved tests still run. The estimate excludes startup and contention overhead.

## Runner autoscaling

Set `CI_AUTOSCALE` on the API to protected JSON such as `{"hourlyBudgetCents":80,"workerHourlyCents":{"11111111-1111-4111-8111-111111111111":40},"waitSeconds":120,"idleMinutes":20,"apply":false}`. Use the IDs and hourly rates of enrolled dedicated spares in the same currency. In automatic scheduling mode, open Planning to review the recommendation, pool cost and available CPU and memory forecasts. Set `apply` to true to enable changes. The controller can resume a healthy compatible spare for waiting work and park extras it activated after an idle period. The budget covers configured active capacity. Parking stops scheduling on the worker; it does not terminate the VPS or change its hosting bill.
