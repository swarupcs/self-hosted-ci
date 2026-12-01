# CI automation

- [x] Validate GitHub merge queue candidates.
- [x] Deploy and expire trusted pull request previews.
- [x] Add budget-aware runner capacity scaling.
- [x] Plan test shards from historical durations.
- [x] Route grouped alerts to repository owners.

## Merge queue

Manager CI and distributed integration run on GitHub’s combined merge-group commit as well as on pushes and pull requests. Enable GitHub’s merge queue in the branch ruleset and select the checks your repository requires. These validations use GitHub-hosted runners.

## Test sharding

A workflow run’s **Test shards** tab uses JUnit durations from successful default-branch pushes of the same workflow over the prior 30 days. It estimates wall time for two to sixteen shards by putting longer tests into the least-loaded group. Download the plan and use it with `node scripts/select-test-shard.mjs plan.json inventory.json 1` in a CI matrix with the same number of shards. Generate `inventory.json` from the current test runner as an array of `{ "classname": "...", "name": "...", "selector": "..." }` entries. Use the raw JUnit class and test names and pass the resulting JSON selectors to the runner as separate arguments. Use a shared selector for cases that must run together, such as a file. Every current selector goes into exactly one shard. New tests use a median-duration estimate. Skip invoking the test runner for empty selector sets. The savings shown in the dashboard exclude startup and contention overhead.

## Runner autoscaling

Set `CI_AUTOSCALE` on the API to protected JSON such as `{"hourlyBudgetCents":80,"workerHourlyCents":{"11111111-1111-4111-8111-111111111111":40},"waitSeconds":120,"idleMinutes":20,"apply":false}`. Include hourly rates for enrolled workers in the same currency. The calculation covers listed workers, and only listed dedicated workers can be activated as spares. In automatic scheduling mode, open Planning to review the recommendation, pool cost and available CPU and memory forecasts. Set `apply` to true to enable changes. The controller can resume a healthy compatible spare for waiting work and park extras it activated after an idle period. A manual pause takes precedence until an operator resumes the worker. The budget covers configured schedulable and draining capacity. The VPS stays online and continues to incur its hosting cost while parked.

## Pull request previews

Give each allowlisted private repository its own Vercel project with password or team deployment protection enabled, an isolated preview environment and test data. Keep production credentials, production aliases and production data out of the preview project. Disable its independent GitHub automatic deployments so this control plane owns the lifecycle. Connect the repository to the project and give the control-plane API a Vercel token for that team using `VERCEL_PREVIEW_TOKEN`. Set protected `CI_PREVIEW` to JSON such as `{"teamId":"team_example","ttlHours":12,"repositories":{"123":{"name":"demo-preview","projectId":"prj_example"}}}`. Subscribe the GitHub App to pull request events with read access. The controller checks the Vercel project’s repository link and deployment protection before creating a preview.

Add the `ci-preview` label to an open, ready-for-review, same-repository pull request targeting the default branch and authored by a collaborator, member or owner. The repository Summary shows the build status and the link when ready. A new head replaces the deployment. Closing the pull request, removing the label or reaching the configured expiration deletes the deployment asynchronously. A closed or expired revision needs a new commit to deploy again. Keep the provider token available until managed previews have been cleaned up.

## Repository owner alerts

Set protected `CI_OWNER_ALERTS` on the API to a JSON map from numeric repository IDs to owning team, HTTPS webhook URL and signing secret. An entry has the form `{"123":{"team":"Platform","url":"https://alerts.example.com/ci","secret":"replace-with-at-least-32-random-characters"}}`.

Default-branch push failures on eligible private repositories open one alert per workflow and branch. Additional failures increase the count. A successful rerun or newer successful run sends a recovery with the accumulated failure count. Initial collection includes up to the previous hour, and subsequent collection uses a durable cursor. The receiver verifies `X-CI-Signature` against the raw body using HMAC SHA-256 over `<X-CI-Timestamp>.<body>`. Use the payload's stable `id` to deduplicate webhook retries. The repository Summary displays the owning team and incident history.

## Power enrolled Linode spares

Set `CI_LINODE_INSTANCES` to a JSON map of enrolled worker UUIDs to existing Linode instance IDs and `CI_LINODE_TOKEN` to a protected provider credential allowed to view and power those instances. Tag each intended Linode `ci-spare-<worker UUID>` as an independent identity check. Configure the worker as dedicated and include its rate in `CI_AUTOSCALE.workerHourlyCents`. Begin with advisory mode.

With apply enabled in automatic scheduling mode, sustained eligible demand can boot an enrolled offline spare under the existing capacity budget. The worker remains paused until a new verified heartbeat. After the autoscaler parks an idle spare, it can shut that instance down only after confirming the pause, lack of active runners or reservations, and absence of a switch. Active and failover targets are excluded. Pending power transitions block manual resume. The provider identity and actual status are checked before any command. Inspect the audit log for submitted power actions, provider acceptance, and confirmed state.

This feature manages the power of mapped instances. It leaves instance creation, enrollment, and deletion to the provisioning workflow. Linode may continue billing while an instance is powered off. The existing budget estimates schedulable capacity cost and does not cap the provider invoice.
