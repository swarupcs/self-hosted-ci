# Self-hosted PostgreSQL setup

Use an existing or separately provisioned PostgreSQL database. The application does not provision production databases. Run role creation manually as the PostgreSQL administrator, entering passwords with psql's `\password` command rather than embedding them in SQL files:

```sql
CREATE ROLE ci_migrator LOGIN;
\password ci_migrator
CREATE DATABASE ci OWNER ci_migrator;
CREATE ROLE ci_app LOGIN;
\password ci_app
\connect ci
GRANT CONNECT ON DATABASE ci TO ci_app;
GRANT USAGE ON SCHEMA public TO ci_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ci_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ci_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ci_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ci_app;
```

Run `pnpm db:migrate` using `MIGRATION_DATABASE_URL` as `ci_migrator`. Afterwards grant access to existing objects:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ci_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ci_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

Set the backend `DATABASE_URL=postgresql://ci_app:PASSWORD@INTERNAL_HOST:5432/ci`. Escape URL password characters correctly. The migration role is only needed during a controlled upgrade. A Dokploy-managed database can use its internal service hostname if API and database share a Docker network. For another VPS use a private network and verified TLS. Restrict `pg_hba.conf` and firewall rules to required application and backup hosts. Back up independently of replaceable workers.
