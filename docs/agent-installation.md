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
