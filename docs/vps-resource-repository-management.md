# VPS resource and repository management

This checklist tracks phased delivery. The first commit records the starting point so the draft pull request can be opened before implementation.

- [x] Create an isolated feature branch from current main and record the delivery checklist.
- [x] Phase 1. Audit worker telemetry, reservations, cleanup, recovery, and repository controls. Identify what can be extended without changing existing defaults.
- [x] Phase 2. Report and retain bounded core host telemetry, with freshness and history in the server dashboard. Additional per-device/runtime inventory remains in Phase 4.
- [x] Phase 3. Enforce worker-specific floors and CI ceilings, with adaptive admission, eligible-worker ranking and measured capacity advice.
- [x] Phase 4. Add host health events, maintenance preview, rootless filesystem and cache accounting, and bounded cleanup.
- [x] Phase 5. Inspect bounded repository metadata and workflow dependencies, report evidence, recommend profiles, and show self-hosted readiness.
- [x] Phase 6. Preview private policy templates, guarded routing changes, and reviewed reusable-workflow upgrades. Record categorized workflow drift.
- [ ] Phase 7 partial. Local build, compatibility, security, PostgreSQL and browser checks passed. Live VPS and GitHub App validation remain open.

## Starting point

The branch starts at main commit `2ce95b7`. Existing repository eligibility and runner selection are in the scope of the audit. The earlier local CI diagnostics branch is independent.

Each finished phase updates this checklist and is committed and pushed to the draft pull request. Keep the pull request in draft while implementation or validation remains open.

## Existing behavior at the branch point

- The enrolled agent reports hardware, current CPU and available memory, disk availability, broker and network verification, approved images, and owned runner usage. Individual runner I/O counters negotiated in PR #15 are separate from host pressure. Historical host telemetry, swap activity and filesystem inode measurements are missing.
- Scheduler eligibility already checks the worker heartbeat and runtime, placement policy, per-repository and global limits, approved native images, and a transactional CPU/memory/disk reservation. Configured reserves and the one-runner ceiling on small workers apply before provisioning. Preserve those hard limits when adding pressure and placement policy.
- The broker owns the isolated runtime. The agent already reconciles registered runners after process restart, and stale reservations require confirmed cleanup. Maintenance, drain, network recovery, and signed worker upgrades exist. Managed disk inventories, pressure history, and actionable reboot reporting need additional work.
- PR #16 added visibility controls, protected-branch and workflow checks for public trust, preferences, guarded variable reconciliation, and quarantine on ownership or visibility changes. The scanner already rejects container and service constructs the runtime cannot support. Repository stack detection, readiness, drift history, and reviewed migration proposals should extend those checks.
- Extend the existing worker heartbeat with explicit feature negotiation. Host metrics should come from read-only Linux interfaces. The agent and scheduler must keep operating when metrics are missing. Rootful Dokploy Docker, runner isolation, and repository admission remain outside the telemetry path.

## Host resource monitoring

Deploy the API before rolling out the signed worker release. The API advertises an optional host sampling interval through heartbeat negotiation. `AGENT_HOST_RESOURCE_INTERVAL_SECONDS` accepts 10–60 seconds and defaults to 15. Older workers omit the sample and upgraded workers omit it when speaking to an older API. The worker reads Linux host counters asynchronously, without invoking Docker or delaying heartbeat delivery. The control plane uses its existing authenticated worker identity and retains the last valid reading when samples are stale or out of order.

Open **Servers → server → Metrics** for physical memory, swap allocation and activity, storage and inodes on the agent state filesystem, non-loopback network rates, pressure, load, and the last boot. Cumulative counters are converted to rates only after a baseline sample. Counter resets or absent kernel interfaces yield missing values. The current reading is marked stale after 90 seconds. Existing retention controls bound raw history. The chart uses minute samples up to one hour and hourly aggregates for wider ranges. This phase adds no migration.

PostgreSQL integration tests exercise old-worker heartbeats, rejected malformed samples, stale and future timestamps, freshness, and both short and long history queries. Agent, API, and dashboard type checks passed after refreshing the workspace lockfile links. Agent-state filesystem metrics can differ from the rootless runtime's storage mount. Physical host totals may exceed an agent's cgroup limits. Admission still uses its existing effective capacity and hard limits.

## Worker resource admission policy

Open **Servers → server → Metrics → Edit resource policy**. The default fixed mode preserves existing scheduling. A policy can cap reserved CI CPU and memory and require a minimum amount of available memory and free inodes. The inode threshold applies to the agent state filesystem. Effective worker capacity and existing global, repository, worker, profile and runtime checks still apply.

Adaptive mode requires a fresh upgraded-agent report. Two observations 45–180 seconds apart with the same elevated CPU, memory or I/O pressure signal, or measured swap activity, halve the configured concurrency ceiling rounded down. A worker configured for one runner temporarily stops admitting new work under sustained pressure. Once current pressure subsides, normal admission checks apply again. Swap allocation is shown separately from active swapping. Existing runners are left running. To roll the API back after setting an explicit resource policy, pause scheduling until the compatible API has returned or equivalent static limits have been reviewed.

The PostgreSQL scheduler regression confirms an audited configured CPU limit stops provisioning before registration, then verifies only one reservation can be acquired after the policy is relaxed. Unit tests cover reserve floors, pressure duration, stale readings and inactive swap. Existing priority, worker ordering, image checks and reservation locks still select and fence placement.

## Worker health and maintenance

Open **Servers → server → Health → Maintenance preview** for managed runner records, current reservations, and the last 30 days of host events. Disk allocations in the preview are the amounts requested; runtime usage and cleanup estimates require separate measurements. Use the existing drain and reconcile operations for approved maintenance. A boot time change is a diagnostic signal. Reconciliation still requires local runner cleanup and GitHub confirmation before releasing capacity.

The heartbeat records new host OOM kills on the same boot, a detected reboot, and state-filesystem pressure or recovery. Disk alerts enter below 5% available blocks or 2% free inodes and clear at 7% available blocks and 3% free inodes. Transition notifications are bounded by a five-minute worker cooldown. Subscribe to `worker.host-reboot`, `worker.host-oom`, `worker.host-disk-low`, and `worker.host-disk-recovered` through the existing notification preferences if needed. Existing signed delivery uses `NOTIFICATION_WEBHOOK_URL` and `NOTIFICATION_WEBHOOK_SECRET`.

A PostgreSQL integration test sends a newer boot sample twice and verifies a single worker-specific event. Preview performs read-only database queries and accesses no Docker storage. See the storage checkpoint below for the filesystem inventory and cleanup rules. A live reboot exercise remains pending.

## Repository onboarding

Open a repository’s **Onboarding** tab. The report inspects its default branch through the existing GitHub App with **Contents: read**. Requests are bounded to the root inventory, a small JavaScript manifest, and up to 20 workflow files. No repository code or expressions run during inspection. Database client dependencies are evidence of libraries only. Workflow-level service declarations still require manual review.

Per-job results show YAML locations, compatibility findings, approved profile candidates, architecture, allocations, and workers with verified images that match current placement rules. The checklist combines installation access, trust, visibility, CI enablement, reviewed routing and worker availability. Guarded selectors use the existing recognized routing patterns and observed synchronized variables. The live scheduler remains the authority for admission, dynamic capacity, and policy. Public self-hosted execution stays subject to current security restrictions.

The focused scanner and routing suites passed 22 tests, including unsafe Playwright installation, malformed steps, and the distinction between a database client and infrastructure. Unresolved expressions, third-party composite or reusable definitions, vendored or nested manifests, and scanning beyond the request bounds still require review.

## Reviewed policy and workflow changes

The **Onboarding** tab can preview standard Node.js, monorepo, browser, and lightweight profiles for eligible private repositories. The template changes reviewed scheduling and routing preferences. The existing trust and enablement values are preserved. Apply requires recent administrator authentication and rejects a stale policy preview.

The **Reviewed runner migration** panel previews a one-line diff for a supported literal GitHub-hosted Linux job. It preserves existing triggers, permissions, test commands and dependencies. The new selector falls back to the original hosted runner unless the event is a push to the protected default branch and the recognized routing flag is set. Unsupported events, anchored or architecture-specific selections, and additional infrastructure require independent review. The preview can be copied without GitHub write permissions.

Opening a draft requires recent administrator authentication, explicit confirmation, an unchanged base and preview, and the installed GitHub App's **Contents: write**, **Workflows: write**, and **Pull requests: write**. The API verifies immutable repository identity and branch protection before proposing a change. The branch name derives from the reviewed change, and a retry verifies the existing commit before opening or returning its pull request. A mocked GitHub test covers an interrupted branch, duplicate drafts, and unrelated file changes. A real migration draft on a disposable repository and broader workflow adoption remain pending.

A successful routing scan stores the observed workflow blob revision. A later scan records known file or default-branch changes in the existing audit and operational event streams. Pending inspection changes are shown in **Onboarding**. Guarded routing readiness uses the same blob the reconciler inspected. Reusable workflow references display the declared revision and whether it uses a full commit SHA. This checkpoint provides no revision upgrade catalog and does not resolve third-party workflow contents.

## Deployment and verification

1. Deploy the API and Vercel dashboard from the same reviewed commit. Keep the existing `NEXT_PUBLIC_API_URL`. This branch adds no migration. If the installation is behind, run `node packages/database/dist/migrate.js` from the reviewed API container with the existing migration-role URL. Use [Dokploy deployment](dokploy-deployment.md) for the role and readiness checks.
2. Roll out the signed agent using [worker upgrades](upgrades.md). Review host metrics on a drained worker before opting into adaptive admission. Keep fixed mode for an older worker until its telemetry is available.
3. Verify the five metric ranges, the maintenance preview, and durable reservations using a staging worker. On a disposable private repository, confirm that a source preview matches its protected default branch and an opened draft only changes the reviewed selector. Review the GitHub App grants before exercising the optional draft write path.
4. Record remaining acceptance results in this checklist and the draft PR. Production AMD64 and ARM64 timing, live runtime storage measurement, and cleanup and reboot exercises still require staging infrastructure.

## Validation checkpoint

- `pnpm test` with a disposable PostgreSQL 18 instance passed 228 tests in 36 suites. Coverage includes heartbeat ownership and compatibility, runtime fencing and reservations, resource floors, inactive swap, reboot event deduplication, private trust, and draft migration retries.
- `pnpm test:e2e` with system Chromium and real PostgreSQL passed six browser tests. The server-management test also passed after adding assertions for host memory, inactive swap, admission policy access and the maintenance preview.
- `pnpm build`, lint, formatting, and `pnpm db:check` passed. App builds ran their TypeScript checks. A clean migration replay applied all 11 existing migrations, a second run had no pending migrations, and `pnpm db:drift` matched the schema.
- Thirty local Linux host samples had a median collection time of 1.75 ms and a maximum serialized sample of 570 bytes. This measures file collection and serialization size on the development host. It excludes heartbeat network latency and production scheduler throughput.

## Remaining acceptance work

- [ ] Measure live AMD64 and ARM64 capacity, pressure handling, reboot recovery and provisioning latency on disposable or staging workers.
- [x] Add rootless filesystem and build-cache accounting, expired-cache cleanup, and stopped-orphan protection.
- [x] Add placement strategies and capacity recommendations.
- [x] Add bounded reusable dependency traversal, reviewed revision upgrades, and categorized trigger, permission, runner label, and dependency drift.
- [ ] Exercise a draft migration using the intended GitHub App installation on a disposable protected private repository.
- [ ] Review the draft changes and production acceptance results before any merge.

## Storage and cleanup checkpoint

The verified rootless broker reports the Docker data filesystem's block and inode capacity through its existing health request. The worker advertises the smaller of the state and runtime filesystems' available space for admission. Old brokers omit the runtime measurement. Old APIs receive the existing capability fields through protocol negotiation. The maintenance preview distinguishes the worker runtime filesystem from the control-plane build cache.

The build-cache inventory reports stored bytes, reserved bytes, filesystem headroom and eligible expired entries. Recent authentication and confirmation are required to trim up to 32 expired entries. The existing cache lock and transfer leases protect active operations. Worker orphan reconciliation is bounded to four stopped managed containers per cycle. Its broker removes stopped orphans without force, so a container that starts during reconciliation is protected. Known runner termination and remote reservation release retain their existing gates. Upgrade the broker before the worker to enable stopped-orphan reconciliation.

The storage inventory does not attribute Docker shared image layers to individual runners. Runner workspaces use bounded tmpfs. Rootless storage details report the measured filesystem capacity, which can be shared with other directories on that filesystem.

## Placement strategies and capacity guidance

The scheduling dashboard offers configured priority, least reserved, and most resource headroom. Headroom ranks eligible workers using the smallest of observed CPU availability, physical memory above the reserve, disk space above the floor and available runner slots. All repository assignments, runtime verification, architecture checks, transactionally reserved capacity and explicit failover are still enforced. The reservation transaction rechecks eligibility with the current repository placement rules.

Capacity guidance uses seven days of hourly means, with at least 24 hours observed. Review notices identify memory or CPU p95 above the configured threshold as well as current pressure or low disk space. Recommendations are advisory. Select **Configured priority** to clear the optional strategy before rolling back to a release that predates this field.

## Reusable workflow inspection and reviewed upgrades

Onboarding follows reusable workflow references through the authorized GitHub API. It inspects local references and pinned first-party references. External repositories outside the supported first-party catalog and mutable cross-repository references remain uninspected. The scan is advisory and is bounded to 12 fetch attempts, three levels, 256 KiB per file, and 1 MiB total workflow content. Workflow source is never executed. Drift audit events distinguish changes to trigger configuration, permissions, runner labels and reusable references when both observations contain configuration signatures.

Set `REVIEWED_WORKFLOW_CATALOG_SHA` on the API to a full commit SHA from a platform release that your organization reviewed. The catalog is optional. The onboarding dashboard displays pinned references and same-path upgrade proposals for the supported first-party workflows. A preview verifies the candidate's reusable contract against caller inputs and explicitly mapped secrets. The existing recent-authentication, unchanged-preview, protected-branch, and dedicated draft gates apply. New integrations or changes to job shape, secret inheritance, outputs and required-check behavior still require human review.

## Continuation verification

The disposable PostgreSQL suite verifies runtime storage validation and negotiation, categorized drift, and compatibility with older heartbeats. The browser fixture distinguishes the rootless runtime filesystem from host memory in the maintenance preview. The scheduling default omits the new ranking key so existing scheduler settings remain readable by earlier releases.

Live acceptance is still open. The development container has an AMD64 rootless daemon with cgroup v2 and the Docker cgroup driver set to `none`. The broker requires the systemd driver and a valid runtime attestation. No enrolled staging workers or protected disposable repository attached to the deployment's GitHub App are available in this environment. GitHub's hosted AMD64 and ARM64 checks exercise code and packaging on both architectures.
