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
