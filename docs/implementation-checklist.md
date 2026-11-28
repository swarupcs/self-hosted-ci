# Distributed implementation checkpoint

This file separates implemented, automatically validated work from live acceptance that has not been executed. It is not a production readiness certificate. No production resources were accessed or changed.

## Implemented and covered by automated tests

| Area           | Implemented                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduling     | Single-active, automatic (priority + load) and repository modes; preferred/dedicated/pool/architecture assignments with fallback; optional failover (off by default); recorded waiting and unschedulable reasons; repository fairness; per-job failure isolation                                                                                                                                                                                          |
| Switching      | Durable `requested → validating → draining → waiting_for_cleanup → activating → completed` state machine with `blocked`/`failed`/`cancelled`/`rolled_back`; idle-runner draining; retry; rollback (pre- and post-activation); fenced forced cutover with orphaned-runner tracking; configurable drain timeout                                                                                                                                             |
| Agent protocol | `PAUSE_SCHEDULING`, `DRAIN`, `RESUME`, `PREPARE_UPGRADE` commands; persistent local scheduling gate; signed upgrade staging on idle paused workers; administrator-requested credential rotation; agent state in heartbeats                                                                                                                                                                                                                                |
| GitHub         | Workflow enable/disable, job rerun, artifact listing and signed downloads, run/job log downloads, operation states (`pending → confirmed / failed / unconfirmed`), permission-gap reporting, explicit eligibility reasons, control-plane repository exclusion                                                                                                                                                                                             |
| Authentication | Recent-authentication requirement for sensitive operations, password re-authentication, optional allowlisted GitHub OAuth (PKCE), failed-login auditing, session listing                                                                                                                                                                                                                                                                                  |
| Operations     | Notification webhook delivery (HTTPS, HMAC-signed, bounded retries), hourly telemetry aggregation and configurable retention, optional S3-compatible off-host backup copies with local retention, OpenAPI document, correlation IDs, safe 409 conflict messages                                                                                                                                                                                           |
| Dashboard      | Overview with charts, repository bulk actions and detail tabs with onboarding reports, workflow/run/job detail pages, server detail tabs, switch dialog with live progress and controls, runner lifecycle timelines, scheduling capacity and waiting reasons, analytics with time ranges, security page, backups and settings forms, state filters, command palette entity links, re-authentication dialog, session-expiry warning, live-update indicator |

## Deliberate deviations

- Turborepo, shadcn/ui and Zustand are not used. The build already orders workspaces explicitly; Radix primitives provide accessible dialogs; server state lives in TanStack Query.
- Better Auth is replaced by the existing equivalent session implementation described in [authentication](authentication.md).
- Drizzle models every table and serves standard reads and writes; coordination (scheduler, switching, command claiming, advisory locks) and analytics stay as reviewed parameterized SQL. See [database](database.md).

## Not executed (requires live infrastructure, by design of the safety restrictions)

- Vercel and Dokploy deployment, custom-domain cookie and CORS behaviour.
- Migrations against the real PostgreSQL instance with the separate migration role.
- Real GitHub JIT registration, job assignment, workflow dispatch/cancel/rerun, artifact and log downloads, OAuth sign-in.
- Worker installation on an existing VPS (reuse mode) and a fresh ARM64 host; rootless isolation, nftables, reboot and outage recovery; native ARM64 execution.
- AMD64 → ARM64 switch with a running job on real hosts.
- Off-host S3/R2 upload and notification webhook delivery against real endpoints.
- Resource measurements of the agent on a 2-core host.

Follow [distributed acceptance](distributed-acceptance.md). Never run the legacy and central schedulers for the same repositories simultaneously, and keep any existing runner until acceptance passes.

## Known test-environment issue

On the Windows development host, roughly one in six full `vitest` runs loses a fork worker with no JavaScript error, and the pre-existing `tests/integration/github.test.ts` segfaults deterministically under `--pool=threads`. Three consecutive full runs in a Linux Node 24 container passed 103/103 with no skips. Database test files run sequentially because scheduler leadership uses database-wide advisory locks.
