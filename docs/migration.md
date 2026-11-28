# Backup, migration and recovery

Drain with the manager running: `sudo -u ci-manager self-hosted-ci drain`. It pauses new provisioning and waits for resources to be cleaned. A stale heartbeat fails the command while leaving scheduling paused.

For daily encrypted backups, install config/backup.env.example as /etc/self-hosted-ci/backup.env, root mode 0600. Set an age public recipient and external mounted destination. The backup fails if the destination resolves to the root filesystem. Test the service and decrypt a copy off-host. The timer runs daily with jitter. Archives contain consistent SQLite and YAML, excluding App keys. Store the App key and age private identity separately in an encrypted vault. Configure retention at the external destination; scripts do not delete backups.

`backup --file PATH` creates only SQLite state. Snapshots taken during jobs are restorable. Restore stages the database, pauses scheduling and marks recorded active runners for termination. When the manager restarts, it reconciles those runner names before provisioning and rebuilds queue demand from GitHub. Keep the previous manager stopped before restoring on another host.

On the source host, run `sudo bash /opt/self-hosted-ci/scripts/migrate.sh`. It drains the manager, runs the configured encrypted backup service, and disables the source manager so it stays stopped across reboots. Retrieve the new archive from the external destination. Bootstrap the target paused and transfer the App key securely. Set BACKUP_FILE/AGE_IDENTITY and run scripts/restore.sh as root. It extracts only known archive members, checks database integrity, drains the target if it is running and updates the Docker socket for the target runtime user. Review native image digests and credentials. Rebuild native modules, restart network verification/services, run doctor, resume only the target. Keep the old host stopped throughout.

GitHub discovery and managed-name orphan reconciliation recover core demand after DB loss. Offline idle registrations in the exact namespace are removable. Busy/online orphans require review. Never delete manual runners or unrelated containers. Rotate credentials when the previous host is untrusted.

scripts/upgrade.sh accepts a local independently verified release checkout, drains/stops, tests/builds and installs it. It does not download an arbitrary latest release. Back up before upgrading and review schema compatibility before rollback.
