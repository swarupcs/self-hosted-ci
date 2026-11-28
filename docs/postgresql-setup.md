# Self-hosted PostgreSQL setup

Supported versions: **PostgreSQL 16, 17 and 18** (CI runs the migration and integration suites on all three; 18 is recommended and matches the `pg_dump` bundled in the API image). The application never provisions databases. Run the steps below manually as the PostgreSQL administrator. Enter passwords with psql's `\password` so they never appear in SQL files or shell history.

## 1. Roles and database

Two roles are used. `ci_migrator` owns the schema and runs migrations. `ci_app` is the runtime role and can only read and write data.

```sql
-- as a superuser, e.g. sudo -u postgres psql
CREATE ROLE ci_migrator LOGIN;
\password ci_migrator
CREATE ROLE ci_app LOGIN;
\password ci_app
CREATE DATABASE ci OWNER ci_migrator;
REVOKE ALL ON DATABASE ci FROM PUBLIC;
GRANT CONNECT ON DATABASE ci TO ci_app;
\connect ci
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO ci_migrator;
GRANT USAGE ON SCHEMA public TO ci_app;
-- Objects the migrator creates later are usable by the application automatically.
ALTER DEFAULT PRIVILEGES FOR ROLE ci_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ci_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ci_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ci_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ci_migrator IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO ci_app;
```

Because of the default privileges, later migrations need no manual grants and redeployments need no manual database changes. If objects were ever created before the defaults existed, grant once:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ci_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ci_app;
```

## 2. Network and TLS

Keep PostgreSQL on a private network (a Docker network shared with the API, or a private VPN between hosts). It needs no public port. Restrict `pg_hba.conf`, for example:

```text
hostssl ci ci_app      10.0.0.0/24 scram-sha-256
hostssl ci ci_migrator 10.0.0.0/24 scram-sha-256
```

Connection URLs (percent-encode special characters in passwords):

```text
DATABASE_URL=postgresql://ci_app:PASSWORD@db.internal:5432/ci?sslmode=verify-full&sslrootcert=/run/secrets/pg-ca.pem
MIGRATION_DATABASE_URL=postgresql://ci_migrator:PASSWORD@db.internal:5432/ci?sslmode=verify-full&sslrootcert=/run/secrets/pg-ca.pem
```

On a Docker network that stays on one host, `sslmode=disable` is acceptable. Never disable certificate verification across hosts.

## 3. Initial migration

From a checkout or the built API image, with the migration role:

```bash
MIGRATION_DATABASE_URL='postgresql://ci_migrator:…@db.internal:5432/ci' NODE_ENV=production \
  node packages/database/dist/migrate.js
# development equivalent: pnpm db:migrate
```

Expected output: `Applied 4 migration(s): legacy/001.sql, legacy/002.sql, legacy/003.sql, 0000_baseline`, then `Schema current at 0000_baseline; checksums verified`. Verify there is no drift:

```bash
MIGRATION_DATABASE_URL='…' pnpm db:drift
```

Then initialize the administrator (see [Dokploy deployment](dokploy-deployment.md)). The migration role is only needed during controlled upgrades. Keep its credentials out of the running API's environment.

## 4. Upgrading

Every release that changes the schema ships Drizzle migrations. Take a backup ([backup and restore](backup-restore.md)), run the same migrate command with the new image before switching traffic, then deploy. Migrations are additive and backward compatible by policy, so the previous API keeps working while the migration runs.

Back up PostgreSQL independently of workers.
