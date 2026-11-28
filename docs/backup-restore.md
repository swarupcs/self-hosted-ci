# Backup and restore

Central PostgreSQL is independent of worker state. Use a dedicated read/backup role and an encrypted off-host destination. Set connection credentials through a protected environment or PostgreSQL service file. Do not log a database URL with its password.

```bash
pg_dump --format=custom --file=/secure/ci.dump "$DATABASE_URL"
pg_restore --list /secure/ci.dump
```

Encrypt the dump using your existing reviewed backup tooling, then verify restoration into a disposable database:

```bash
pg_restore --exit-on-error --no-owner --dbname="$RESTORE_DATABASE_URL" /secure/ci.dump
```

Keep the command encryption key and GitHub App key separately in protected recovery storage. A dump without the command encryption key cannot recover pending payloads. Test recovery without registering real runners; keep global scheduling paused. Restore requires stopped API processes or an isolated database and explicit operator review, never a dashboard click against production.

For the worker, retain identity, reviewed YAML and SQLite. Stop the drained agent before copying SQLite or use SQLite's `.backup` command for a consistent snapshot. The identity must remain mode 0600 in an encrypted archive; it is a credential. Do not restore the same identity onto two live hosts. Reconcile GitHub registrations and local containers before resuming after a restore. Legacy manager backups remain available through the existing backup/restore scripts; those scripts do not back up the new central PostgreSQL database or agent identity.

## Dashboard backups

Set `BACKUP_DIRECTORY` (private 0700 volume) and `BACKUP_ENCRYPTION_KEY` (64 hex characters, stored separately from the database) on the API. **Backups → Create backup** runs `pg_dump --format=custom` and encrypts it with AES-256-GCM; **Schedule backups** runs it every 6–720 hours. A SHA-256 checksum is recorded. `BACKUP_RETENTION_COUNT` (default 14) keeps the newest local snapshots; older ones are deleted and marked `pruned`.

Optional off-host copy (S3, Cloudflare R2, MinIO over HTTPS): `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION` (`auto` for R2), `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_PREFIX`. Only the already-encrypted file is uploaded. This upload path is unit-tested for request signing but has not been exercised against live storage.

**Verify restore** decrypts a snapshot and restores it only into `RESTORE_VALIDATION_DATABASE_URL`, whose database name must end in `_restore_test` and differ from the live database. Production restore is never a dashboard action.

## Control-plane recovery

1. Stop the API (or scale to zero) so no scheduler runs.
2. Restore the dump into the database with `pg_restore`, then start the API.
3. Set **Scheduling → paused** immediately; review servers, reservations and runner states.
4. Let workers heartbeat; run **Reconcile** on each server. Use **Rotate credentials** if identities may be stale.
5. Resume scheduling only after reservations match reality.
