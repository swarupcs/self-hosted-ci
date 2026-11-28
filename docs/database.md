# PostgreSQL and SQLite

`packages/database/migrations/001.sql` is the authoritative initial schema. It creates users, sessions, servers, enrollment tokens, overlapping credential hashes, repositories and policy history, workflows, workflow runs, jobs, runner profiles and instances, job reservations, encrypted commands, agent events, metrics, switch operations, settings, audit logs, lifecycle events, GitHub sync state and backup records. Native PostgreSQL transactions and unique active-job and active-switch indexes prevent duplicate reservations and competing switch operations.

Application connections have a maximum pool of 10, 5-second connection timeout, 30-second idle timeout and 15-second statement timeout. Network errors release unusable clients; subsequent checkouts reconnect. `GET /health/ready` queries PostgreSQL. Migrations use a transaction-scoped advisory lock and version table. Scheduling leadership uses a session advisory lock and row locks; PostgreSQL automatically releases leadership on session loss. Transactions use one checked-out client for all statements.

```bash
DATABASE_URL='postgresql://ci_migrator:REDACTED@db:5432/ci' pnpm db:migrate
```

Supply actual URLs through protected environment injection, not shell history. TLS can use standard node-postgres connection URL settings, e.g. `sslmode=verify-full` plus trusted CA configuration. Never disable certificate verification for a remote database. Keep PostgreSQL on an internal network or private VPN; no public port is needed. See `postgresql-setup.md` for roles.

Agent SQLite (`/var/lib/self-hosted-ci-agent/state.db`) uses WAL, foreign keys and a 5-second busy timeout. Its tables are `commands`, `runners`, `pending_events`, `metadata`. It retains command fingerprints rather than JIT credentials. `runners` holds resource reservations and deadlines. Events remain until the backend acknowledges their UUIDs. The previous standalone SQLite schema remains unchanged and is not overwritten. Global scheduling authority stays in PostgreSQL.

Initial schema version 1 must be treated as immutable after first release. Subsequent production schema changes require new numbered migrations and upgrade tests; do not edit an already deployed migration. The present migration runner handles the initial migration only. Full historical run/job attempt normalization is still outstanding; current tables retain the latest observed state.
