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

## Migration recovery and rollback

- **Before every migration**, take a backup (`pg_dump --format=custom`) with the migration or backup role, and keep the command encryption key alongside it.
- **A failed migration needs no cleanup.** All pending migrations run in one transaction, so a failure leaves the schema and `schema_migrations` exactly as they were. The previous API release keeps serving. Fix the cause and run it again.
- **`checksum mismatch`** means an applied migration file was edited. Restore the original file from version control; never edit applied migrations.
- **`Database requires a newer application`** means a newer release already migrated this database. Deploy that release or newer; do not downgrade.
- **Rolling back a deployed schema change** is a forward fix: generate a new migration that reverts it (`pnpm db:generate`). Never delete ledger rows. Migrations are additive by policy, so the previous API version can usually run against the newer schema while you fix forward.
- **Last resort (destructive change gone wrong):** stop the API, restore the pre-migration backup into a new database, run `pnpm db:drift` against it, point `DATABASE_URL` at it and redeploy the previous image. Data written after the backup is lost, so prefer a forward fix.
