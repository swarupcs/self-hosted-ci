# Troubleshooting

Run validate before installing, doctor afterward, and inspect journalctl for self-hosted-ci, self-hosted-ci-runtime and self-hosted-ci-network. Diagnostics withhold secret-bearing Octokit/Docker error bodies.

- No eligible repos: check App scope, owner, private visibility, exact trusted names and exclusions.
- Null job profiles: check every requested label, profile and architecture. Portable jobs omit X64/ARM64.
- No provisioning: inspect pause/heartbeat, pressure, disk and reservations. Fix exhausted retries before resume clears counters.
- Runtime fails after boot: check rootless Docker, image access, public DNS, delegation and network probes. Never bypass attestation.
- Native binary errors: reinstall dependencies on the new architecture and inspect manifests.
- OOM during install/build: account for tmpfs dependencies and process memory together; increase profiles after measuring host budget.
- Playwright requests sudo: bake libraries into the image and install only Chromium in the job; match project version and verify sandboxing.
- Maintenance lock: stop manager before sync/cleanup/restore. Inspect stale lock PID and remove only after verifying it is dead.
- Stuck terminating runners: restore broker/API connectivity and let reconciliation finish; capacity remains held until confirmed cleanup.

Container stdout is bounded in the rootless local log store. Job logs remain in GitHub. Configure host journal retention separately.

# Distributed troubleshooting

For API readiness, check the database network and migration version using `curl --fail https://YOUR_API/health/ready`. HTTP liveness without readiness does not establish a working schema. Review Dokploy service logs without printing secret environment variables. A 503 GitHub action means the API lacks GitHub integration configuration; check the mounted PEM, App permissions, owner and installation ID.

For login failures, check the exact `WEB_ORIGINS` value, `NEXT_PUBLIC_API_URL`, HTTPS and SameSite/cookie browser restrictions. Prefer same-site custom subdomains. Reload the session after a multi-tab CSRF rejection. Preview domains require explicit trusted origins and should use staging data.

For queued jobs, inspect repository eligibility/trust/branch/event policy, portable labels, global pause, active-server selection, fresh heartbeat, approved native profile, local image availability and both central/local resource reserves. A two-core host with the shared-production example reserve of two CPUs correctly has no CI capacity; use reviewed dedicated-host reserves on a dedicated worker.

## Worker shows "Runtime or security isolation verification failed"

The worker reports itself verified only while `/etc/self-hosted-ci/runtime-verified.json` is current. `self-hosted-ci-network.service` creates it at boot, and `self-hosted-ci-network-check.timer` refreshes it about every 30 seconds. The check deletes the file when the host's network state changes: IP addresses, routes, resolver files or the CI firewall table. After that, the journal for the check shows `Runtime network verification is missing`.

```bash
sudo journalctl -u self-hosted-ci-network-check.service -n 20 --no-pager
sudo systemctl restart self-hosted-ci-network.service
sudo systemctl status self-hosted-ci-network.service --no-pager
```

The restart reapplies the CI network policy and runs `verify-runtime.sh` with the image saved in `/etc/self-hosted-ci/runtime.env`. To run the script by hand, set `PROBE_IMAGE` to an approved node image digest. If verification fails, fix the cause; do not bypass it.

On a host that also runs other containers, creating or replacing them can add or remove network addresses, which may invalidate the verification again. This is a likely cause if the problem returns after unrelated deployments; compare the times in the journal.

For a blocked switch, keep both hosts reachable and inspect local/container and GitHub registration cleanup. Never erase a reservation merely to unblock switching. For workers use `sudo journalctl -u self-hosted-ci-agent.service -n 100 --no-pager`; diagnose broker/network verification separately. The old acceptance script is for the standalone manager; use [distributed acceptance](distributed-acceptance.md) for workers.
