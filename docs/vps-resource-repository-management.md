# VPS resource and repository management

This checklist tracks phased delivery. The first commit records the starting point so the draft pull request can be opened before implementation.

- [x] Create an isolated feature branch from current main and record the delivery checklist.
- [x] Phase 1. Audit worker telemetry, reservations, cleanup, recovery, and repository controls. Identify what can be extended without changing existing defaults.
- [ ] Phase 2 in progress. Collect bounded host telemetry, retain it safely, and expose current resources and history.
- [ ] Phase 3. Evaluate pressure and infrastructure reserves, add opt-in adaptive concurrency, and explain placement decisions.
- [ ] Phase 4. Extend diagnostics, safe managed cleanup, maintenance, reboot recovery, and alerts.
- [ ] Phase 5. Inspect technology stacks and workflow compatibility, recommend profiles, and explain onboarding readiness.
- [ ] Phase 6. Add reviewed migration proposals, policy templates, drift, and repository activity.
- [ ] Phase 7. Verify migrations, mixed-version compatibility, security, dashboard behavior, and deployment instructions.

## Starting point

The branch starts at main commit `2ce95b7`. Existing repository eligibility and runner selection are in the scope of the audit. The earlier local CI diagnostics branch is independent.

Each finished phase updates this checklist and is committed and pushed to the draft pull request. Keep the pull request in draft while implementation or validation remains open.

## Existing behavior at the branch point

- The enrolled agent reports hardware, current CPU and available memory, disk availability, broker and network verification, approved images, and owned runner usage. Individual runner I/O counters negotiated in PR #15 are separate from host pressure. Historical host telemetry, swap activity and filesystem inode measurements are missing.
- Scheduler eligibility already checks the worker heartbeat and runtime, placement policy, per-repository and global limits, approved native images, and a transactional CPU/memory/disk reservation. Configured reserves and the one-runner ceiling on small workers apply before provisioning. Preserve those hard limits when adding pressure and placement policy.
- The broker owns the isolated runtime. The agent already reconciles registered runners after process restart, and stale reservations require confirmed cleanup. Maintenance, drain, network recovery, and signed worker upgrades exist. Managed disk inventories, pressure history, and actionable reboot reporting need additional work.
- PR #16 added visibility controls, protected-branch and workflow checks for public trust, preferences, guarded variable reconciliation, and quarantine on ownership or visibility changes. The scanner already rejects container and service constructs the runtime cannot support. Repository stack detection, readiness, drift history, and reviewed migration proposals should extend those checks.
- Extend the existing worker heartbeat with explicit feature negotiation. Host metrics should come from read-only Linux interfaces. The agent and scheduler must keep operating when metrics are missing. Rootful Dokploy Docker, runner isolation, and repository admission remain outside the telemetry path.
