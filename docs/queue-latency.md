# Queue latency and rollout

The distributed API accepts signed GitHub `workflow_job` deliveries for configured private repositories. PostgreSQL stores one pending hint per job. The API reads authoritative job and run details through the GitHub App before waking the scheduler. PostgreSQL notifications also wake waiting agents and prompt cleanup or scheduling when a worker becomes ready. Periodic reconciliation handles missed notifications and deliveries.

## Configure GitHub and deploy

1. In Dokploy, deploy the API from the reviewed release. Apply `0002_github_job_hints` and `0003_runner_timing_indexes` first using the existing migration procedure. Set `GITHUB_WEBHOOK_SECRET` in protected API configuration and confirm `/health/ready`. Keep the current worker heartbeat timeout and verify that the reverse proxy permits requests lasting at least 15 seconds. For database proxies, the API's PostgreSQL connection must support session advisory locks and `LISTEN`.
2. In the existing private GitHub App settings, activate webhooks. Set the URL to `https://ci.api.swarupdas.dev/api/v1/github/webhook`, or use the corresponding public URL for another deployment. Set the same secret as the API, keep SSL verification enabled, and subscribe to **Workflow job**. This event uses repository **Actions: read**. Confirm that the existing installation includes the intended private repositories and retains the administration permission needed for JIT registration. Verify a delivery receives HTTP 202 and produces a discovery timestamp on a trusted job. GitHub's installation events can also prompt an inventory refresh.
3. Deploy the web application from the same release in Vercel. Open a job to see its current stage and wait reason. Open **Analytics** for sampled latency percentiles.
4. Upgrade the agent and runtime broker to enable negotiated long polling, report detailed worker timings and reuse advisory image results. Use the existing signed worker rollout if enabled. For a manual upgrade, drain the CI worker and confirm that it has zero active runner containers and reservations. Run the following against an independently reviewed checkout at `/opt/self-hosted-ci-release`.

```bash
read -r -p 'Reviewed full release commit: ' RELEASE_COMMIT
if test "$(git -C /opt/self-hosted-ci-release rev-parse HEAD)" = "$RELEASE_COMMIT"; then
  sudo systemctl stop self-hosted-ci-agent.service &&
  sudo env RELEASE_DIRECTORY=/opt/self-hosted-ci-release RELEASE_COMMIT="$RELEASE_COMMIT" \
    bash /opt/self-hosted-ci-release/scripts/upgrade-agent.sh &&
  sudo systemctl is-active self-hosted-ci-agent.service self-hosted-ci-runtime.service &&
  sudo bash /opt/self-hosted-ci/scripts/check-network.sh --verify-only
fi
unset RELEASE_COMMIT
```

Check worker health and verify the approved native images under **Servers → Health**. Use **Verify images** to refresh the report. Resume scheduling according to the existing policy, then dispatch a trusted smoke job and verify that its reservation disappears only after cleanup. The [worker recovery guide](runtime-recovery.md) describes backups and rollback. Older agents continue short polling during rollout. To disable event-driven delivery while diagnosing an issue, set `EVENT_DRIVEN_QUEUE=false` and redeploy the API. Reconciliation continues using the existing GitHub App and worker credentials. [Dokploy deployment](dokploy-deployment.md) · [Signed worker upgrades](upgrades.md)

## Defaults and controls

| Setting                      | Default | Behavior                                                                                       |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `EVENT_DRIVEN_QUEUE`         | `true`  | Enables durable webhook hints and PostgreSQL wake-ups.                                         |
| `QUEUE_RECONCILE_SECONDS`    | 5       | Retries pending hints and reconciles the scheduler, including cleanup.                         |
| `AGENT_COMMAND_WAIT_SECONDS` | 10      | Maximum wait for an idle agent request. Set to 0 for short polling.                            |
| `GITHUB_ACTIVE_POLL_SECONDS` | 30      | Minimum REST polling interval for an active repository.                                        |
| `GITHUB_IDLE_POLL_SECONDS`   | 300     | Minimum REST polling interval for an idle repository.                                          |
| `GITHUB_HINT_BATCH_SIZE`     | 8       | Maximum due jobs per targeted synchronization pass, with two independent GitHub reads per job. |
| `GITHUB_RATE_LIMIT_RESERVE`  | 100     | Call reserve protected from read traffic when GitHub reports a low budget.                     |

Set the existing global, per-server and per-repository runner limits in the dashboard to bound concurrent reservations. GitHub JIT creation stays serialized under scheduler leadership. Workers prepare native digest-pinned images, and each job gets a fresh ephemeral container. The broker always rechecks current runtime verification and the exact image before provisioning. Warm runner capacity is zero. Commands wake an idle agent immediately, and an agent already handling a command processes the next one after that operation finishes.

## Interpret the measurements

Before this change, inventory discovery ran every five minutes, the workflow sync check ran in a five-second loop with a ten-second minimum between syncs, and active and idle repository polling intervals were 30 and 300 seconds. Inventory, repository synchronization and the scheduler shared that loop. Agents could wait a five-second minimum heartbeat interval before asking for commands. Command redelivery remains fenced and becomes eligible after 15 seconds. GitHub JIT registration remains a separate request.

In three RoleTending runs before this change, GitHub reported 42, 179 and 200 seconds from job creation to start. For a production comparison after deployment, gather the same timestamps for comparable jobs with free capacity and the same verified profile and architecture. Then use the job timeline to compare scheduling, command delivery, container startup and GitHub assignment. The 2–10 second assignment goal assumes capacity and verified local images. GitHub delivery, API throttling and assignment are external variables.

Two local runs with real PostgreSQL and mocked GitHub measured 75 and 79 milliseconds from webhook submission to provision command receipt. Each GitHub read and JIT stub waited 20 milliseconds. The measurement ends at command receipt, before Docker creation or GitHub assignment.

GitHub exposes job start, which the dashboard uses as its assignment observation. Worker timestamps use the VPS clock. Keep it synchronized with the API and PostgreSQL clocks. Unknown or out-of-order timestamps leave a stage duration blank. The Analytics panel shows sample counts, with p95 from 20 samples and p99 from 100.
