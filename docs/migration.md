# Backup, migration and recovery

## Legacy manager to distributed worker

Keep your existing runners until live acceptance passes. First pause and drain the original manager; inspect containers and GitHub registrations, then take an encrypted configuration/SQLite backup using the existing tools. Stop and disable only `self-hosted-ci.service` after the drain finishes. Stop the restricted broker only for its installation step; never stop rootful Docker, Swarm, Dokploy or unrelated runners.

Deploy the API, PostgreSQL schema and web dashboard following their guides. Reconfigure the App key only in protected backend secrets. Discover repositories and review/import each repository policy through the dashboard; automatic legacy trust import is not implemented. Compare immutable repository IDs and branches rather than blindly importing names.

Enroll the existing VPS through `scripts/install-agent.sh --reuse-existing-runtime` with reviewed YAML and a one-time token. It starts on standby with its own SQLite file. Verify rootless/network/image health, select the server through switch preview and complete disposable-repository acceptance before resuming central scheduling. Remove the old worker-local App key only after separately verifying the backend key and migration. The worker systemd unit conflicts with the legacy manager, but an independent legacy process on another host must also be stopped manually.

Never start the original standalone scheduler after activating the central scheduler unless the central scheduler is paused, drained and stopped for the affected repositories. Do not restore a legacy backup and resume it automatically. See [distributed acceptance](distributed-acceptance.md).

## Preserved standalone recovery

Drain with the manager running: `sudo -u ci-manager self-hosted-ci drain`. It pauses new provisioning and waits for resources to be cleaned. A stale heartbeat fails the command while leaving scheduling paused.

For daily encrypted backups, install config/backup.env.example as /etc/self-hosted-ci/backup.env, root mode 0600. Set an age public recipient and external mounted destination. The backup fails if the destination resolves to the root filesystem. Test the service and decrypt a copy off-host. The timer runs daily with jitter. Archives contain consistent SQLite and YAML, excluding App keys. Store the App key and age private identity separately in an encrypted vault. Archives are retained by default. On a dedicated external backup directory, set `BACKUP_RETENTION_DAYS` to opt into deleting expired CI archives after a new archive succeeds.

`backup --file PATH` creates only SQLite state. Snapshots taken during jobs are restorable. Restore stages the database, pauses scheduling and marks recorded active runners for termination. When the manager restarts, it reconciles those runner names before provisioning and rebuilds queue demand from GitHub. Keep the previous manager stopped before restoring on another host.

On the source host, run `sudo bash /opt/self-hosted-ci/scripts/migrate.sh`. It drains the manager, runs the configured encrypted backup service, and disables the source manager so it stays stopped across reboots. Retrieve the new archive from the external destination. Bootstrap the target paused and transfer the App key securely. Set BACKUP_FILE/AGE_IDENTITY and run scripts/restore.sh as root. It extracts only known archive members, checks database integrity, drains the target if it is running and updates the Docker socket for the target runtime user. Review native image digests and credentials. Rebuild native modules, restart network verification/services, run doctor, resume only the target. Keep the old host stopped throughout.

GitHub discovery and managed-name orphan reconciliation recover core demand after DB loss. Offline idle registrations in the exact namespace are removable. Busy/online orphans require review. Never delete manual runners or unrelated containers. Rotate credentials when the previous host is untrusted.

scripts/upgrade.sh accepts a local independently verified release checkout, drains/stops, tests/builds and installs it. It does not download an arbitrary latest release. Back up before upgrading and review schema compatibility before rollback.

## Cutover to a new host

1. Verify a current external archive and retain the age identity and App key separately. On the old host, run `sudo bash /opt/self-hosted-ci/scripts/migrate.sh`. Confirm `systemctl is-active self-hosted-ci.service` reports inactive and `systemctl is-enabled self-hosted-ci.service` reports disabled.
2. On the new host, follow the [fresh installation](installation.md#fresh-ubuntu-vps) procedure with the ARM64 archive SHA-256 and the same GitHub App installation. Use the same instance name. Bootstrap stays paused.
3. Restore the archive using `sudo env BACKUP_FILE=/secure/worker-ci.tar.gz.age AGE_IDENTITY=/secure/backup-identity bash /opt/self-hosted-ci/scripts/restore.sh`. Restore rewrites the rootless Docker socket for the target runtime UID. Change explicit shared-host resource reserves in the restored YAML to the dedicated defaults before starting. Keep reviewed multi-architecture image digests and preload updated images if necessary.
4. Run `sudo systemctl restart self-hosted-ci-network.service`, then `sudo systemctl start self-hosted-ci-runtime.service self-hosted-ci.service`. Run `sudo -u ci-manager self-hosted-ci capacity` and `sudo bash /opt/self-hosted-ci/scripts/acceptance-test.sh --online`. Verify that concurrency is one and inspect any stale runner cleanup before resuming.
5. Run `sudo -u ci-manager self-hosted-ci resume` on the new host and run the disposable smoke test. For rollback, pause and drain the new host first. Disable and stop its manager, verify it is inactive, then enable and start the original manager paused. Recheck isolation and then resume the old host. Keep one manager active for the instance.

For a staged code upgrade, use `sudo env RELEASE_COMMIT=REVIEWED_FULL_GIT_COMMIT self-hosted-ci upgrade --release-directory /secure/reviewed-checkout`. The upgrader builds archived tracked files before draining, takes an encrypted backup, keeps the previous installation, and restores it if the new services or doctor fail. Unit-file changes require rerunning the appropriate bootstrap mode. If a release contains an incompatible database migration, restore a matching database backup before running the previous code.
