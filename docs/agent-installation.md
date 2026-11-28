# Add an Ubuntu VPS

Review `implementation-checklist.md` and complete disposable-host acceptance before production use. The installer reuses existing setup scripts; it has not been accepted on a real Ubuntu VPS in this session.

1. Create an Ubuntu 24.04 AMD64 or ARM64 VPS, or select your existing host. Keep production Docker, Dokploy, Swarm and your other services running.
2. In Servers click Add server. Choose shared mode for production hosts, dedicated for a CI-only VPS. Copy the one-time token into a mode-0600 file using a hidden prompt.
3. Obtain a reviewed source release and its checksum through an independently trusted channel. Verify before extraction. Never pipe a mutable remote script into a shell.

```bash
sha256sum -c self-hosted-ci-source.tar.gz.sha256
mkdir self-hosted-ci-release
tar -xzf self-hosted-ci-source.tar.gz -C self-hosted-ci-release
cd self-hosted-ci-release
cp config/config.example.yaml /secure/worker.yaml
sudo bash scripts/install-agent.sh --check-only
sudo bash scripts/install-agent.sh --dry-run
```

Review worker YAML before installation. It contains public owner/installation metadata and immutable profiles, **no App key**. On a dedicated 2-core host set `resources.reserve_cpu: 0.5`, `reserve_memory_mb: 1536`, `scheduler.maximum: 1`. Retain larger reserves on production hosts. Set native approved image digests. The broker independently enforces this local allowlist, so central profile changes must also match reviewed local configuration.

```bash
umask 077
read -rsp 'Enrollment token: ' CI_ENROLLMENT; echo
printf '%s' "$CI_ENROLLMENT" > /secure/enrollment-token
unset CI_ENROLLMENT
sudo bash scripts/install-agent.sh \
  --api-url https://ci-api.example.com \
  --enrollment-token-file /secure/enrollment-token \
  --config /secure/worker.yaml \
  --reuse-existing-runtime
rm -f /secure/enrollment-token
```

Use `--fresh-install` only on a fresh VPS with no existing rootful Docker. Without `--enrollment-token-file`, installation prompts silently. No incoming public agent port is needed. HTTPS egress to the API and GitHub/registry egress are needed. The worker enrolls on standby, and the central scheduler starts paused. In the dashboard inspect heartbeat, native images, rootless/cgroup/network verification and available capacity. Set approved profiles matching local YAML, switch active, then resume global scheduling only after acceptance.

The installer refuses active legacy/agent/broker services. For an existing installation first follow `migration.md`; it does not automatically stop an independent scheduler or drain old runners. It does not remove existing runners. Original configuration and state must be backed up before replacement.

```bash
sudo journalctl -u self-hosted-ci-agent.service -n 100 --no-pager
sudo -u ci-manager /opt/self-hosted-ci-tools/bin/node \
  /opt/self-hosted-ci/apps/agent/dist/index.js rotate \
  --identity /var/lib/self-hosted-ci-agent/identity.json
```

The identity and local database are private to ci-manager. Keep an encrypted backup. Loss of identity during enrollment requires revocation and a new pending server; never reset one-time tokens to reusable. If a rotation loses its response, retry within the five-minute previous-credential window. Reviewed automatic image/configuration promotion and unattended release upgrades are not yet implemented.

## Recover from DNS failure before enrollment

Run the commands from the reviewed checkout containing the DNS fix. If installation stopped while pulling images, the worker has no enrolled identity yet. Rerun the installer with the same reviewed YAML and a valid enrollment token. It replaces only the CI-owned nftables table and reuses images already present in the rootless daemon. It verifies a real probe container before installing the worker configuration or enrolling.

```bash
sudo bash scripts/install-agent.sh \
  --api-url https://ci-api.example.com \
  --config /secure/worker.yaml \
  --reuse-existing-runtime
```

Supply the token at the hidden prompt, or pass `--enrollment-token-file /secure/enrollment-token` using a mode-0600 file. If a previously applied policy still prevents the runtime account from resolving names, use the corrected policy renderer before testing that account.

```bash
sudo bash scripts/setup-security.sh
sudo -u ci-runtime getent ahosts ghcr.io
sudo bash scripts/check-registry.sh ghcr.io
```

Run these recovery commands only while the CI manager and worker are stopped and drained. The commands apply to the CI runtime UID. They leave rootful Docker, Swarm, Dokploy and system DNS alone. The full installer pulls the probe image through rootless Docker and checks UDP and TCP DNS inside an isolated container. To repeat the full probe after installation, run `sudo systemctl restart self-hosted-ci-network.service` while drained. Existing enrolled workers upgrade through `scripts/upgrade-agent.sh`, which refreshes the CI network verifier and broker. It leaves the Docker daemons running.

For systemd-resolved, the CI user can reach the configured stub at `127.0.0.53` or `127.0.0.54` over UDP and TCP port 53. Conventional public resolvers are detected from `/etc/resolv.conf`. For an independently reviewed conventional private resolver, add its exact IP to `/etc/self-hosted-ci/host-dns.txt`. Use private upstreams only when necessary. The UID-based host exception can allow DNS queries to that listener, and its responses can disclose private names. Runner containers use one to three public resolvers from `/etc/self-hosted-ci/runner-dns.txt` (default `1.1.1.1`) with search domains disabled. Custom private runner resolvers and non-stub loopback resolvers are rejected. An explicit `blocked-networks.txt` rule and metadata-address restrictions take priority over DNS opt-ins.

If registry checks fail, inspect `sudo journalctl -u self-hosted-ci-network.service -u self-hosted-ci-runtime.service` and the ci-runtime Docker user-service logs. A failed probe leaves isolation applied and invalidates the runtime attestation. Review the resolver settings and retry verification before resuming.

## Diagnose network verification invalidation

On the worker's **Health** tab, **Last network verification invalidation** shows the UTC time when the periodic check removed the attestation. It lists changed inputs and inputs the checker could not read. The last invalidation remains visible after a successful verification. The dashboard receives only the timestamp and categories, such as firewall rules, routes, addresses, and DNS.

Inspect the affected inputs on the worker and the journal for `self-hosted-ci-network-check.service`. Drain CI work before restarting `self-hosted-ci-network.service` to rerun the full isolation probes. A failed check still removes the attestation and blocks provisioning. The periodic timer cannot restore it on its own.

Deploy the API before upgrading enrolled agents so the API accepts the optional heartbeat field. Run full verification with the upgraded worker to capture a baseline for each category. Attestations from older versions still work, but the first invalidation of such an attestation may have no changed-input details.
