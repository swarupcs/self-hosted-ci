# Controlled upgrades

Backend: pause scheduling, let in-flight provisioning reconcile, take and verify an encrypted PostgreSQL backup, review migrations, apply them once with the migration role, build/deploy the reviewed Docker image, then verify readiness, authentication, GitHub sync and retained reservations before resuming. Restore database/key backups into an isolated environment to test rollback. Do not roll binaries back across an incompatible schema change.

Worker: drain in the dashboard and confirm no reservations, containers or GitHub registrations remain. Obtain and checksum-verify a reviewed release. Stop only the agent, then run:

```bash
sudo systemctl stop self-hosted-ci-agent.service
sudo bash scripts/upgrade-agent.sh
sudo journalctl -u self-hosted-ci-agent.service -n 100 --no-pager
```

Identity and SQLite remain in `/var/lib/self-hosted-ci-agent`. Broker/image configuration changes require stopping and reviewing the broker separately. No rootful Docker, Swarm, Dokploy, unrelated containers or Spendly service is restarted by the upgrade script. Automatic dashboard release installation is not implemented.

To disable the worker after verified drain and credential revocation:

```bash
sudo bash scripts/uninstall-agent.sh --drained-and-revoked
```

This retains state, runtime and firewall for inspection; it does not delete production resources.
