# Database architecture (PostgreSQL, Drizzle ORM, SQLite)

The control plane stores all global state in **self-hosted PostgreSQL** (supported: 16, 17, 18; CI tests all three, development uses 18). Workers keep only local state in SQLite and never connect to PostgreSQL. No managed database provider is assumed; everything is configured through `DATABASE_URL` (application role) and `MIGRATION_DATABASE_URL` (migration role).

## Package layout

```text
packages/database/
  drizzle.config.ts        Drizzle Kit (generate/check/studio); never applies migrations
  migrations/001–003.sql   frozen legacy migrations (original schema, triggers, seed rows)
  drizzle/                 Drizzle Kit migrations + meta/ snapshots and journal
    0000_baseline.sql      no-op marker; its snapshot describes the schema after 003
  src/
    index.ts               pool, Drizzle instance, transaction(), ormFor(), closeDatabase()
    schema/                complete Drizzle model, one file per domain
      auth.ts              users, sessions, oauth_states, authentication_limits
      servers.ts           servers, enrollment tokens, credentials, metrics, switch operations
      github.ts            repositories, trust history, workflows, runs, jobs, attempts, operations
      runners.ts           profiles, versions, instances, reservations, lifecycle, logs, decisions
      agent.ts             agent_commands, agent_events, server_configuration_versions
      operations.ts        settings, scheduler state, audit, events, notifications, backups, tasks
      relations.ts         relational query definitions
      columns.ts           shared column helpers and PostgreSQL-compatible constraint naming
    migrations.ts          migration runner and read-only status
    catalog.ts             pg_catalog snapshot + comparison (drift detection)
    columns.ts             storedColumns(): typed selects keyed by database column names
    migrate.ts             `pnpm db:migrate` entry point
  scripts/
    check.ts               offline model/snapshot verification (`pnpm db:check`)
    drift.ts               live drift detection with rollback (`pnpm db:drift`)
    unqualify.ts           keeps generated SQL schema-relative
```

## Schema coverage

The Drizzle model covers all 40 application tables, including every column type, default, nullability, primary key (single and composite), foreign key (named exactly as PostgreSQL names inline references, with `ON DELETE CASCADE` where used), unique constraint, check constraint (for example `servers_priority_check` and `switch_state`), composite index, partial index (`one_runner_per_job`, `notification_delivery`), the constant-expression unique index `one_pending_switch`, identity columns and JSONB columns. Text enumerations are kept as `text` + `CHECK`, which matches the existing database, and are typed in TypeScript (`text(..., { enum })`).

The only objects Drizzle cannot express stay as reviewed custom SQL in migration 002: the `capture_run_attempt` and `capture_job_attempt` PL/pgSQL functions and the `run_attempt_history` / `job_attempt_history` triggers that record run and job attempt history. `schema_migrations` belongs to the migration runner.

`tests/distributed/schema.test.ts` proves the model is faithful. It builds one schema with the real migrations and another purely from the Drizzle model (`drizzle-kit/api`), then compares 258 columns, 101 constraints and 61 indexes as normalized `pg_catalog` definitions. They must be identical.

## Commands

| Command            | Purpose                                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm db:generate` | Generate a migration from model changes: `pnpm db:generate --name add_x`. Rewrites `"public".` qualifiers so SQL stays schema-relative.                     |
| `pnpm db:migrate`  | Apply pending migrations using `MIGRATION_DATABASE_URL` (required when `NODE_ENV=production`).                                                              |
| `pnpm db:check`    | Offline: `drizzle-kit check`, frozen legacy files, contiguous journal, schema-relative SQL, and model == latest snapshot (fails if a migration is missing). |
| `pnpm db:drift`    | Compare a live schema with this build's migrations (see below). Read-only in effect.                                                                        |
| `pnpm db:studio`   | Drizzle Studio on `127.0.0.1:4983` for local development only. Never expose it or point it at production.                                                   |

A custom (hand-written) migration: `pnpm --filter @self-hosted-ci/database generate:custom --name backfill_x`, then write the SQL into the generated file. Use it for data backfills, triggers, functions or anything Drizzle cannot express.

`drizzle-kit push` and `drizzle-kit migrate` are intentionally **not** used. `push` changes schemas without reviewable history, and the runner below gives stronger guarantees than `migrate`.

## Migration strategy

`schema_migrations(version, applied_at, checksum, name)` records two ordered sources:

1. **Legacy** `migrations/001.sql`–`003.sql` (versions 1–3). These created the original schema and are frozen. The runner refuses to start if files are added, removed or renamed there.
2. **Drizzle Kit** migrations listed in `drizzle/meta/_journal.json` (version = 1000 + journal index). `0000_baseline` is a no-op whose snapshot equals the post-003 schema, so `db:generate` emits only later changes. Statements are split on `--> statement-breakpoint`.

The runner (`src/migrations.ts`) provides these guarantees:

- **Locking:** `pg_advisory_xact_lock(192734, 1)` serializes concurrent migrators. A second run waits, then finds nothing to do. Tested with four concurrent runners.
- **Atomicity:** all pending migrations run in one transaction with a 15-minute statement timeout. Any failure rolls back everything, including the ledger.
- **Idempotency:** applied versions are skipped. Their SHA-256 checksums are verified and a modified applied migration stops the run. Rows from before checksums existed are filled in once and never overwritten.
- **Safety:** unknown (newer) versions stop the run (`Database requires a newer application`), and so does an out-of-order migration older than applied ones.
- **Fresh installs and upgrades use the same path:** an empty database runs 001 → 003 → baseline → later Drizzle migrations; an existing database runs only what is missing. The previous runner's ledger is compatible. Upgrading adds the `name` column and records the baseline. No reset is required.

The API never migrates. `GET /health/ready` returns `503 {reason:"schema"}` until the ledger exactly matches the build (`migrationStatus`), so a deployment that skipped `db:migrate` never receives traffic.

PostgreSQL DDL is transactional, so these limits apply: `CREATE INDEX CONCURRENTLY` and `ALTER TYPE … ADD VALUE` cannot run inside the migration transaction. Ship such changes as a separate, documented manual step.

### Changing the schema

1. Edit `packages/database/src/schema/*.ts`.
2. `pnpm db:generate --name <change>` and review the SQL. Prefer additive, backward-compatible changes: the previous API version must keep working until the new one is deployed.
3. `pnpm db:check`, then `pnpm test:postgres` against a disposable database.
4. Commit the schema change, the SQL file and `drizzle/meta/*` together. Never edit or delete a migration that has been applied anywhere.

### Drift detection

- **Model ↔ migrations** (CI): `db:check` offline plus `schema.test.ts` against PostgreSQL.
- **Live database ↔ build** (operators): `MIGRATION_DATABASE_URL=… pnpm db:drift [schema]` opens a transaction, builds a scratch schema from the migrations, compares catalogs (tables, columns, constraints, indexes, triggers, functions) and rolls back. It prints missing and unexpected objects and exits non-zero on drift. It needs `CREATE` on the database (the migration role has it) and leaves nothing behind.

## Data access

`database(url)` creates one node-postgres pool (max 10 per replica, 5 s connect timeout, 30 s idle timeout, 15 s statement timeout, `application_name`) and a Drizzle instance over it. Idle-client errors are absorbed and the next checkout reconnects. `transaction(db, (client, tx) => …)` runs on one checked-out connection. `client` is for parameterized SQL and `tx` is Drizzle on the _same_ connection, so both share one transaction and one lock scope. A connection whose `ROLLBACK` fails is destroyed instead of returned to the pool. `ormFor(client)` binds Drizzle to an existing client (for example a session that holds an advisory lock). TLS is configured in the URL (`sslmode=verify-full&sslrootcert=/path/ca.pem`).

### Converted to Drizzle

Standard reads and writes use typed Drizzle queries and inferred types:

- **Authentication:** session issue, lookup, rotation, re-authentication, listing and revocation; login and OAuth user lookup and linking; OAuth state create and consume; the shared rate limiter upsert; administrator setup.
- **Admin middleware:** typed `res.locals.session` (`Express.Locals`).
- **Shared helpers:** `audit()` (audit log, operational event, subscription-gated notification) and `enqueue()` (sealed command insert).
- **GitHub inventory sync:** repositories, workflows, runs, attempts, jobs and sync state upserts.
- **Repository policy:** application (row lock, server validation, trust history) and bulk reads.
- **Servers:** create, update and detail; enrollment issue, redeem, renew, list and revoke; upgrade preconditions; forced-switch confirmation; runner termination; webhook deduplication.
- **Configuration:** policy deployment and version history; image preload; profile upsert, version history and rollback.
- **Operations:** notification preferences, list, read and webhook delivery bookkeeping; backup records, tasks and schedule; the backup worker's record updates and task claim; retry-provision; runner log chunks and collection requests; agent event export; SSE event polling; settings and retention, plus the retention sweep.
- **Agent SQLite:** Drizzle-typed model with typed event, metadata and runner access (see below).

Responses keep the existing snake_case JSON contract through explicit select maps or `storedColumns(table, omit)`, so the dashboard did not change.

### Kept as parameterized SQL (with justification)

| Area                                                                  | Why it stays SQL                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scheduler (`scheduler.ts`), switching (`switching.ts`)                | Advisory-lock leadership, transactional reservations with capacity accounting, `FOR UPDATE` ordering, fencing generations and the switch state machine are multi-statement invariants reviewed as SQL. |
| `claimCommands()` (`queue.ts`)                                        | `UPDATE … WHERE id IN (… FOR UPDATE SKIP LOCKED)` with generation fencing and redelivery limits; tested for disjoint concurrent claims.                                                                |
| Agent heartbeat, rotation and enrollment fencing                      | Generation checks, event deduplication and credential overlap are part of the agent protocol's atomic transitions.                                                                                     |
| Advisory locks                                                        | `pg_advisory_xact_lock` / `pg_try_advisory_lock` for migrations, setup, configuration, backups and GitHub sync leadership.                                                                             |
| Analytics and insights (`routes/insights.ts`), metrics                | Time bucketing, `FILTER`, percentiles and JSONB aggregation are clearer in SQL.                                                                                                                        |
| Hourly metric aggregation                                             | `INSERT … SELECT … GROUP BY … ON CONFLICT` over two days of samples.                                                                                                                                   |
| Generic paginated lists and entity lookup (`app.ts`, `operations.ts`) | One engine serves 15+ lists. Table, column and order fragments are server-side constants; every user value (`q`, `filter`, page, size, id) is a bind parameter.                                        |
| Global search                                                         | `UNION ALL` across four tables.                                                                                                                                                                        |
| GitHub actions (`actions.ts`) and scheduling settings                 | Operation-state transitions tied to GitHub calls; scheduled for conversion as they change.                                                                                                             |

No query interpolates user input. Raw SQL uses `$n` parameters, and Drizzle `sql` templates bind values.

## Security properties preserved

Hashes only for sessions, CSRF, enrollment tokens and agent credentials. Command payloads (which may contain JIT configuration) are AES-256-GCM sealed before insert and erased by retention once a command finishes. Selects never include credential hashes. Every privileged mutation still writes `audit_logs` in the same transaction. Repository trust changes keep their history. The application role cannot run DDL. Drizzle Studio binds to loopback, and `drizzle.config.ts` reads URLs only from the environment.

## Agent SQLite

`/var/lib/self-hosted-ci-agent/state.db` uses WAL, foreign keys and a 5-second busy timeout. The DDL stays versioned in `apps/agent/src/state.ts` (`PRAGMA user_version = 1`, refuses newer versions) so it runs before any ORM use and stays compatible with older agents. `apps/agent/src/schema.ts` is the Drizzle model of the same four tables (`commands`, `runners`, `pending_events`, `metadata`); `tests/unit/agent-state.test.ts` verifies it matches the DDL. Event outbox, acknowledgement, metadata and runner reads use typed Drizzle queries. Idempotent command acceptance, resource reservation and crash-recovery paths in `worker.ts` stay as prepared statements inside synchronous transactions. JIT strings are never stored; only command fingerprints are.
