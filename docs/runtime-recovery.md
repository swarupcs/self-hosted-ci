# Worker runtime and network recovery

## Incident and scope

The incident journal first recorded a fingerprint invalidation and later repeated that the attestation was missing. The previous timer could invalidate but could not regenerate an attestation. A broker restart then ran the verification gate before opening its socket. Service restart retries failed for the same reason and the worker could neither reconcile nor deliver a degraded heartbeat. The dashboard correctly showed a worker that could not accept jobs. The original changing input or failed fingerprint command is unknown. A Dokploy deployment is one possible source of legitimate changes.

## Recovery and security

At boot, the network unit runs the full verifier. The probe and the broker
use the same Docker confinement flags. The probe uses small test budgets
and requires a native non-root image with no declared volumes. It checks
cgroup CPU, memory, swap and process limits, zero Linux capability sets,
seccomp filtering, no-new-privileges, mount behavior, and absence of host
sockets and credentials before writing the verification record.

The broker can start its restricted Unix socket even if verification fails.
Systemd probes that socket before considering the transport up. Runner
operations still require a fresh attestation and a rootless Docker daemon
with systemd cgroup v2. The agent keeps reporting health during a broker
outage and reconciles local runner state before reporting readiness again.

The 30-second timer compares canonical fingerprints for the CI firewall, addresses, routes, and DNS. It normalizes nftables handles and counter values, JSON key ordering, and route cache fields. Firewall expression order, interfaces, host addresses, and IPv4 and IPv6 routes remain covered. A changed input, failed read, or missing or invalid attestation triggers recovery while the runtime service is active. The worker does not start a broker or agent that an administrator stopped.

The checker, setup, and full verifier share an exclusive root-owned file lock. Broker create and start hold its shared side across proof checks and Docker calls. An invalidation removes the proof before recording diagnostics. While recovering, a CI-only nftables table blocks outbound traffic for the dedicated rootless runtime UID so managed runners can be stopped safely. The worker selects containers by its configured instance, CI profile label, and runner name, using only its rootless socket. Interrupted CI runs may need rerunning after cleanup. Rootful Docker, other users' traffic, Dokploy services, and existing production containers are outside the guard and stop operations.

Recovery reapplies only the CI policy when needed, checks that it matches the current host configuration, and runs the resource, DNS, registry and isolation probes. The network probe opens a local TCP connection inside the container as a positive control. It checks that the fixed gateway, metadata and private-address targets reject or time out on TCP connection attempts. The host loopback listener must respond both before and after the in-container checks. A reachable target or an inconclusive probe leaves runner admission blocked. Use the network unit journal to distinguish those outcomes. Add host-side evidence for any routed production ranges outside the fixed probes.

The full verifier writes a version 3 attestation atomically after success.
It records the boot ID, Docker socket path, and the socket's device, inode,
and change time. If the socket disappears or is replaced at the same path,
the broker blocks new runner operations and the periodic checker triggers
fresh verification. A socket change during the probe also prevents the
verifier from writing a record. The periodic check updates only its check
timestamp after a match. New runner admission requires a check less than 120
seconds old. The journal and Health tab show recovery failures.

There are up to five attempts per incident with retry delays of 30, 60, 120 and 240 seconds. Once exhausted, the runtime remains unavailable for work until an administrator reviews the issue and requests a retry. Recovery keeps global pause, repository settings, worker lifecycle and fencing intact. The control plane rechecks worker health for both reservation and delivery. The broker independently checks admission even when the last heartbeat is stale in transit. Automated recovery writes no control-plane rows directly and consumes no hosted runner minutes.

## Operations and rollout

Upgrade through the normal drained worker upgrade or signed rollout path.
The restarted network service runs the full TCP probe and writes a fresh
version 3 record. Records from an earlier format require re-verification.
A rollback restarts the restored release's network service to generate
the format that release expects.

1. Deploy the API in Dokploy and confirm `/health/ready`. There is no database migration for recovery. New agents negotiate the optional status field through heartbeat acknowledgement. Old agents continue sending the existing heartbeat.
2. For a fresh VPS, use [worker enrollment](agent-installation.md). For an enrolled worker, use the verified source checkout and the command below. Drain CI first and verify the worker shows zero actual runner containers and reservations.
3. Deploy the dashboard in Vercel. It displays the current recovery phase and last verification and retry times under **Servers → worker → Health** when the worker reports them.
4. Confirm the worker heartbeat, image verification, and unchanged scheduling preferences. Dispatch a trusted disposable smoke workflow and verify ephemeral runner cleanup before restoring normal scheduling.

On the VPS, put the independently reviewed release commit in `RELEASE_COMMIT` and use a separate clone at `/opt/self-hosted-ci-release`. These commands leave the interactive shell open if an operation fails.

```bash
git -C /opt/self-hosted-ci-release rev-parse HEAD
read -r -p 'Reviewed full release commit: ' RELEASE_COMMIT
sudo systemctl stop self-hosted-ci-agent.service &&
sudo env RELEASE_DIRECTORY=/opt/self-hosted-ci-release RELEASE_COMMIT="$RELEASE_COMMIT" \
  bash /opt/self-hosted-ci-release/scripts/upgrade-agent.sh
unset RELEASE_COMMIT
```

The upgrade builds in a staging directory, refuses a running CI workload, pauses the verification timer, and backs up the installed release, systemd units and persistent paths under the root-private backup directory printed at the end. It preserves the installed YAML, worker identity, credential, SQLite state and runtime state. It installs and reloads the service units, checks the broker and attestation, and starts the existing agent. It restores the previous release and units on failure and leaves the agent and timer stopped for inspection. Keep backup archives private because they contain worker credentials.

For a post-upgrade rollback, drain CI and stop the agent, runtime, network units and timer before moving the failed release aside and restoring the backup's `release/` and `units/`. Leave `/etc/self-hosted-ci` and `/var/lib/self-hosted-ci-*` in place. Run `systemctl daemon-reload` and restart the restored network unit before starting the runtime or agent. If rolling back to a version without automatic recovery after a failed probe, the CI-only quarantine may still be installed. With the worker drained and stopped, reapply the restored `scripts/setup-security.sh` first, then remove only the CI quarantine table with `sudo nft delete table inet self_hosted_ci_quarantine`. Run the restored full network verification before enabling the agent or timer.

## Inspect and retry

```bash
sudo systemctl status self-hosted-ci-network.service \
  self-hosted-ci-network-check.timer self-hosted-ci-runtime.service \
  self-hosted-ci-agent.service --no-pager
sudo journalctl -u self-hosted-ci-network-check.service \
  -u self-hosted-ci-network-recover.service -u self-hosted-ci-network.service \
  -u self-hosted-ci-runtime.service -u self-hosted-ci-agent.service -n 100 --no-pager
sudo bash /opt/self-hosted-ci/scripts/check-network.sh --verify-only
```

- **Fingerprint changed or failed.** Check the reported category and the first error. Compare its timestamp against host changes before assigning a cause.
- **Verification absent, invalid or expired.** Check the timer, ownership, boot ID and verification journal. The service regenerates the proof after actual probes succeed.
- **Broker unavailable or socket denied.** Check the runtime service and its runtime directory. Verify the worker's supplementary broker group. Keep the socket restricted.
- **Rootless Docker, containment or probe failure.** Check the CI user's Docker service, DNS, pinned probe image, and journal for the failed isolation stage. Keep the worker out of scheduling until recovery succeeds.
- **Reconciliation deferred.** Recover the broker first. Leave reservations in place until local and GitHub cleanup are confirmed.

After correcting the underlying cause, use this root-only action. It invokes the same coordinator and does not enable a paused worker.

```bash
sudo systemctl start self-hosted-ci-network-recover.service
```

## Privileged acceptance

Use isolated Ubuntu 24.04 AMD64 and ARM64 workers with disposable CI jobs and a separate rootful control container. Follow [distributed acceptance](distributed-acceptance.md). Verify healthy idle operation, then add and remove an unrelated bridge and start and stop a disposable rootful application. Confirm the worker either remains verified or recovers, its dashboard shows the input changes, and the control container remains available. In the isolated VM, simulate a failed probe by blocking the approved probe's registry egress while leaving control-plane connectivity intact. Verify local create and start are rejected, retries exhaust, existing managed work stops, and an operator retry only recovers after restoring real probe connectivity. Repeat with the worker paused and during maintenance. Finally exercise a runtime restart, intentional shutdown, reboot, and rollback. Confirm identity preservation, absence of duplicate executions, and cleanup of GitHub registrations and reservations.
