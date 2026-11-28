# Distributed platform implementation report

Status: the application features in the 60-section plan are implemented and covered by automated tests; live infrastructure acceptance (GitHub, VPS, Vercel, Dokploy, native ARM64) has **not** been executed. See [implementation-checklist.md](implementation-checklist.md) for the exact split.

## A. Implemented architecture

```mermaid
flowchart TD
    Web[Next.js dashboard on Vercel] -->|Session REST and SSE| API[Express control plane on Dokploy]
    API --> PG[Self-hosted PostgreSQL]
    API --> GitHub[Personal GitHub App and Actions API]
    API --> Scheduler[Database-coordinated scheduler]
    Agent[Outbound Ubuntu worker] -->|Bearer HTTPS polling and durable events| API
    Agent --> SQLite[Local SQLite command and runner state]
    Agent --> Broker[Existing restricted Unix-socket broker]
    Broker --> Docker[Rootless Docker]
    Docker --> Runner[Native ephemeral runner]
    Runner --> GitHub
```

The backend cannot invoke Docker, systemd, firewall or host shell operations. Workers do not need the GitHub App key. The existing broker independently checks container ownership, native approved images, resource profiles and runtime attestation. PostgreSQL owns global admission; SQLite owns local effects and recovery. Worker replacement does not move the database or control plane.

## B. Implemented modules

- pnpm workspace graph for web, API, agent, shared validation and central database, while retaining the root engine and CLI.
- PostgreSQL pooling/timeouts, transactional initial migration, migration locking, constraints and indexes. Drizzle maps the queryable settings and foundational records; coordination queries use parameterized PostgreSQL SQL for locks and atomic transitions.
- Private administrator setup using stdin, salted scrypt passwords, hashed session tokens, HttpOnly production Secure cookies, CSRF, exact credentialed CORS, login throttling, expiration and revocation.
- GitHub App client reuse, ownership/permission validation, repository discovery, workflow inventory, recent/live run/job synchronization, dispatch/cancel/rerun/rerun-failed operations and source compatibility inspection.
- Repository eligibility and independently reviewed trust/branch/event/architecture/server/concurrency policies with change history.
- Pending server creation, single-use 15-minute hashed enrollment, 90-day hashed per-server credentials, five-minute rotation overlap, revocation and authenticated outbound communication.
- Typed allowlisted commands, encrypted payloads, expiration, bounded delivery attempts, SQLite fingerprints, durable event outbox, UUID event deduplication and server authorization.
- Central native scheduling, leader contention, transactional reservations, global/per-repository/server capacity, local capacity revalidation, stale/unsafe telemetry rejection and actual GitHub job-assignment reconciliation.
- Durable switch preview/request/drain/block/complete/cancel behavior, conservative cleanup gating and backend restart continuation.
- Restricted managed-runner termination, image verification, diagnostics and reconciliation; local runner timeouts and recovery without replaying JIT stdin.
- Responsive authenticated dashboard with real API data, all requested navigation groups, sorting/filtering/pagination, error/empty/loading states, theme switch, accessible dialogs, notifications, SSE query invalidation and JSON configuration editors.
- Agent install/check/dry-run/fresh/reuse scripts, existing runtime/network setup reuse, worker systemd unit, controlled upgrade/disable scripts and checksum source-artifact packaging.
- Backend Dockerfile, frontend Vercel configuration, distributed CI integration workflow and deployment/recovery documentation.

## C. Preserved original functionality

Original `src` runtime broker, Docker adapter, hardware/cgroup detection, repository trust helpers, GitHub API budget handling, single-host manager, SQLite schema, CLI and tests remain intact. Existing runner Dockerfiles, native architecture workflows, reusable Node/Express/Next.js/Playwright/monorepo interfaces, nftables scripts, safe dependency installation, bootstrap, backup/restore and migration tooling are retained. The standalone manager remains available only for controlled migration; it must not independently schedule alongside the central scheduler.

## D. Database and migration

PostgreSQL access is standardized on Drizzle ORM and Drizzle Kit; see [database](database.md) for the full architecture.

- **Schema:** a complete domain-split Drizzle model of all 40 tables (columns, defaults, primary keys, named foreign keys, unique, check, partial and expression indexes, identity and JSONB columns). A PostgreSQL test proves it identical to the migrated database: 258 columns, 101 constraints and 61 indexes. The attempt-history triggers stay as reviewed custom SQL.
- **Migrations:** the frozen legacy files 001–003, then Drizzle Kit migrations from a no-op `0000_baseline` whose snapshot equals the existing schema. One runner with an advisory lock, one transaction, checksums, and refusal of newer or out-of-order history. Fresh installs and existing databases follow the same path, with no reset or history rewrite. The API is read-only for migrations and `/health/ready` requires an exact ledger match.
- **Commands:** `pnpm db:generate`, `db:migrate`, `db:check` (offline model/snapshot verification), `db:drift` (live comparison with rollback) and `db:studio` (loopback only).
- **Queries:** authentication, sessions, OAuth, rate limiting, audit/notification helpers, command enqueue, GitHub inventory sync, repository policy, server CRUD and enrollment, configuration and profile versions, backups, notifications, retention and SSE use typed Drizzle. Scheduler, switching, fenced `SKIP LOCKED` command claiming, advisory locks, analytics and the generic list engine stay as parameterized SQL, with the justification in database.md.
- **Agent SQLite:** a Drizzle-typed model verified against the versioned DDL (WAL, `user_version`, crash-recovery paths unchanged).
- **CI:** schema and migration jobs on PostgreSQL 16, 17 and 18 (db:check, fresh install, idempotent re-run, drift, PostgreSQL tests), plus the existing full validation and browser job.

## E. API

[API reference](api.md) lists implemented routes, request bodies, pagination and authentication. Agent endpoints are separately documented in [protocol](agent-protocol.md). There is no arbitrary shell, SSH, rootful Docker, automatic deployment or production restore route.

## F. Dashboard

Implemented routes: Overview, Repositories, Workflows, Workflow runs, Jobs, Servers, Runners, Scheduling, Runner profiles, Runner images, Live activity, Metrics, Logs, Analytics, Security, Backups, Audit logs, Settings. All data comes from PostgreSQL/API/GitHub; no synthetic production counters or mocked production endpoints are installed.

Working controls include sign-in/out, session revocation, repository policy edits, GitHub sync, workflow inspection/dispatch, run cancellation/reruns, pending server enrollment, server/resource edits, CI-specific server actions, switch preview/confirmation/cancellation, managed runner termination, profile approval and scheduling settings. Many editors currently expose validated JSON rather than dedicated forms. Backups explicitly reports that execution orchestration is unavailable. Logs are structured agent records; unrestricted host/runner log streaming is not implemented.

## G. Security review and remaining risks

Secrets remain outside the dashboard build and runner images. Enrollment and agent/session credentials are centrally hashed; JIT commands are AES-256-GCM encrypted in PostgreSQL. Worker command records retain fingerprints, not JIT strings. Revoked agent identities cannot access either current or overlapping credential paths, and agent credentials cannot access administrator APIs. Shared schemas reject arbitrary operations, cross-worker command identities, stale generations and expired provisioning.

Existing isolation and approved-image enforcement are reused rather than weakened. Resource reservations survive disconnection; cleanup must be confirmed locally and through GitHub. Actual assignment uses observed runner IDs rather than assuming a JIT runner received its intended job. Switch uncertainty remains blocked.

Important remaining limitations: no independent remote hardware attestation; a compromised host can falsify its telemetry. In-memory login throttling needs edge/distributed enforcement for replicas. Full historical attempts, schema upgrade coverage, signing and automatic rotation/configuration promotion, full logs and additional fault injection are unfinished. Shared-host rootless containers are not a VM boundary. Existing network and browser sandbox protections need actual-host acceptance. See [security](security.md), [authentication](authentication.md) and [checklist](implementation-checklist.md).

## H. Actual automated validation

| Check                                                                    | Observed result                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`                                                         | Passed (engine, packages, API, agent, web)                                                                                                                                                                                                                        |
| `pnpm lint`                                                              | Passed                                                                                                                                                                                                                                                            |
| `pnpm format:check`                                                      | Passed                                                                                                                                                                                                                                                            |
| `pnpm test` (Windows, disposable PostgreSQL 18)                          | 120 passed, 5 Linux-only skipped in three consecutive runs; one earlier run lost a fork worker (known host issue, see checklist)                                                                                                                                  |
| `pnpm test` (Linux Node 24 container, same PostgreSQL)                   | 125 passed, 0 skipped, three consecutive runs                                                                                                                                                                                                                     |
| `pnpm db:check`, `pnpm test:postgres`                                    | db:check passed; 26 PostgreSQL schema/migration/data-access tests passed (PostgreSQL 18 locally; 16 and 17 run in CI only)                                                                                                                                        |
| `db:migrate` / `db:drift` CLIs on a scratch schema                       | Fresh install, idempotent re-run, compiled production entry point, clean drift check and detected injected drift (exit 1)                                                                                                                                         |
| Distributed PostgreSQL tests                                             | Scheduling modes, waiting reasons, switch state machine, rollback, cancellation, fenced forced cutover, recent authentication, GitHub operation confirmation, bulk policies, retention — GitHub mocked                                                            |
| Playwright (Chromium, real API + PostgreSQL)                             | 2 passed: enrollment/navigation/theme/mobile; server detail tabs, switch preview blockers, drain confirmation, re-authentication retry, runner timeline, repository policy and bulk selection, waiting reasons, analytics/backups/settings/audit, command palette |
| `pnpm build`                                                             | Passed, including Next.js production build (Windows and Linux)                                                                                                                                                                                                    |
| Bash syntax / ShellCheck                                                 | Passed for all scripts                                                                                                                                                                                                                                            |
| Native ARM64 host, live GitHub JIT, rootless VPS install, Vercel/Dokploy | Not executed                                                                                                                                                                                                                                                      |

## I–K. Deployment setup

Follow [Vercel frontend deployment](frontend-deployment.md), [Dokploy backend deployment](dokploy-deployment.md), [PostgreSQL setup](postgresql-setup.md) and [local development](local-development.md). The backend build context is repository root, Dockerfile `apps/api/Dockerfile`, port 4000, liveness `/health/live`, readiness `/health/ready`; configure protected database URL, command encryption key, explicit web origins, GitHub App environment and read-only secret mounts. Run migrations with the migration role and initialize the administrator through stdin before enabling scheduling. No live account or infrastructure configuration has been changed.

## L–N. Existing VPS, fresh VPS and switching

Use [migration](migration.md) for the existing VPS: pause/drain and back up the old manager, reconcile registrations, move the App key to the API, disable the independent scheduler, enroll through reuse mode and validate on standby. Keep existing runners and all Dokploy/Swarm production services running.

Use [agent installation](agent-installation.md) for a fresh Ubuntu VPS: verify a reviewed release checksum, review native profile YAML, create a private enrollment-token file, run check/dry-run then `install-agent.sh --fresh-install`. No App key is installed on the worker. Activate only after health and disposable-workload acceptance.

Use [server switching](server-switching.md) to move portable jobs from AMD64 to ARM64. Fixed architecture labels require onboarding changes before the switch. Both hosts must remain reachable through drain and cleanup. Unreachable-host forced cutover is unavailable pending independent fencing implementation.

## O. Continuation and manual work

The exact unfinished implementation is maintained in [implementation-checklist.md](implementation-checklist.md). It includes reviewed dashboard-to-worker configuration/image promotion, smaller signed release packaging, automated upgrades/rotation, full compatibility/rollback/fencing flows, richer forms and entity search, logs/analytics, backups/notifications, fair/adaptive scheduling, history and wider integration coverage. These are implementation gaps, not claimed environment blockers.

Production safety restrictions separately prevent this session from performing live GitHub registration, SSH/VPS operations, actual deployment, database production changes or native ARM64 host acceptance. [Distributed acceptance](distributed-acceptance.md) provides the required manual matrix. No production credentials were used in tests. No commits, pushes, releases, deployments or external repository changes were made.
